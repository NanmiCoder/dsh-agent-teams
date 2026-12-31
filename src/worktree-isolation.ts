/**
 * AgentTeams v0.3.0 Git worktree isolation engine (pure Node module).
 *
 * This module never edits the primary checkout or its index. It provisions
 * plugin-owned branches and linked worktrees below a dedicated pool, exposes
 * status/diff/checkpoint helpers for those worktrees, prepares and applies
 * guarded ref-only integrations into an explicit local branch, and removes
 * only artifacts proven to belong to a recorded worktree.
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { hostname } from 'node:os'
import * as path from 'node:path'
import { discardIncompleteLockFile, isLockContentionError, lockFileErrorCode, retryLockFilesystemOperation } from './file-lock.ts'

export const WORKTREE_RECORD_VERSION = 1 as const
export const WORKTREE_STATES = ['provisioning', 'ready', 'failed', 'cleanup_pending', 'removed'] as const
export type WorktreeState = (typeof WORKTREE_STATES)[number]
export const DEFAULT_WORKTREE_BRANCH_PREFIX = 'agent-teams'
export const DEFAULT_WORKTREE_TIMEOUT_MS = 60_000
export const DEFAULT_WORKTREE_MAX_OUTPUT_BYTES = 32 * 1024 * 1024
export const DEFAULT_WORKTREE_AUTHOR = Object.freeze({ name: 'AgentTeams', email: 'agent-teams@local' })
/** Default attempt budget for the atomic Windows-safe record-file replace. */
export const DEFAULT_RECORD_REPLACE_MAX_ATTEMPTS = 24
/** Nominal first backoff for a transient record replace failure, in milliseconds. */
export const DEFAULT_RECORD_REPLACE_BASE_DELAY_MS = 5
/** Maximum nominal backoff between record replace attempts, in milliseconds. */
export const DEFAULT_RECORD_REPLACE_MAX_DELAY_MS = 100
/** Error codes that may describe a transient Windows sharing/code collision on rename. */
export const RECORD_REPLACE_TRANSIENT_CODES: readonly string[] = Object.freeze(['EPERM', 'EACCES', 'EBUSY', 'EEXIST'])

export interface WorktreeAuthor { readonly name: string; readonly email: string }

/**
 * Bounded retry policy for the final atomic rename of a worktree record.
 * The hooks are trusted advanced/test seams; they never change the temp-file
 * write-then-rename protocol. `sleep` and `random` must be finite/fast and
 * `random` returns a number in [0, 1].
 */
export interface RecordReplacePolicy {
  readonly maxAttempts?: number
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  readonly rename?: (source: string, destination: string) => Promise<void>
  readonly sleep?: (delayMs: number) => Promise<void>
  readonly random?: () => number
}

export interface WorktreeAuditEvent {
  /** ISO-8601 timestamp supplied by the engine clock. */
  readonly at: string
  readonly action: string
  readonly worktreeId?: string
  readonly memberId?: string
  readonly taskId?: string
  readonly details: Readonly<Record<string, unknown>>
}

export interface RepositoryLockOwnerOptions {
  readonly purpose?: string
  readonly memberId?: string
  readonly taskId?: string
}

/** Policy for the shared repository mutation lock (one atomic lock file). */
export interface RepositoryLockOptions {
  /** Maximum time a contender waits before failing closed. Default 15000. */
  readonly acquireTimeoutMs?: number
  /** Age since the last heartbeat at which a lock may be recovered. Default 30000. */
  readonly staleAfterMs?: number
  /** Heartbeat period; must be shorter than staleAfterMs. Default min(5000, staleAfterMs / 3). */
  readonly heartbeatMs?: number
  readonly pollMinMs?: number
  readonly pollMaxMs?: number
  /** Informational owner metadata; the opaque fencing token is generated per acquisition. */
  readonly owner?: RepositoryLockOwnerOptions
}

interface NormalizedRepositoryLockOptions {
  readonly acquireTimeoutMs: number
  readonly staleAfterMs: number
  readonly heartbeatMs: number
  readonly pollMinMs: number
  readonly pollMaxMs: number
  readonly owner?: RepositoryLockOwnerOptions
}

export interface GitWorktreeEngineConfig {
  /** Absolute path of the user's checkout (a subdirectory is canonicalized to its top level). */
  readonly repositoryRoot: string
  /** Absolute pool for linked checkouts. Default: <gitCommonDir>/agent-teams/worktrees. */
  readonly worktreesRoot?: string
  /** Absolute metadata directory. Default: <gitCommonDir>/agent-teams. */
  readonly stateDir?: string
  /** Git branch namespace owned by this engine. Default: 'agent-teams'. */
  readonly branchPrefix?: string
  /** Git executable, or an absolute executable wrapper. Default: 'git'. Never run through a shell. */
  readonly gitCommand?: string
  /** Fixed argv prefix before git arguments; intended for test/advanced executable wrappers. */
  readonly gitPrefixArgs?: readonly string[]
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  /** Identity used for checkpoint and integration commits. */
  readonly author?: WorktreeAuthor
  /** Best-effort observer in addition to the durable JSONL audit log. */
  readonly onAudit?: (event: WorktreeAuditEvent) => void | Promise<void>
  /** Injectable clock in milliseconds for deterministic tests. */
  readonly now?: () => number
  /** Bounded retry policy for transient sharing errors while replacing a record. */
  readonly recordReplace?: RecordReplacePolicy
  /** Cross-process repository mutation lock policy. Default lock file: <stateDir>/repository.lock. */
  readonly repositoryLock?: RepositoryLockOptions
}

interface NormalizedRecordReplacePolicy {
  readonly maxAttempts: number
  readonly baseDelayMs: number
  readonly maxDelayMs: number
  readonly rename: (source: string, destination: string) => Promise<void>
  readonly sleep: (delayMs: number) => Promise<void>
  readonly random: () => number
}

interface NormalizedWorktreeConfig {
  repositoryRoot: string
  worktreesRoot?: string
  stateDir?: string
  branchPrefix: string
  gitCommand: string
  gitPrefixArgs: readonly string[]
  timeoutMs: number
  maxOutputBytes: number
  author: WorktreeAuthor
  onAudit?: (event: WorktreeAuditEvent) => void | Promise<void>
  now: () => number
  recordReplace: NormalizedRecordReplacePolicy
  repositoryLock: NormalizedRepositoryLockOptions
}

export interface WorktreeCheckpoint {
  readonly commit: string
  readonly at: string
  readonly message: string
}

export interface WorktreeIntegrationRecord {
  readonly at: string
  readonly targetBranch: string
  readonly targetRef: string
  readonly previousTargetCommit: string
  readonly sourceCommit: string
  readonly newTargetCommit: string
  readonly strategy: 'fast_forward' | 'merge'
}

export interface WorktreeCleanupRequest {
  readonly force: boolean
  readonly at: string
}

export interface WorktreeRecord {
  readonly version: typeof WORKTREE_RECORD_VERSION
  readonly id: string
  readonly memberId: string
  readonly taskId?: string
  readonly name?: string
  readonly repositoryRoot: string
  readonly gitCommonDir: string
  readonly path: string
  readonly branch: string
  readonly branchRef: string
  readonly branchPrefix: string
  readonly baseCommit: string
  readonly headCommit: string | null
  readonly state: WorktreeState
  readonly createdAt: string
  readonly updatedAt: string
  readonly checkpoints: readonly WorktreeCheckpoint[]
  readonly integrations: readonly WorktreeIntegrationRecord[]
  readonly cleanupRequested?: WorktreeCleanupRequest
  readonly removedAt?: string
  readonly rolledBackAt?: string
  readonly lastError?: string
}

export interface ProvisionWorktreeRequest {
  readonly memberId: string
  readonly taskId?: string
  /** Display-only metadata. Never used as a path, branch, or shell token. */
  readonly name?: string
  /** Local commit-ish to resolve and capture. Default: current HEAD. */
  readonly base?: string
}

export interface WorktreeFileChange {
  readonly path: string
  readonly indexStatus: string
  readonly workTreeStatus: string
  readonly staged: boolean
  readonly unstaged: boolean
  readonly untracked: boolean
  readonly conflicted: boolean
}

export interface WorktreeStatus {
  readonly worktreeId: string
  readonly memberId: string
  readonly branch: string
  readonly branchRef: string
  readonly path: string
  readonly repositoryRoot: string
  readonly state: WorktreeState
  readonly baseCommit: string
  readonly headCommit: string
  readonly aheadOfBase: number
  readonly clean: boolean
  readonly staged: readonly string[]
  readonly unstaged: readonly string[]
  readonly untracked: readonly string[]
  readonly conflicted: readonly string[]
  readonly changedFiles: readonly string[]
  readonly changes: readonly WorktreeFileChange[]
}

export interface ChangedFiles {
  readonly staged: readonly string[]
  readonly unstaged: readonly string[]
  readonly untracked: readonly string[]
  readonly conflicted: readonly string[]
  readonly all: readonly string[]
}

export interface DiffOptions {
  /** Diff the index rather than the working tree. */
  readonly staged?: boolean
  /** Diff against the captured base commit instead of HEAD (includes committed work). */
  readonly base?: boolean
  /** Unified context lines, integer 0..1000. Default: Git's default. */
  readonly contextLines?: number
  /** Optional literal repository-relative pathspec, contained inside the worktree. */
  readonly path?: string
}

export interface CheckpointOptions {
  readonly message?: string
  readonly author?: Partial<WorktreeAuthor>
}

export interface CheckpointResult {
  readonly worktreeId: string
  readonly committed: boolean
  readonly commit: string
  readonly headCommit: string
  readonly message?: string
}

export interface IntegrationRequest {
  /** Explicit local branch name (or refs/heads/<name>). Must already exist. */
  readonly target: string
  readonly message?: string
  /** Optional pin obtained from a previous prepareIntegration targetCommit. */
  readonly expectedTargetCommit?: string
}

export type IntegrationPlanStatus = 'up_to_date' | 'fast_forward' | 'merge' | 'conflict'
export type IntegrationBlockReason = 'target_checked_out' | 'conflict'

export interface IntegrationPlan {
  readonly worktreeId: string
  readonly memberId: string
  readonly sourceBranch: string
  readonly sourceRef: string
  readonly sourceCommit: string
  readonly targetBranch: string
  readonly targetRef: string
  readonly targetCommit: string
  readonly targetCheckedOut: boolean
  readonly targetWorktreePath: string | null
  readonly status: IntegrationPlanStatus
  /** Conflicted paths reported by git merge-tree; empty unless status is conflict. */
  readonly conflicts: readonly string[]
  /** Tree written by git merge-tree for a clean non-fast-forward merge; otherwise null. */
  readonly mergeTree: string | null
  /** Commit the target would point at for fast-forward, or source if up-to-date. */
  readonly fastForwardCommit: string | null
  readonly applicable: boolean
  readonly reason?: IntegrationBlockReason
}

export interface IntegrationResult extends IntegrationPlan {
  readonly applied: boolean
  readonly previousTargetCommit: string
  readonly newTargetCommit?: string
  readonly strategy?: 'fast_forward' | 'merge'
}

export interface CleanupOptions { readonly force?: boolean }

export interface CleanupResult {
  readonly worktreeId: string
  readonly removed: boolean
  readonly alreadyRemoved: boolean
  readonly forced: boolean
  readonly pathRemoved: boolean
  readonly branchRemoved: boolean
}

export interface RecoveryEntry {
  readonly worktreeId: string
  readonly memberId: string
  readonly stateBefore: WorktreeState
  readonly stateAfter: WorktreeState
  readonly action: string
  readonly issues: readonly string[]
}

export interface RecoveryReport {
  readonly checkedAt: string
  readonly entries: readonly RecoveryEntry[]
}

export interface AuditFilter {
  readonly worktreeId?: string
  readonly action?: string
  /** Return at most the last N matching events. */
  readonly limit?: number
}

export interface ListWorktreesOptions { readonly includeRemoved?: boolean }

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class WorktreeError extends Error {
  readonly code: string
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorktreeError'
    this.code = code
  }
}

export class WorktreeConfigError extends WorktreeError {
  readonly path: string
  constructor(pathName: string, message: string) {
    super('invalid_config', pathName + ': ' + message)
    this.name = 'WorktreeConfigError'
    this.path = pathName
  }
}

export class WorktreeInputError extends WorktreeError {
  readonly field: string
  constructor(field: string, message: string) {
    super('invalid_input', field + ': ' + message)
    this.name = 'WorktreeInputError'
    this.field = field
  }
}

export class WorktreeGitError extends WorktreeError {
  readonly command: readonly string[]
  readonly cwd: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly stdout: string
  readonly stderr: string
  constructor(message: string, fields: {
    command: readonly string[]; cwd: string; exitCode: number | null; signal: string | null
    timedOut: boolean; aborted: boolean; stdout: string; stderr: string; cause?: unknown
  }) {
    super('git_command_failed', message, fields.cause === undefined ? undefined : { cause: fields.cause })
    this.name = 'WorktreeGitError'
    this.command = fields.command
    this.cwd = fields.cwd
    this.exitCode = fields.exitCode
    this.signal = fields.signal
    this.timedOut = fields.timedOut
    this.aborted = fields.aborted
    this.stdout = fields.stdout
    this.stderr = fields.stderr
  }
}

export class WorktreeNotFoundError extends WorktreeError {
  readonly worktreeId: string
  constructor(worktreeId: string) {
    super('worktree_not_found', 'Unknown AgentTeams worktree record: ' + worktreeId)
    this.name = 'WorktreeNotFoundError'
    this.worktreeId = worktreeId
  }
}

export class WorktreeStateError extends WorktreeError {
  readonly worktreeId?: string
  constructor(code: string, message: string, worktreeId?: string, options?: ErrorOptions) {
    super(code, message, options)
    this.name = 'WorktreeStateError'
    this.worktreeId = worktreeId
  }
}

export class WorktreeOwnershipError extends WorktreeError {
  readonly worktreeId: string
  constructor(code: string, message: string, worktreeId: string) {
    super(code, message)
    this.name = 'WorktreeOwnershipError'
    this.worktreeId = worktreeId
  }
}

export class WorktreeDirtyError extends WorktreeError {
  readonly worktreeId: string
  readonly status: WorktreeStatus
  constructor(worktreeId: string, status: WorktreeStatus, action: string) {
    super('worktree_dirty', 'Refusing to ' + action + ' worktree ' + worktreeId + ': it has uncommitted changes (' + status.changedFiles.slice(0, 8).join(', ') + ')')
    this.name = 'WorktreeDirtyError'
    this.worktreeId = worktreeId
    this.status = status
  }
}

export class WorktreeUnmergedError extends WorktreeError {
  readonly worktreeId: string
  readonly branch: string
  readonly headCommit: string
  readonly baseCommit: string
  constructor(record: WorktreeRecord, headCommit: string) {
    super('unmerged_commits', 'Refusing to delete branch ' + record.branch + ' for worktree ' + record.id + ': commit ' + headCommit + ' is not contained in the base or a recorded integration target; pass force: true to discard it explicitly')
    this.name = 'WorktreeUnmergedError'
    this.worktreeId = record.id
    this.branch = record.branch
    this.headCommit = headCommit
    this.baseCommit = record.baseCommit
  }
}

export class WorktreeProvisionError extends WorktreeError {
  readonly worktreeId: string
  readonly rolledBack: boolean
  constructor(worktreeId: string, message: string, rolledBack: boolean, cause?: unknown) {
    super('provision_failed', message, cause === undefined ? undefined : { cause })
    this.name = 'WorktreeProvisionError'
    this.worktreeId = worktreeId
    this.rolledBack = rolledBack
  }
}

export class WorktreeCleanupError extends WorktreeError {
  readonly worktreeId: string
  constructor(worktreeId: string, message: string, cause?: unknown) {
    super('cleanup_incomplete', message, cause === undefined ? undefined : { cause })
    this.name = 'WorktreeCleanupError'
    this.worktreeId = worktreeId
  }
}

export class WorktreeIntegrationError extends WorktreeError {
  readonly worktreeId?: string
  readonly target?: string
  constructor(code: string, message: string, fields: { worktreeId?: string; target?: string; cause?: unknown } = {}) {
    super(code, message, fields.cause === undefined ? undefined : { cause: fields.cause })
    this.name = 'WorktreeIntegrationError'
    if (fields.worktreeId !== undefined) this.worktreeId = fields.worktreeId
    if (fields.target !== undefined) this.target = fields.target
  }
}

/** The cross-process repository lock could not be acquired, was lost, or could not be released. */
export class RepositoryLockError extends WorktreeError {
  readonly lockFile?: string
  readonly owner?: RepositoryLockOwner
  constructor(code: string, message: string, fields: { lockFile?: string; owner?: RepositoryLockOwner; cause?: unknown } = {}) {
    super(code, message, fields.cause === undefined ? undefined : { cause: fields.cause })
    this.name = 'RepositoryLockError'
    if (fields.lockFile !== undefined) this.lockFile = fields.lockFile
    if (fields.owner !== undefined) this.owner = fields.owner
  }
}

// ---------------------------------------------------------------------------
// Configuration and validation
// ---------------------------------------------------------------------------

function hasNul(value: string): boolean { return value.includes('\u0000') }
function hasControl(value: string): boolean { return /[\u0000-\u001f\u007f]/.test(value) }
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateBranchPrefix(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || hasControl(value)) throw new WorktreeConfigError('branchPrefix', 'must be a non-empty Git branch prefix without control characters')
  if (value.length > 160) throw new WorktreeConfigError('branchPrefix', 'must be at most 160 characters')
  if (value.startsWith('/') || value.endsWith('/') || value.startsWith('-') || value.includes('//')) throw new WorktreeConfigError('branchPrefix', 'must be relative and cannot start/end with a slash or start with a dash')
  for (const segment of value.split('/')) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment) || segment.endsWith('.') || segment.endsWith('.lock') || segment.includes('..')) {
      throw new WorktreeConfigError('branchPrefix', 'contains a segment that is not a safe Git ref component')
    }
  }
}

function validateAuthor(author: unknown, pathName: string): WorktreeAuthor {
  if (!isRecordObject(author)) throw new WorktreeConfigError(pathName, 'must be an object with name and email')
  const name = author.name
  const email = author.email
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > 128 || /[<>\u0000-\u001f\u007f]/.test(name)) throw new WorktreeConfigError(pathName + '.name', 'must be a non-empty single-line identity without angle brackets')
  if (typeof email !== 'string' || email.length > 200 || /[\s<>\u0000-\u001f\u007f]/.test(email) || !email.includes('@')) throw new WorktreeConfigError(pathName + '.email', 'must be a single-line email address without whitespace or angle brackets')
  return Object.freeze({ name: name.trim(), email })
}

function normalizeRecordReplacePolicy(policy: unknown): NormalizedRecordReplacePolicy {
  if (policy === undefined) {
    return Object.freeze({
      maxAttempts: DEFAULT_RECORD_REPLACE_MAX_ATTEMPTS,
      baseDelayMs: DEFAULT_RECORD_REPLACE_BASE_DELAY_MS,
      maxDelayMs: DEFAULT_RECORD_REPLACE_MAX_DELAY_MS,
      rename: (source: string, destination: string) => fs.rename(source, destination),
      sleep: (delayMs: number) => new Promise<void>((resolve) => { setTimeout(resolve, delayMs) }),
      random: () => Math.random(),
    })
  }
  if (!isRecordObject(policy)) throw new WorktreeConfigError('recordReplace', 'must be an object')
  const maxAttempts = policy.maxAttempts ?? DEFAULT_RECORD_REPLACE_MAX_ATTEMPTS
  if (typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 32) throw new WorktreeConfigError('recordReplace.maxAttempts', 'must be an integer from 1 through 32')
  const baseDelayMs = policy.baseDelayMs ?? DEFAULT_RECORD_REPLACE_BASE_DELAY_MS
  if (typeof baseDelayMs !== 'number' || !Number.isFinite(baseDelayMs) || baseDelayMs < 0 || baseDelayMs > 1000) throw new WorktreeConfigError('recordReplace.baseDelayMs', 'must be a finite number from 0 through 1000')
  const maxDelayMs = policy.maxDelayMs ?? Math.max(DEFAULT_RECORD_REPLACE_MAX_DELAY_MS, baseDelayMs)
  if (typeof maxDelayMs !== 'number' || !Number.isFinite(maxDelayMs) || maxDelayMs < 0 || maxDelayMs > 1000) throw new WorktreeConfigError('recordReplace.maxDelayMs', 'must be a finite number from 0 through 1000')
  if (maxDelayMs < baseDelayMs) throw new WorktreeConfigError('recordReplace.maxDelayMs', 'must be greater than or equal to baseDelayMs')
  for (const key of ['rename', 'sleep', 'random'] as const) {
    if (policy[key] !== undefined && typeof policy[key] !== 'function') throw new WorktreeConfigError('recordReplace.' + key, 'must be a function')
  }
  return Object.freeze({
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    rename: (policy.rename as NormalizedRecordReplacePolicy['rename'] | undefined) ?? ((source: string, destination: string) => fs.rename(source, destination)),
    sleep: (policy.sleep as NormalizedRecordReplacePolicy['sleep'] | undefined) ?? ((delayMs: number) => new Promise<void>((resolve) => { setTimeout(resolve, delayMs) })),
    random: (policy.random as NormalizedRecordReplacePolicy['random'] | undefined) ?? (() => Math.random()),
  })
}

/**
 * Replace a record file using its existing same-directory temp file. Only
 * sharing/code collisions on the atomic rename are retried; malformed paths,
 * I/O errors, missing files and corrupt metadata are never masked. The final
 * error is the original error after the bounded policy is exhausted.
 * Returns the number of rename attempts used.
 */
export async function replaceFileWithRetry(source: string, destination: string, policy?: RecordReplacePolicy): Promise<number> {
  const options = normalizeRecordReplacePolicy(policy)
  for (let attempt = 1; ; attempt += 1) {
    try {
      await options.rename(source, destination)
      return attempt
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code
      if (typeof code !== 'string' || !RECORD_REPLACE_TRANSIENT_CODES.includes(code) || attempt >= options.maxAttempts) throw error
      const cap = Math.min(options.maxDelayMs, options.baseDelayMs * (2 ** Math.min(attempt - 1, 20)))
      const random = options.random()
      if (typeof random !== 'number' || !Number.isFinite(random) || random < 0 || random > 1) throw new WorktreeConfigError('recordReplace.random', 'must return a finite number in [0, 1]')
      const delay = cap === 0 ? 0 : Math.round(cap * (0.5 + 0.5 * random))
      await options.sleep(delay)
    }
  }
}

/** Validate an engine configuration synchronously; filesystem/Git checks happen on initialize(). */
export function validateWorktreeConfig(config: GitWorktreeEngineConfig): void {
  if (!isRecordObject(config)) throw new WorktreeConfigError('config', 'must be an object')
  if (typeof config.repositoryRoot !== 'string' || config.repositoryRoot.length === 0 || hasNul(config.repositoryRoot) || !path.isAbsolute(config.repositoryRoot)) throw new WorktreeConfigError('repositoryRoot', 'must be an absolute path')
  for (const key of ['worktreesRoot', 'stateDir'] as const) {
    const value = config[key]
    if (value !== undefined && (typeof value !== 'string' || value.length === 0 || hasNul(value) || !path.isAbsolute(value))) throw new WorktreeConfigError(key, 'must be an absolute path when provided')
  }
  validateBranchPrefix(config.branchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX)
  if (config.gitCommand !== undefined && (typeof config.gitCommand !== 'string' || config.gitCommand.trim().length === 0 || hasNul(config.gitCommand))) throw new WorktreeConfigError('gitCommand', 'must be a non-empty executable name or path')
  if (config.gitPrefixArgs !== undefined) {
    if (!Array.isArray(config.gitPrefixArgs) || config.gitPrefixArgs.some((value: unknown) => typeof value !== 'string' || hasNul(value))) throw new WorktreeConfigError('gitPrefixArgs', 'must be an array of strings without NUL')
    if (config.gitPrefixArgs.length > 32) throw new WorktreeConfigError('gitPrefixArgs', 'must contain at most 32 entries')
  }
  if (config.timeoutMs !== undefined && (typeof config.timeoutMs !== 'number' || !Number.isFinite(config.timeoutMs) || config.timeoutMs <= 0)) throw new WorktreeConfigError('timeoutMs', 'must be a positive finite number')
  if (config.maxOutputBytes !== undefined && (typeof config.maxOutputBytes !== 'number' || !Number.isSafeInteger(config.maxOutputBytes) || config.maxOutputBytes < 1024)) throw new WorktreeConfigError('maxOutputBytes', 'must be an integer of at least 1024 bytes')
  if (config.author !== undefined) validateAuthor(config.author, 'author')
  if (config.onAudit !== undefined && typeof config.onAudit !== 'function') throw new WorktreeConfigError('onAudit', 'must be a function')
  if (config.now !== undefined && typeof config.now !== 'function') throw new WorktreeConfigError('now', 'must be a function')
  normalizeRecordReplacePolicy(config.recordReplace)
  normalizeRepositoryLockOptions(config.repositoryLock)
}

function normalizeConfig(config: GitWorktreeEngineConfig): NormalizedWorktreeConfig {
  validateWorktreeConfig(config)
  const author = config.author === undefined ? DEFAULT_WORKTREE_AUTHOR : validateAuthor(config.author, 'author')
  return {
    repositoryRoot: path.resolve(config.repositoryRoot),
    ...(config.worktreesRoot !== undefined ? { worktreesRoot: path.resolve(config.worktreesRoot) } : {}),
    ...(config.stateDir !== undefined ? { stateDir: path.resolve(config.stateDir) } : {}),
    branchPrefix: config.branchPrefix ?? DEFAULT_WORKTREE_BRANCH_PREFIX,
    gitCommand: config.gitCommand ?? 'git',
    gitPrefixArgs: Object.freeze([...(config.gitPrefixArgs ?? [])]),
    timeoutMs: config.timeoutMs ?? DEFAULT_WORKTREE_TIMEOUT_MS,
    maxOutputBytes: config.maxOutputBytes ?? DEFAULT_WORKTREE_MAX_OUTPUT_BYTES,
    author,
    ...(config.onAudit !== undefined ? { onAudit: config.onAudit } : {}),
    now: config.now ?? (() => Date.now()),
    recordReplace: normalizeRecordReplacePolicy(config.recordReplace),
    repositoryLock: normalizeRepositoryLockOptions(config.repositoryLock),
  }
}

/** Derive the safe ASCII branch slug for a member id. The raw id is kept only in JSON metadata. */
export function worktreeMemberSlug(memberId: string): string {
  const slug = String(memberId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '')
  return slug.length === 0 ? 'member' : slug
}

function validateMemberId(value: unknown, field = 'memberId'): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256 || hasControl(value)) throw new WorktreeInputError(field, 'must be a non-empty string of at most 256 characters without control characters')
  return value
}

function validateOptionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max || hasControl(value)) throw new WorktreeInputError(field, 'must be a string of at most ' + max + ' characters without control characters')
  return value
}

function validateCommitMessage(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.includes('\u0000') || value.trim().length === 0 || value.length > 10_000) throw new WorktreeInputError(field, 'must be a non-empty UTF-8 message of at most 10000 characters without NUL')
  return value
}

function validateRevision(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 1024 || hasControl(value)) throw new WorktreeInputError('base', 'must be a non-empty local revision string without control characters')
  return value
}

function assertOid(value: string, what: string): string {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value)) throw new WorktreeStateError('unexpected_git_output', 'Git returned an unexpected object id for ' + what)
  return value
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max) + '…'
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

async function pathExists(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function canonicalExistingSync(target: string): string {
  return realpathSync.native(target)
}

async function canonicalPotentialPath(target: string): Promise<string> {
  let current = path.resolve(target)
  const tail: string[] = []
  for (;;) {
    try {
      const base = canonicalExistingSync(current)
      return tail.length === 0 ? base : path.join(base, ...tail.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      tail.push(path.basename(current))
      current = parent
    }
  }
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const rel = path.relative(path.resolve(ancestor), path.resolve(candidate))
  if (rel === '') return true
  const normalized = process.platform === 'win32' ? rel.toLowerCase() : rel
  return normalized.split(path.sep)[0] === '..' ? false : !path.isAbsolute(rel)
}

// ---------------------------------------------------------------------------
// Shell-free Git execution
// ---------------------------------------------------------------------------

interface GitRunOptions {
  readonly allowExit?: readonly number[]
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

interface GitResult { readonly stdout: string; readonly stderr: string; readonly exitCode: number }

const GIT_GLOBAL_SAFETY_ARGS: readonly string[] = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'commit.gpgsign=false',
])

function buildGitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS', 'GIT_PREFIX', 'GIT_OPTIONAL_LOCKS',
  ]) delete env[key]
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/.test(key)) delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_PAGER = 'cat'
  env.PAGER = 'cat'
  if (extra !== undefined) for (const [key, value] of Object.entries(extra)) env[key] = value
  return env
}

function runGit(config: NormalizedWorktreeConfig, cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
  const fullArgs = [...config.gitPrefixArgs, ...GIT_GLOBAL_SAFETY_ARGS, ...args]
  const display = [config.gitCommand, ...fullArgs]
  return new Promise((resolve, reject) => {
    try {
      execFile(config.gitCommand, fullArgs, {
        cwd,
        env: buildGitEnv(options.env),
        timeout: config.timeoutMs,
        maxBuffer: config.maxOutputBytes,
        windowsHide: true,
        encoding: 'utf8',
        killSignal: 'SIGKILL',
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }, (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '')
        if (error === null || error === undefined) {
          resolve({ stdout: out, stderr: errText, exitCode: 0 })
          return
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null; status?: number | null }
        const numericExit = typeof e.code === 'number' ? e.code : (typeof e.status === 'number' ? e.status : null)
        const aborted = options.signal?.aborted === true || e.name === 'AbortError' || e.code === 'ABORT_ERR'
        const timedOut = !aborted && (e.code === 'ETIMEDOUT' || (e.killed === true && (numericExit !== null || e.code === null || e.code === undefined)))
        if (numericExit !== null && !timedOut && !aborted && (options.allowExit ?? []).includes(numericExit)) {
          resolve({ stdout: out, stderr: errText, exitCode: numericExit })
          return
        }
        const detail = errText.trim().length > 0 ? errText.trim() : (error.message || String(error))
        const label = timedOut ? 'Git command timed out' : aborted ? 'Git command was aborted' : 'Git command failed'
        reject(new WorktreeGitError(label + ' (' + args.slice(0, 3).join(' ') + '): ' + truncate(detail, 4000), {
          command: display, cwd, exitCode: numericExit, signal: e.signal ?? null, timedOut, aborted,
          stdout: out, stderr: errText, cause: error,
        }))
      })
    } catch (error) {
      reject(new WorktreeGitError('Unable to start Git: ' + errorMessage(error), {
        command: display, cwd, exitCode: null, signal: null, timedOut: false, aborted: false, stdout: '', stderr: '', cause: error,
      }))
    }
  })
}

// ---------------------------------------------------------------------------
// Git output parsers and small helpers
// ---------------------------------------------------------------------------

interface RegisteredWorktree {
  readonly path: string
  readonly head: string | null
  readonly branch: string | null
  readonly detached: boolean
  readonly bare: boolean
  readonly locked: boolean
  readonly prunable: boolean
}

// ---------------------------------------------------------------------------
// Cross-process repository mutation lock
// ---------------------------------------------------------------------------

export interface RepositoryLockOwner {
  readonly token: string
  readonly pid: number
  readonly hostname: string
  readonly createdAt: string
  readonly purpose?: string
  readonly memberId?: string
  readonly taskId?: string
}

export interface RepositoryLockHandle {
  readonly lockFile: string
  readonly token: string
  readonly owner: RepositoryLockOwner
  readonly acquiredAtMs: number
  readonly waitedMs: number
  /** Remove the lock only if this handle still owns it; otherwise throws REPOSITORY_LOCK_LOST. */
  release(): Promise<void>
}

function normalizeRepositoryLockOptions(options: unknown): NormalizedRepositoryLockOptions {
  if (options === undefined) {
    return Object.freeze({ acquireTimeoutMs: 15_000, staleAfterMs: 30_000, heartbeatMs: 5_000, pollMinMs: 15, pollMaxMs: 200 })
  }
  if (!isRecordObject(options)) throw new WorktreeConfigError('repositoryLock', 'must be an object')
  for (const key of Object.keys(options)) {
    if (!['acquireTimeoutMs', 'staleAfterMs', 'heartbeatMs', 'pollMinMs', 'pollMaxMs', 'owner'].includes(key)) throw new WorktreeConfigError('repositoryLock.' + key, 'is not a supported option')
  }
  const numberField = (key: 'acquireTimeoutMs' | 'staleAfterMs' | 'heartbeatMs' | 'pollMinMs' | 'pollMaxMs', min: number, max: number, fallback: number): number => {
    const value = options[key] ?? fallback
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new WorktreeConfigError('repositoryLock.' + key, 'must be an integer from ' + min + ' through ' + max)
    return value
  }
  const staleAfterMs = numberField('staleAfterMs', 100, 3_600_000, 30_000)
  const heartbeatMs = numberField('heartbeatMs', 10, staleAfterMs, Math.min(5_000, Math.max(10, Math.floor(staleAfterMs / 3))))
  if (heartbeatMs >= staleAfterMs) throw new WorktreeConfigError('repositoryLock.heartbeatMs', 'must be shorter than staleAfterMs')
  const acquireTimeoutMs = numberField('acquireTimeoutMs', 0, 300_000, 15_000)
  const pollMinMs = numberField('pollMinMs', 1, 1_000, 15)
  const pollMaxMs = numberField('pollMaxMs', pollMinMs, 2_000, Math.max(pollMinMs, 200))
  let owner: RepositoryLockOwnerOptions | undefined
  if (options.owner !== undefined) {
    if (!isRecordObject(options.owner)) throw new WorktreeConfigError('repositoryLock.owner', 'must be an object')
    for (const key of Object.keys(options.owner)) {
      if (!['purpose', 'memberId', 'taskId'].includes(key)) throw new WorktreeConfigError('repositoryLock.owner.' + key, 'is not a supported owner field')
      const value = options.owner[key]
      if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256 || hasControl(value)) throw new WorktreeConfigError('repositoryLock.owner.' + key, 'must be a non-empty single-line string of at most 256 characters')
    }
    owner = Object.freeze({ ...(options.owner as RepositoryLockOwnerOptions) })
  }
  return Object.freeze({ acquireTimeoutMs, staleAfterMs, heartbeatMs, pollMinMs, pollMaxMs, ...(owner !== undefined ? { owner } : {}) })
}

function parseRepositoryLockOwner(raw: string): RepositoryLockOwner | null {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!isRecordObject(parsed)) return null
  if (typeof parsed.token !== 'string' || !/^[0-9a-f]{32}$/.test(parsed.token) || typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 || typeof parsed.hostname !== 'string' || parsed.hostname.length === 0 || parsed.hostname.length > 256 || typeof parsed.createdAt !== 'string' || parsed.createdAt.length === 0 || parsed.createdAt.length > 64) return null
  for (const key of ['purpose', 'memberId', 'taskId'] as const) {
    if (parsed[key] !== undefined && (typeof parsed[key] !== 'string' || parsed[key].length === 0 || parsed[key].length > 256 || hasControl(parsed[key]))) return null
  }
  return parsed as unknown as RepositoryLockOwner
}

function lockDelay(ms: number): Promise<void> { return new Promise((resolve) => { setTimeout(resolve, Math.max(1, ms)) }) }

/**
 * Acquire a repository mutation lock using an atomic exclusive-create lock
 * file. The file holds an opaque fencing token and owner metadata. A live
 * owner renews the file mtime as a heartbeat; a contender only recovers a lock
 * whose heartbeat is older than staleAfterMs, by atomically renaming the
 * observed stale file and re-checking that it stayed stale. This is reliable
 * for cooperating processes on one local machine/filesystem; it is not a
 * distributed lease (no fencing at the storage layer, no clock-skew
 * tolerance across hosts, and NFS/SMB semantics are not claimed).
 */
export async function acquireRepositoryLock(lockFile: string, options: RepositoryLockOptions = {}): Promise<RepositoryLockHandle> {
  if (typeof lockFile !== 'string' || lockFile.length === 0 || hasNul(lockFile) || !path.isAbsolute(lockFile)) throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Repository lock path must be an absolute path')
  const policy = normalizeRepositoryLockOptions(options)
  try { await fs.mkdir(path.dirname(lockFile), { recursive: true }) } catch (error) { throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to create repository lock directory: ' + errorMessage(error), { lockFile, cause: error }) }
  const token = randomBytes(16).toString('hex')
  const owner: RepositoryLockOwner = Object.freeze({ token, pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString(), ...(policy.owner ?? {}) })
  const started = Date.now()
  const deadline = started + policy.acquireTimeoutMs
  let waited = 0
  for (;;) {
    let created = false
    let createContention: unknown
    try {
      const handle = await fs.open(lockFile, 'wx')
      let failure: unknown
      let failed = false
      try {
        await handle.writeFile(JSON.stringify(owner) + '\n', 'utf8')
        await handle.sync().catch(() => undefined)
      } catch (error) { failure = error; failed = true }
      try {
        await handle.close()
      } catch (error) { if (!failed) { failure = error; failed = true } }
      if (failed) {
        // Do not route a write/close failure through contention classification:
        // this attempt created the file, owns it, and must remove the incomplete token.
        await discardIncompleteLockFile(lockFile)
        throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to initialize repository lock ' + lockFile + ': ' + errorMessage(failure), { lockFile, owner, cause: failure })
      }
      created = true
    } catch (error) {
      if (error instanceof RepositoryLockError) throw error
      const code = lockFileErrorCode(error)
      if (code !== 'EEXIST') {
        if (!isLockContentionError(error)) throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to create repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
        // EPERM/EACCES/EBUSY may be a transient Windows sharing or delete-pending
        // collision. Probe below; only bounded retry is allowed, never success.
        createContention = error
      }
    }
    if (created) break
    let observed: { mtimeMs: number } | null = null
    try {
      observed = await retryLockFilesystemOperation(() => fs.stat(lockFile), { deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: Math.max(1, Math.min(policy.pollMinMs, 20)), maxDelayMs: Math.max(1, Math.min(policy.pollMaxMs, 50)) })
    } catch (error) {
      if (lockFileErrorCode(error) === 'ENOENT') {
        if (Date.now() >= deadline) {
          if (createContention !== undefined) {
            throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to create repository lock ' + lockFile + ': ' + errorMessage(createContention), { lockFile, owner, cause: createContention })
          }
          // An EEXIST holder released at the deadline: fall through to the normal timeout report.
        } else {
          // Do not spin when a contended entry is repeatedly appearing/disappearing.
          await lockDelay(Math.max(1, Math.min(policy.pollMinMs, 15)))
          continue
        }
      } else {
        throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to inspect repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
      }
    }
    if (observed !== null && Date.now() - observed.mtimeMs >= policy.staleAfterMs) {
      const tombstone = lockFile + '.stale-' + process.pid + '-' + randomBytes(6).toString('hex')
      let renamed = false
      try {
        await retryLockFilesystemOperation(() => fs.rename(lockFile, tombstone), { deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 15 })
        renamed = true
      } catch (error) {
        const code = lockFileErrorCode(error)
        if (code === 'ENOENT') continue
        // Sharing violations are retried on subsequent polls within the timeout.
        if (!isLockContentionError(error)) {
          throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to recover stale repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
        }
      }
      if (renamed) {
        let moved: { mtimeMs: number } | null = null
        try {
          moved = await retryLockFilesystemOperation(() => fs.stat(tombstone), { deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 1, maxDelayMs: 15 })
        } catch (error) {
          if (lockFileErrorCode(error) !== 'ENOENT') {
            throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to inspect recovered repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
          }
        }
        if (moved !== null) {
          const stillStale = Date.now() - moved.mtimeMs >= policy.staleAfterMs
          if (stillStale) {
            // Only the tombstone we just moved, and only while it is still stale, is removed.
            try {
              await retryLockFilesystemOperation(async () => {
                try { await fs.unlink(tombstone) } catch (error) { if (lockFileErrorCode(error) !== 'ENOENT') throw error }
              }, { deadline, maxAttempts: 10, baseDelayMs: 1, maxDelayMs: 15 })
            } catch (error) {
              throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to remove stale repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
            }
            continue
          }
          // The owner heartbeated between stat and rename. Restore the lock
          // without overwriting a newer owner. A still-fresh foreign lock is never deleted.
          let restored = false
          try {
            await retryLockFilesystemOperation(() => fs.link(tombstone, lockFile), { deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 15 })
            restored = true
          } catch (error) {
            const code = lockFileErrorCode(error)
            if (code !== 'EEXIST') {
              try {
                await retryLockFilesystemOperation(() => fs.copyFile(tombstone, lockFile, 1), { deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 15 })
                restored = true
              } catch (copyError) {
                if (lockFileErrorCode(copyError) !== 'EEXIST') {
                  throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to restore renewed repository lock ' + lockFile + ': ' + errorMessage(copyError), { lockFile, owner, cause: copyError })
                }
              }
            }
          }
          if (restored) {
            try {
              await retryLockFilesystemOperation(async () => {
                try { await fs.unlink(tombstone) } catch (error) { if (lockFileErrorCode(error) !== 'ENOENT') throw error }
              }, { deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 15 })
            } catch (error) {
              throw new RepositoryLockError('REPOSITORY_LOCK_IO', 'Unable to finish restoring renewed repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
            }
          }
        }
      }
    }
    const elapsed = Date.now() - started
    if (elapsed >= policy.acquireTimeoutMs) {
      let holder: RepositoryLockOwner | undefined
      try { holder = parseRepositoryLockOwner(await fs.readFile(lockFile, 'utf8')) ?? undefined } catch { /* lock may have just been released */ }
      throw new RepositoryLockError('REPOSITORY_LOCK_TIMEOUT', 'Timed out after ' + elapsed + 'ms waiting for repository lock ' + lockFile + (holder ? ' held by pid ' + holder.pid + ' on ' + holder.hostname + ' (' + holder.purpose + ')' : ''), { lockFile, owner: holder ?? owner })
    }
    const cap = Math.min(policy.pollMaxMs, policy.pollMinMs * (2 ** Math.min(waited, 8)))
    const jitter = Math.min(cap, Math.max(policy.pollMinMs, Math.floor(cap * (0.5 + Math.random() * 0.5))))
    const delay = Math.min(jitter, Math.max(1, policy.acquireTimeoutMs - elapsed))
    waited += 1
    await lockDelay(delay)
  }
  const acquiredAtMs = Date.now()
  let released = false
  const heartbeat = setInterval(() => {
    if (released) return
    void (async () => {
      try {
        const current = parseRepositoryLockOwner(await fs.readFile(lockFile, 'utf8'))
        if (released || current?.token !== token) return
        const now = new Date()
        await fs.utimes(lockFile, now, now)
      } catch { /* a lost lock is reported by release(); never throw from a timer */ }
    })()
  }, policy.heartbeatMs)
  heartbeat.unref?.()
  const handle: RepositoryLockHandle = Object.freeze({
    lockFile, token, owner, acquiredAtMs, waitedMs: acquiredAtMs - started,
    async release(): Promise<void> {
      if (released) return
      released = true
      clearInterval(heartbeat)
      let raw: string
      try { raw = await retryLockFilesystemOperation(() => fs.readFile(lockFile, 'utf8')) } catch (error) {
        throw new RepositoryLockError('REPOSITORY_LOCK_LOST', 'Repository lock disappeared before release: ' + lockFile, { lockFile, owner, cause: error })
      }
      const current = parseRepositoryLockOwner(raw)
      if (current?.token !== token) throw new RepositoryLockError('REPOSITORY_LOCK_LOST', 'Repository lock is no longer owned by this handle: ' + lockFile, { lockFile, ...(current !== null ? { owner: current } : {}) })
      try {
        await retryLockFilesystemOperation(() => fs.unlink(lockFile))
      } catch (error) {
        throw new RepositoryLockError('REPOSITORY_LOCK_LOST', 'Unable to release repository lock ' + lockFile + ': ' + errorMessage(error), { lockFile, owner, cause: error })
      }
    },
  })
  return handle
}

// Git's linked-worktree administration is shared by every engine using the same
// common directory. An in-process queue avoids self-contention, and the
// exclusive lock file serializes cooperating processes (including other engines
// or CLI processes using acquireRepositoryLock on the same state directory).
const repositoryGitOperationTails = new Map<string, Promise<void>>()

async function withRepositoryGitLock<T>(lockFile: string, operation: () => Promise<T>, options?: RepositoryLockOptions): Promise<T> {
  const key = (process.platform === 'win32' ? lockFile.toLowerCase() : lockFile)
  const previous = repositoryGitOperationTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => gate)
  repositoryGitOperationTails.set(key, tail)
  await previous
  try {
    const handle = await acquireRepositoryLock(lockFile, options)
    try {
      return await operation()
    } finally {
      await handle.release()
    }
  } finally {
    release()
    if (repositoryGitOperationTails.get(key) === tail) repositoryGitOperationTails.delete(key)
  }
}

function parseWorktreeList(output: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = []
  let current: { path: string; head: string | null; branch: string | null; detached: boolean; bare: boolean; locked: boolean; prunable: boolean } | null = null
  const flush = (): void => {
    if (current !== null) {
      // Git prints worktree paths with forward slashes even on Windows. Report
      // the same native absolute form as record.path and the other public paths.
      entries.push({ ...current, path: path.resolve(current.path) })
      current = null
    }
  }
  for (const token of output.split('\u0000')) {
    if (token.length === 0) { flush(); continue }
    if (token.startsWith('worktree ')) {
      flush()
      current = { path: token.slice('worktree '.length), head: null, branch: null, detached: false, bare: false, locked: false, prunable: false }
      continue
    }
    if (current === null) continue
    if (token.startsWith('HEAD ')) current.head = token.slice(5)
    else if (token.startsWith('branch ')) current.branch = token.slice(7)
    else if (token === 'detached') current.detached = true
    else if (token === 'bare') current.bare = true
    else if (token === 'locked' || token.startsWith('locked ')) current.locked = true
    else if (token === 'prunable' || token.startsWith('prunable ')) current.prunable = true
  }
  flush()
  return entries
}

function parsePorcelainStatus(output: string): WorktreeFileChange[] {
  const changes: WorktreeFileChange[] = []
  if (output.length === 0) return changes
  const tokens = output.split('\u0000')
  for (const token of tokens) {
    if (token.length === 0) continue
    if (token.length < 4 || token[2] !== ' ') throw new WorktreeStateError('unexpected_git_output', 'Unexpected git status --porcelain=v1 -z record')
    const indexStatus = token[0] ?? ' '
    const workTreeStatus = token[1] ?? ' '
    const filePath = token.slice(3)
    const untracked = indexStatus === '?' && workTreeStatus === '?'
    const ignored = indexStatus === '!' && workTreeStatus === '!'
    if (ignored) continue
    const xy = indexStatus + workTreeStatus
    const conflicted = indexStatus === 'U' || workTreeStatus === 'U' || ['DD', 'AU', 'UD', 'UA', 'DU', 'AA'].includes(xy)
    const staged = !untracked && !conflicted && indexStatus !== ' ' && indexStatus !== '?'
    const unstaged = !untracked && !conflicted && workTreeStatus !== ' ' && workTreeStatus !== '?'
    changes.push({ path: filePath, indexStatus, workTreeStatus, staged, unstaged, untracked, conflicted })
  }
  changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return changes
}

function parseMergeTreeResult(result: GitResult): { status: 'merge' | 'conflict'; treeOid: string; conflicts: string[] } {
  const tokens = result.stdout.split('\u0000')
  const firstRaw = tokens[0] ?? ''
  const treeOid = assertOid(firstRaw.replace(/\r?\n$/, '').trim(), 'merge-tree tree')
  if (result.exitCode === 0) return { status: 'merge', treeOid, conflicts: [] }
  const conflicts: string[] = []
  for (const token of tokens.slice(1)) {
    if (token.length === 0) break
    conflicts.push(token)
  }
  return { status: 'conflict', treeOid, conflicts }
}

function normalizeDiffPath(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096 || input.includes('\u0000')) throw new WorktreeInputError('path', 'must be a non-empty relative path inside the worktree')
  if (path.isAbsolute(input) || /^[A-Za-z]:/.test(input) || /^[\\/]/.test(input)) throw new WorktreeInputError('path', 'must be repository-relative, not absolute')
  const normalized = input.replace(/\\/g, '/')
  const segments = normalized.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || segment === '.git')) throw new WorktreeInputError('path', 'must not contain empty, dot, parent, or .git segments')
  if (normalized.startsWith(':')) throw new WorktreeInputError('path', 'must be a literal path, not a pathspec expression')
  return normalized
}

interface InitializedPaths {
  readonly repositoryRoot: string
  readonly gitCommonDir: string
  readonly stateDir: string
  readonly recordsDir: string
  readonly poolRoot: string
  readonly auditFile: string
}

interface CleanupPlan {
  readonly entry: RegisteredWorktree | undefined
  readonly pathExists: boolean
  readonly branchOid: string | null
  readonly mergedVia: readonly string[]
  readonly status: WorktreeStatus | undefined
}

interface CleanupExecution { readonly pathRemoved: boolean; readonly branchRemoved: boolean }

interface CleanupInternalOptions {
  readonly finalState: 'removed' | 'failed'
  readonly failureState: WorktreeState
  readonly requireAtBase: boolean
  readonly reason: string
  readonly rollback?: boolean
}

export class GitWorktreeEngine {
  /** Normalized, immutable configuration after validation. */
  readonly config: NormalizedWorktreeConfig
  private readonly initPromise: Promise<InitializedPaths>
  private auditChain: Promise<void> = Promise.resolve()
  private readonly auditFailureList: string[] = []

  constructor(config: GitWorktreeEngineConfig) {
    this.config = normalizeConfig(config)
    this.initPromise = this.initializeInternal()
    // Avoid unhandled rejection when callers only invoke methods later.
    this.initPromise.catch(() => undefined)
  }

  private nowMs(): number {
    const value = this.config.now()
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new WorktreeStateError('invalid_clock', 'The configured worktree clock did not return a finite millisecond timestamp')
    return value
  }

  private isoNow(): string { return new Date(this.nowMs()).toISOString() }

  private async ready(): Promise<InitializedPaths> {
    return this.initPromise
  }

  private async initializeInternal(): Promise<InitializedPaths> {
    let repoRoot: string
    try {
      repoRoot = canonicalExistingSync(this.config.repositoryRoot)
      const stat = await fs.stat(repoRoot)
      if (!stat.isDirectory()) throw new Error('not a directory')
    } catch (error) {
      throw new WorktreeConfigError('repositoryRoot', 'does not name an existing directory: ' + errorMessage(error))
    }
    const topResult = await runGit(this.config, repoRoot, ['rev-parse', '--show-toplevel'])
    const topRaw = topResult.stdout.trim()
    if (topRaw.length === 0) throw new WorktreeConfigError('repositoryRoot', 'is not inside a Git working tree')
    let canonicalTop: string
    try { canonicalTop = canonicalExistingSync(topRaw) } catch (error) { throw new WorktreeConfigError('repositoryRoot', 'cannot canonicalize Git top-level: ' + errorMessage(error)) }
    const commonResult = await runGit(this.config, canonicalTop, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const commonRaw = commonResult.stdout.trim()
    if (commonRaw.length === 0) throw new WorktreeConfigError('repositoryRoot', 'cannot resolve the Git common directory')
    let commonDir: string
    try { commonDir = canonicalExistingSync(path.isAbsolute(commonRaw) ? commonRaw : path.resolve(canonicalTop, commonRaw)) } catch (error) { throw new WorktreeConfigError('repositoryRoot', 'cannot canonicalize Git common directory: ' + errorMessage(error)) }
    const prefixCheck = await runGit(this.config, canonicalTop, ['check-ref-format', 'refs/heads/' + this.config.branchPrefix + '/x'], { allowExit: [0, 1] })
    if (prefixCheck.exitCode !== 0) throw new WorktreeConfigError('branchPrefix', 'is not accepted by git check-ref-format')
    const candidateState = this.config.stateDir ?? path.join(commonDir, 'agent-teams')
    const candidatePool = this.config.worktreesRoot ?? path.join(candidateState, 'worktrees')
    // Explicit state/pool directories may live outside the repository, but must
    // never write into the primary working tree (the Git common directory is
    // metadata and is allowed). Resolve existing links before creating anything.
    for (const [field, candidate] of [['stateDir', candidateState], ['worktreesRoot', candidatePool]] as const) {
      const potential = await canonicalPotentialPath(candidate)
      if (isSameOrInside(potential, canonicalTop) && !isSameOrInside(potential, commonDir)) {
        throw new WorktreeConfigError(field, 'must not be inside the primary working tree (outside its Git common directory): ' + candidate)
      }
    }
    await fs.mkdir(candidateState, { recursive: true })
    const stateDir = canonicalExistingSync(candidateState)
    await fs.mkdir(candidatePool, { recursive: true })
    const poolRoot = canonicalExistingSync(candidatePool)
    if (poolRoot === commonDir) throw new WorktreeConfigError('worktreesRoot', 'must be a dedicated pool directory, not the Git common directory itself')
    const recordsDir = path.join(stateDir, 'records')
    await fs.mkdir(recordsDir, { recursive: true })
    return Object.freeze({ repositoryRoot: canonicalTop, gitCommonDir: commonDir, stateDir, recordsDir, poolRoot, auditFile: path.join(stateDir, 'audit.jsonl') })
  }

  /** Resolve and initialize the Git repository and metadata directories. */
  async initialize(): Promise<void> { await this.ready() }

  /** Absolute paths resolved by the engine (available after initialize()). */
  async getPaths(): Promise<{ repositoryRoot: string; gitCommonDir: string; stateDir: string; poolRoot: string }> {
    const p = await this.ready()
    return { repositoryRoot: p.repositoryRoot, gitCommonDir: p.gitCommonDir, stateDir: p.stateDir, poolRoot: p.poolRoot }
  }

  private runLocked<T>(paths: InitializedPaths, purpose: string, operation: () => Promise<T>): Promise<T> {
    const policy = this.config.repositoryLock
    return withRepositoryGitLock(path.join(paths.stateDir, 'repository.lock'), operation, { ...policy, owner: { ...(policy.owner ?? {}), purpose } })
  }

  /**
   * Run a trusted repository-scoped mutation while holding the same exclusive
   * lock file used by every engine Git mutation. Do not call locking engine
   * methods from `operation` (the lock is not reentrant); use the result only
   * for work that must be atomic with respect to other cooperating engines.
   */
  async withRepositoryLock<T>(purpose: string, operation: () => Promise<T>): Promise<T> {
    if (typeof purpose !== 'string' || purpose.trim().length === 0 || purpose.length > 200 || /[\u0000-\u001f\u007f]/.test(purpose)) throw new WorktreeInputError('purpose', 'must be a non-empty single-line string of at most 200 characters')
    if (typeof operation !== 'function') throw new WorktreeInputError('operation', 'must be a function')
    const paths = await this.ready()
    return this.runLocked(paths, purpose, operation)
  }

  private async git(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
    return runGit(this.config, cwd, args, options)
  }

  private async gitText(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<string> {
    const result = await this.git(cwd, args, options)
    return result.stdout.trim()
  }

  private async revParseCommit(cwd: string, revision: string): Promise<string> {
    const out = await this.gitText(cwd, ['rev-parse', '--verify', '--end-of-options', revision + '^{commit}'])
    return assertOid(out, revision)
  }

  private async branchExists(ref: string): Promise<boolean> {
    const result = await this.git(this.config.repositoryRoot, ['show-ref', '--verify', '--quiet', ref], { allowExit: [0, 1] })
    return result.exitCode === 0
  }

  private async readBranchOid(ref: string): Promise<string | null> {
    if (!(await this.branchExists(ref))) return null
    const oid = await this.gitText(this.config.repositoryRoot, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    return assertOid(oid, ref)
  }

  private async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.git(this.config.repositoryRoot, ['merge-base', '--is-ancestor', ancestor, descendant], { allowExit: [0, 1] })
    return result.exitCode === 0
  }

  private async listRegisteredWorktrees(): Promise<RegisteredWorktree[]> {
    const result = await this.git(this.config.repositoryRoot, ['worktree', 'list', '--porcelain', '-z'])
    return parseWorktreeList(result.stdout)
  }

  private authorEnv(overrides?: Partial<WorktreeAuthor>): Record<string, string> {
    const author = { ...this.config.author, ...(overrides ?? {}) }
    return {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
    }
  }

  /**
   * Read filter driver names from config and return environment overrides that
   * blank their clean/smudge/process commands (and mark them non-required)
   * without editing Git configuration. The effective configuration is read
   * with includes, and names are matched case-insensitively by section and
   * variable while preserving the subsection (driver name). Used before the
   * first worktree write and for every later content operation so untrusted
   * repository-configured filter programs are not run.
   */
  private async filterOverrides(cwd: string): Promise<Record<string, string>> {
    const configured = await this.git(cwd, ['config', '--includes', '--null', '--name-only', '--get-regexp', '^filter\\.'], { allowExit: [0, 1] })
    const drivers = new Set<string>()
    for (const rawKey of configured.stdout.split('\u0000')) {
      const first = rawKey.indexOf('.')
      const separator = rawKey.lastIndexOf('.')
      if (first <= 0 || separator <= first + 1 || rawKey.slice(0, first).toLowerCase() !== 'filter') continue
      if (!['clean', 'smudge', 'process', 'required'].includes(rawKey.slice(separator + 1).toLowerCase())) continue
      drivers.add(rawKey.slice(first + 1, separator))
    }
    const env: Record<string, string> = {}
    if (drivers.size === 0) return env
    env.GIT_CONFIG_COUNT = String(drivers.size * 4)
    let index = 0
    for (const driver of drivers) {
      for (const attribute of ['clean', 'smudge', 'process', 'required']) {
        env['GIT_CONFIG_KEY_' + index] = 'filter.' + driver + '.' + attribute
        env['GIT_CONFIG_VALUE_' + index] = attribute === 'required' ? 'false' : ''
        index += 1
      }
    }
    return env
  }

  // -------------------------------------------------------------------------
  // Audit log and metadata records
  // -------------------------------------------------------------------------

  private async audit(action: string, record?: Pick<WorktreeRecord, 'id' | 'memberId' | 'taskId'>, details: Record<string, unknown> = {}): Promise<void> {
    const paths = await this.ready()
    const event: WorktreeAuditEvent = Object.freeze({
      at: this.isoNow(),
      action,
      ...(record !== undefined ? { worktreeId: record.id, memberId: record.memberId, ...(record.taskId !== undefined ? { taskId: record.taskId } : {}) } : {}),
      details: Object.freeze({ ...details }),
    })
    this.auditChain = this.auditChain.then(async () => {
      try { await fs.appendFile(paths.auditFile, JSON.stringify(event) + '\n', 'utf8') } catch (error) { this.auditFailureList.push('append: ' + errorMessage(error)) }
      if (this.config.onAudit !== undefined) {
        try { await this.config.onAudit(event) } catch (error) { this.auditFailureList.push('observer: ' + errorMessage(error)) }
      }
    })
    return this.auditChain
  }

  /** Errors contained while writing or observing audit events (audit is best-effort). */
  getAuditFailures(): readonly string[] { return Object.freeze([...this.auditFailureList]) }

  /** Read durable audit events in append order after pending writes settle. */
  async getAuditLog(filter: AuditFilter = {}): Promise<WorktreeAuditEvent[]> {
    const paths = await this.ready()
    if (filter.limit !== undefined && (typeof filter.limit !== 'number' || !Number.isInteger(filter.limit) || filter.limit < 0)) throw new WorktreeInputError('limit', 'must be a non-negative integer')
    if (filter.worktreeId !== undefined) this.assertRecordIdShape(filter.worktreeId, 'worktreeId')
    await this.auditChain
    let raw = ''
    try { raw = await fs.readFile(paths.auditFile, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const events: WorktreeAuditEvent[] = []
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue
      const parsed = JSON.parse(line) as WorktreeAuditEvent
      if (filter.worktreeId !== undefined && parsed.worktreeId !== filter.worktreeId) continue
      if (filter.action !== undefined && parsed.action !== filter.action) continue
      events.push(parsed)
    }
    if (filter.limit !== undefined) return events.slice(-filter.limit)
    return events
  }

  private assertRecordIdShape(id: unknown, field = 'worktreeId'): string {
    if (typeof id !== 'string' || !/^wt-[a-z0-9]+-[0-9a-f]{12}$/.test(id)) throw new WorktreeInputError(field, 'is not an AgentTeams worktree id')
    return id
  }

  private recordFile(paths: InitializedPaths, id: string): string {
    this.assertRecordIdShape(id)
    return path.join(paths.recordsDir, id + '.json')
  }

  private async writeRecord(record: WorktreeRecord): Promise<void> {
    const paths = await this.ready()
    const target = this.recordFile(paths, record.id)
    const next: WorktreeRecord = { ...record, updatedAt: this.isoNow() }
    const temp = path.join(paths.recordsDir, '.' + record.id + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp')
    try {
      await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
      // Windows may report EPERM/EBUSY when a concurrent reader still has the
      // old target open. Keep the temp file and retry only the atomic rename;
      // never truncate or unlink the live record. Other errors fail at once.
      await replaceFileWithRetry(temp, target, this.config.recordReplace)
    } catch (error) {
      try { await fs.unlink(temp) } catch { /* best-effort temp cleanup */ }
      throw error
    }
  }

  private async readRecord(id: string): Promise<WorktreeRecord> {
    const paths = await this.ready()
    const file = this.recordFile(paths, id)
    let raw: string
    try { raw = await fs.readFile(file, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new WorktreeNotFoundError(id)
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch (error) { throw new WorktreeStateError('corrupt_record', 'Worktree metadata is not valid JSON: ' + id, id, { cause: error }) }
    if (!isRecordObject(parsed) || parsed.version !== WORKTREE_RECORD_VERSION || parsed.id !== id || typeof parsed.memberId !== 'string' || typeof parsed.path !== 'string' || typeof parsed.branch !== 'string' || typeof parsed.branchRef !== 'string' || typeof parsed.branchPrefix !== 'string' || typeof parsed.baseCommit !== 'string' || typeof parsed.repositoryRoot !== 'string' || typeof parsed.gitCommonDir !== 'string' || typeof parsed.createdAt !== 'string' || typeof parsed.updatedAt !== 'string' || !WORKTREE_STATES.includes(parsed.state as WorktreeState) || !Array.isArray(parsed.checkpoints) || !Array.isArray(parsed.integrations)) {
      throw new WorktreeStateError('corrupt_record', 'Worktree metadata has an invalid shape: ' + id, id)
    }
    return parsed as unknown as WorktreeRecord
  }

  private cloneRecord(record: WorktreeRecord): WorktreeRecord { return structuredClone(record) }

  private async readAllRecords(): Promise<WorktreeRecord[]> {
    const paths = await this.ready()
    const entries = await fs.readdir(paths.recordsDir, { withFileTypes: true })
    const records: WorktreeRecord[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue
      const id = entry.name.slice(0, -'.json'.length)
      if (!/^wt-[a-z0-9]+-[0-9a-f]{12}$/.test(id)) continue
      records.push(await this.readRecord(id))
    }
    records.sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return records
  }

  /** Read the durable metadata record (including failed/removed tombstones). */
  async getWorktree(id: string): Promise<WorktreeRecord> {
    await this.ready()
    this.assertRecordIdShape(id)
    return this.cloneRecord(await this.readRecord(id))
  }

  /** List records; removed tombstones are hidden unless includeRemoved is true. */
  async listWorktrees(options: ListWorktreesOptions = {}): Promise<WorktreeRecord[]> {
    await this.ready()
    if (!isRecordObject(options)) throw new WorktreeInputError('options', 'must be an object')
    if (options.includeRemoved !== undefined && typeof options.includeRemoved !== 'boolean') throw new WorktreeInputError('includeRemoved', 'must be a boolean')
    const records = await this.readAllRecords()
    return records.filter((record) => options.includeRemoved === true || record.state !== 'removed').map((record) => this.cloneRecord(record))
  }

  // -------------------------------------------------------------------------
  // Provisioning
  // -------------------------------------------------------------------------

  /** Capture one local commit object name; pass it as base to provision members at the same starting point. */
  async captureBaseCommit(revision = 'HEAD'): Promise<string> {
    const paths = await this.ready()
    const valid = validateRevision(revision)
    return this.revParseCommit(paths.repositoryRoot, valid)
  }

  private assertRecordOwnership(record: WorktreeRecord, paths: InitializedPaths): void {
    const fail = (why: string): never => { throw new WorktreeOwnershipError('metadata_mismatch', 'Worktree record ' + record.id + ' failed ownership validation: ' + why, record.id) }
    if (!samePath(record.repositoryRoot, paths.repositoryRoot)) fail('repositoryRoot does not match this engine')
    if (!samePath(record.gitCommonDir, paths.gitCommonDir)) fail('gitCommonDir does not match this engine')
    if (record.branchPrefix !== this.config.branchPrefix) fail('branchPrefix does not match this engine')
    if (!/^wt-[a-z0-9]+-[0-9a-f]{12}$/.test(record.id)) fail('id has an unexpected shape')
    if (!samePath(record.path, path.join(paths.poolRoot, record.id))) fail('path is outside the configured pool')
    const expectedBranch = record.branchPrefix + '/' + worktreeMemberSlug(record.memberId) + '-' + record.id.slice(-12)
    if (record.branch !== expectedBranch || record.branchRef !== 'refs/heads/' + expectedBranch) fail('branch is not the generated plugin-owned branch')
    assertOid(record.baseCommit, 'record baseCommit')
  }

  private async generateCandidate(paths: InitializedPaths, memberId: string, baseCommit: string): Promise<WorktreeRecord> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const ms = Math.max(0, Math.floor(this.nowMs()))
      const token = randomBytes(6).toString('hex')
      const id = 'wt-' + ms.toString(36) + '-' + token
      const branch = this.config.branchPrefix + '/' + worktreeMemberSlug(memberId) + '-' + token
      const destination = path.join(paths.poolRoot, id)
      if (await pathExists(this.recordFile(paths, id))) continue
      if (await pathExists(destination)) continue
      if (await this.branchExists('refs/heads/' + branch)) continue
      const at = new Date(ms).toISOString()
      return {
        version: WORKTREE_RECORD_VERSION, id, memberId, repositoryRoot: paths.repositoryRoot, gitCommonDir: paths.gitCommonDir,
        path: destination, branch, branchRef: 'refs/heads/' + branch, branchPrefix: this.config.branchPrefix, baseCommit,
        headCommit: null, state: 'provisioning', createdAt: at, updatedAt: at, checkpoints: [], integrations: [],
      }
    }
    throw new WorktreeStateError('id_collision', 'Could not allocate a unique worktree id')
  }

  /**
   * Create a fresh plugin-owned branch and linked worktree from a captured base.
   * The primary working tree and index are never modified. Failures attempt a
   * guarded rollback of only the artifacts created for this record.
   */
  async provisionWorktree(request: ProvisionWorktreeRequest): Promise<WorktreeRecord> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.provision', () => this.provisionWorktreeSerialized(paths, request))
  }

  private async provisionWorktreeSerialized(paths: InitializedPaths, request: ProvisionWorktreeRequest): Promise<WorktreeRecord> {
    if (!isRecordObject(request)) throw new WorktreeInputError('request', 'must be an object')
    const memberId = validateMemberId(request.memberId)
    const taskId = validateOptionalText(request.taskId, 'taskId', 512)
    const name = validateOptionalText(request.name, 'name', 256)
    if (request.base !== undefined) validateRevision(request.base)
    const baseCommit = await this.captureBaseCommit(request.base ?? 'HEAD')
    const created = await this.generateCandidate(paths, memberId, baseCommit)
    const record: WorktreeRecord = {
      ...created,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(name !== undefined ? { name } : {}),
    }
    await this.writeRecord(record)
    const initial = await this.readRecord(record.id)
    await this.audit('provision.start', initial, { branch: initial.branch, path: initial.path, baseCommit })

    try {
      // Disable configured content filters before Git creates the checkout.
      // We do not rely on --no-checkout (or a particular Git version) to
      // suppress filter execution in `worktree add` itself. The created
      // checkout is brand new and plugin-owned; the primary checkout is read
      // only in its role as repository context for this command.
      const addEnv = await this.filterOverrides(paths.repositoryRoot)
      await this.git(paths.repositoryRoot, ['worktree', 'add', '--no-checkout', '--no-track', '-b', record.branch, '--', record.path, baseCommit], { env: addEnv })
      // Re-read the effective configuration at the new checkout before reset:
      // path-conditioned includes can differ once the worktree exists.
      const env = await this.filterOverrides(record.path)
      await this.git(record.path, ['reset', '--hard', '--no-recurse-submodules', baseCommit], { env })
      const head = await this.revParseCommit(record.path, 'HEAD')
      if (head !== baseCommit) throw new WorktreeStateError('unexpected_git_output', 'New worktree HEAD ' + head + ' does not equal captured base ' + baseCommit, record.id)
      const top = canonicalExistingSync((await this.gitText(record.path, ['rev-parse', '--show-toplevel'])))
      if (!samePath(top, record.path)) throw new WorktreeOwnershipError('metadata_mismatch', 'New worktree resolved to an unexpected top-level directory', record.id)
      const branchName = (await this.gitText(record.path, ['symbolic-ref', '--short', 'HEAD']))
      if (branchName !== record.branch) throw new WorktreeStateError('unexpected_git_output', 'New worktree is not on its generated branch', record.id)
      const latest = await this.readRecord(record.id)
      const ready: WorktreeRecord = { ...latest, state: 'ready', headCommit: head }
      delete (ready as { lastError?: string }).lastError
      await this.writeRecord(ready)
      const stored = await this.readRecord(record.id)
      await this.audit('provision.ready', stored, { branch: stored.branch, path: stored.path, baseCommit, headCommit: head })
      return this.cloneRecord(stored)
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      const current = await this.readRecord(record.id).catch(() => record)
      const failed: WorktreeRecord = { ...current, state: 'failed', headCommit: null, lastError: truncate(failure.message, 4000) }
      await this.writeRecord(failed).catch(() => undefined)
      let rollbackError: string | undefined
      try {
        await this.cleanupInternal(await this.readRecord(record.id), true, {
          finalState: 'failed', failureState: 'failed', requireAtBase: true, reason: 'provision-rollback', rollback: true,
        })
      } catch (rbError) {
        rollbackError = errorMessage(rbError)
      }
      const after = await this.readRecord(record.id).catch(() => failed)
      const rolledBack = after.rolledBackAt !== undefined
      const message = 'Provisioning worktree ' + record.id + ' failed: ' + failure.message + (rolledBack ? ' (plugin-created artifacts rolled back)' : rollbackError !== undefined ? ' (rollback incomplete: ' + rollbackError + ')' : ' (rollback did not remove all artifacts; inspect and clean up explicitly)')
      await this.audit('provision.failed', after, { error: truncate(failure.message, 1000), rolledBack, ...(rollbackError !== undefined ? { rollbackError: truncate(rollbackError, 1000) } : {}) })
      throw new WorktreeProvisionError(record.id, message, rolledBack, failure)
    }
  }

  // -------------------------------------------------------------------------
  // Status, changed files, diff, checkpoint
  // -------------------------------------------------------------------------

  private async requireReadyRecord(id: string): Promise<{ record: WorktreeRecord; paths: InitializedPaths }> {
    const paths = await this.ready()
    this.assertRecordIdShape(id)
    const record = await this.readRecord(id)
    if (record.state !== 'ready') throw new WorktreeStateError('worktree_not_ready', 'Worktree ' + id + ' is in state ' + record.state + ', not ready', id)
    return { record, paths }
  }

  private async readStatus(record: WorktreeRecord): Promise<WorktreeStatus> {
    const paths = await this.ready()
    const head = await this.revParseCommit(record.path, 'HEAD')
    const env = await this.filterOverrides(record.path)
    const result = await this.git(record.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], { env })
    const changes = parsePorcelainStatus(result.stdout)
    const staged = changes.filter((c) => c.staged).map((c) => c.path)
    const unstaged = changes.filter((c) => c.unstaged).map((c) => c.path)
    const untracked = changes.filter((c) => c.untracked).map((c) => c.path)
    const conflicted = changes.filter((c) => c.conflicted).map((c) => c.path)
    const changedFiles = [...new Set(changes.map((c) => c.path))].sort()
    const countText = await this.gitText(record.path, ['rev-list', '--count', record.baseCommit + '..HEAD'], { env })
    const aheadOfBase = Number.parseInt(countText, 10)
    return {
      worktreeId: record.id, memberId: record.memberId, branch: record.branch, branchRef: record.branchRef, path: record.path,
      repositoryRoot: paths.repositoryRoot, state: record.state, baseCommit: record.baseCommit, headCommit: head,
      aheadOfBase: Number.isFinite(aheadOfBase) ? aheadOfBase : 0,
      clean: changes.length === 0,
      staged, unstaged, untracked, conflicted, changedFiles, changes,
    }
  }

  /** Inspect tracked/untracked/conflicted state of a ready plugin-owned worktree. */
  async getStatus(id: string): Promise<WorktreeStatus> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.status', () => this.getStatusSerialized(id))
  }

  private async getStatusSerialized(id: string): Promise<WorktreeStatus> {
    const { record } = await this.requireReadyRecord(id)
    const paths = await this.ready()
    this.assertRecordOwnership(record, paths)
    if (!(await pathExists(record.path))) throw new WorktreeStateError('worktree_missing', 'Worktree directory is missing: ' + record.path, id)
    const entries = await this.listRegisteredWorktrees()
    const entry = entries.find((e) => samePath(e.path, record.path))
    if (entry === undefined) throw new WorktreeOwnershipError('worktree_not_registered', 'Worktree path is not registered with Git: ' + record.path, id)
    if (entry.branch !== record.branchRef) throw new WorktreeOwnershipError('worktree_branch_mismatch', 'Worktree is not on its generated branch ' + record.branch, id)
    return this.readStatus(record)
  }

  /** Flat lists of changed paths in a ready worktree. */
  async listChangedFiles(id: string): Promise<ChangedFiles> {
    const status = await this.getStatus(id)
    return { staged: status.staged, unstaged: status.unstaged, untracked: status.untracked, conflicted: status.conflicted, all: status.changedFiles }
  }

  /**
   * Unified diff for tracked content. Untracked files are reported by
   * getStatus/listChangedFiles and are intentionally not read or executed.
   */
  async getDiff(id: string, options: DiffOptions = {}): Promise<string> {
    const { record } = await this.requireReadyRecord(id)
    await this.getStatus(id)
    if (!isRecordObject(options)) throw new WorktreeInputError('options', 'must be an object')
    if (options.staged !== undefined && typeof options.staged !== 'boolean') throw new WorktreeInputError('staged', 'must be a boolean')
    if (options.base !== undefined && typeof options.base !== 'boolean') throw new WorktreeInputError('base', 'must be a boolean')
    if (options.contextLines !== undefined && (typeof options.contextLines !== 'number' || !Number.isInteger(options.contextLines) || options.contextLines < 0 || options.contextLines > 1000)) throw new WorktreeInputError('contextLines', 'must be an integer from 0 to 1000')
    const literalPath = options.path === undefined ? undefined : normalizeDiffPath(options.path)
    const env = await this.filterOverrides(record.path)
    const args: string[] = ['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-color', '--no-textconv']
    if (options.staged === true) args.push('--cached')
    if (options.contextLines !== undefined) args.push('-U' + options.contextLines)
    if (options.base === true) args.push(record.baseCommit)
    else if (options.staged === true) args.push('HEAD')
    if (literalPath !== undefined) args.push('--', literalPath)
    const result = await this.git(record.path, args, { env })
    return result.stdout
  }

  /**
   * Stage every non-ignored change in the owned worktree and optionally create
   * a commit. A clean worktree is a no-op. Unresolved unmerged entries refuse
   * to commit rather than being auto-resolved by git add -A.
   */
  async checkpoint(id: string, options: CheckpointOptions = {}): Promise<CheckpointResult> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.checkpoint', () => this.checkpointSerialized(id, options))
  }

  private async checkpointSerialized(id: string, options: CheckpointOptions): Promise<CheckpointResult> {
    const { record } = await this.requireReadyRecord(id)
    if (!isRecordObject(options)) throw new WorktreeInputError('options', 'must be an object')
    const status = await this.getStatusSerialized(id)
    const message = options.message === undefined ? 'AgentTeams checkpoint for ' + record.memberId + ' (' + record.id + ')' : validateCommitMessage(options.message, 'message')
    const authorOverride: { name?: string; email?: string } = {}
    if (options.author !== undefined) {
      if (!isRecordObject(options.author)) throw new WorktreeInputError('author', 'must be an object')
      for (const key of Object.keys(options.author)) if (key !== 'name' && key !== 'email') throw new WorktreeInputError('author.' + key, 'is not supported')
      const merged = validateAuthor({ name: options.author.name ?? this.config.author.name, email: options.author.email ?? this.config.author.email }, 'author')
      authorOverride.name = merged.name
      authorOverride.email = merged.email
    }
    if (!status.clean && status.conflicted.length > 0) throw new WorktreeStateError('unresolved_conflicts', 'Refusing to checkpoint worktree ' + id + ' while conflicts are unresolved: ' + status.conflicted.join(', '), id)
    if (status.clean) {
      await this.audit('checkpoint.noop', record, { headCommit: status.headCommit })
      return { worktreeId: id, committed: false, commit: status.headCommit, headCommit: status.headCommit }
    }
    const env = { ...(await this.filterOverrides(record.path)), ...this.authorEnv(authorOverride) }
    await this.git(record.path, ['add', '-A', '--', '.'], { env })
    const stagedCheck = await this.git(record.path, ['diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv'], { allowExit: [0, 1], env })
    if (stagedCheck.exitCode === 0) {
      await this.audit('checkpoint.noop', record, { headCommit: status.headCommit })
      return { worktreeId: id, committed: false, commit: status.headCommit, headCommit: status.headCommit }
    }
    await this.git(record.path, ['commit', '--no-verify', '--no-gpg-sign', '-m', message], { env })
    const commit = await this.revParseCommit(record.path, 'HEAD')
    const latest = await this.readRecord(id)
    const stored: WorktreeRecord = {
      ...latest,
      headCommit: commit,
      checkpoints: [...latest.checkpoints, { commit, at: this.isoNow(), message }],
    }
    await this.writeRecord(stored)
    await this.audit('checkpoint.committed', stored, { commit, message })
    return { worktreeId: id, committed: true, commit, headCommit: commit, message }
  }

  // -------------------------------------------------------------------------
  // Guarded ref-only integration
  // -------------------------------------------------------------------------

  private async normalizeTarget(target: unknown, sourceRef: string, worktreeId: string): Promise<{ name: string; ref: string }> {
    if (typeof target !== 'string' || target.length === 0 || target.length > 1024 || hasControl(target)) throw new WorktreeIntegrationError('invalid_target', 'Integration target must be an explicit local branch name', { worktreeId })
    let name = target
    if (name.startsWith('refs/heads/')) name = name.slice('refs/heads/'.length)
    else if (name.startsWith('refs/')) throw new WorktreeIntegrationError('invalid_target', 'Integration target must be a local branch, not ' + target, { worktreeId, target })
    if (name.length === 0 || name.startsWith('-') || name.endsWith('/') || name.includes('//')) throw new WorktreeIntegrationError('invalid_target', 'Integration target is not a valid local branch name', { worktreeId, target })
    const check = await this.git(this.config.repositoryRoot, ['check-ref-format', 'refs/heads/' + name], { allowExit: [0, 1] })
    if (check.exitCode !== 0) throw new WorktreeIntegrationError('invalid_target', 'Integration target is not accepted by git check-ref-format: ' + target, { worktreeId, target })
    const ref = 'refs/heads/' + name
    if (ref === sourceRef) throw new WorktreeIntegrationError('invalid_target', 'Integration target cannot be the worktree source branch itself', { worktreeId, target })
    if (!(await this.branchExists(ref))) throw new WorktreeIntegrationError('target_not_found', 'Integration target local branch does not exist: ' + name, { worktreeId, target: name })
    return { name, ref }
  }

  private async mergeTree(targetCommit: string, sourceCommit: string, worktreeId: string): Promise<{ status: 'merge' | 'conflict'; treeOid: string; conflicts: string[] }> {
    let result: GitResult
    try {
      result = await this.git(this.config.repositoryRoot, ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', targetCommit, sourceCommit], { allowExit: [0, 1] })
    } catch (error) {
      if (error instanceof WorktreeGitError && /unknown option|usage:|write-tree|--no-messages/i.test(error.stderr + ' ' + error.message)) {
        throw new WorktreeIntegrationError('unsupported_git', 'Guarded integration requires git merge-tree --write-tree (Git 2.38 or newer)', { worktreeId, cause: error })
      }
      throw error
    }
    return parseMergeTreeResult(result)
  }

  /**
   * Read-only integration analysis of refs and worktree/index state. For a
   * clean non-fast-forward candidate git merge-tree may write an unreachable
   * tree to the object database, but no branch, index or working tree changes.
   * A target branch that is checked out is never mutated by this engine.
   */
  async prepareIntegration(id: string, request: { target: string }): Promise<IntegrationPlan> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.integration.prepare', () => this.prepareIntegrationSerialized(id, request))
  }

  private async prepareIntegrationSerialized(id: string, request: { target: string }): Promise<IntegrationPlan> {
    const { record } = await this.requireReadyRecord(id)
    const paths = await this.ready()
    this.assertRecordOwnership(record, paths)
    if (!isRecordObject(request)) throw new WorktreeInputError('request', 'must be an object')
    const sourceBranch = record.branch
    const status = await this.getStatusSerialized(id)
    const targetInfo = await this.normalizeTarget(request.target, record.branchRef, id)
    const sourceCommit = await this.revParseCommit(paths.repositoryRoot, record.branchRef)
    if (sourceCommit !== status.headCommit) throw new WorktreeStateError('source_moved', 'Source branch tip ' + sourceCommit + ' differs from checked-out HEAD ' + status.headCommit, id)
    const targetCommit = await this.revParseCommit(paths.repositoryRoot, targetInfo.ref)
    const entries = await this.listRegisteredWorktrees()
    const targetEntry = entries.find((entry) => entry.branch === targetInfo.ref)
    const targetCheckedOut = targetEntry !== undefined
    const base: Omit<IntegrationPlan, 'status' | 'conflicts' | 'mergeTree' | 'fastForwardCommit' | 'applicable' | 'reason'> = {
      worktreeId: id, memberId: record.memberId, sourceBranch, sourceRef: record.branchRef, sourceCommit,
      targetBranch: targetInfo.name, targetRef: targetInfo.ref, targetCommit,
      targetCheckedOut, targetWorktreePath: targetEntry?.path ?? null,
    }
    let statusKind: IntegrationPlanStatus
    let conflicts: string[] = []
    let mergeTree: string | null = null
    let fastForwardCommit: string | null = null
    if (await this.isAncestor(sourceCommit, targetCommit)) {
      statusKind = 'up_to_date'
      fastForwardCommit = sourceCommit
    } else if (await this.isAncestor(targetCommit, sourceCommit)) {
      statusKind = 'fast_forward'
      fastForwardCommit = sourceCommit
    } else {
      const merged = await this.mergeTree(targetCommit, sourceCommit, id)
      if (merged.status === 'merge') {
        statusKind = 'merge'
        mergeTree = merged.treeOid
      } else {
        statusKind = 'conflict'
        conflicts = merged.conflicts
        mergeTree = merged.treeOid
      }
    }
    const reason: IntegrationBlockReason | undefined = statusKind === 'conflict' ? 'conflict' : (statusKind !== 'up_to_date' && targetCheckedOut ? 'target_checked_out' : undefined)
    const plan: IntegrationPlan = {
      ...base, status: statusKind, conflicts, mergeTree, fastForwardCommit,
      applicable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    }
    await this.audit('integration.prepare', record, { status: plan.status, targetRef: plan.targetRef, targetCommit, sourceCommit, targetCheckedOut, conflicts })
    return plan
  }

  /**
   * Apply a clean integration by atomically updating the explicit target
   * branch ref with compare-and-swap. The source worktree must be clean. A
   * checked-out target branch is refused; conflicts return applied:false and
   * leave every ref untouched.
   */
  async integrate(id: string, request: IntegrationRequest): Promise<IntegrationResult> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.integration.integrate', () => this.integrateSerialized(id, request))
  }

  private async integrateSerialized(id: string, request: IntegrationRequest): Promise<IntegrationResult> {
    const { record, paths } = await this.requireReadyRecord(id)
    if (!isRecordObject(request)) throw new WorktreeInputError('request', 'must be an object')
    if (request.expectedTargetCommit !== undefined && (typeof request.expectedTargetCommit !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(request.expectedTargetCommit))) throw new WorktreeInputError('expectedTargetCommit', 'must be a full lowercase commit object id')
    let requestedMessage: string | undefined
    if (request.message !== undefined) requestedMessage = validateCommitMessage(request.message, 'message')
    const initialStatus = await this.getStatusSerialized(id)
    if (!initialStatus.clean) throw new WorktreeDirtyError(id, initialStatus, 'integrate')
    const plan = await this.prepareIntegrationSerialized(id, { target: request.target })
    if (request.expectedTargetCommit !== undefined && request.expectedTargetCommit !== plan.targetCommit) {
      throw new WorktreeIntegrationError('target_changed', 'Target ' + plan.targetBranch + ' moved: expected ' + request.expectedTargetCommit + ', observed ' + plan.targetCommit, { worktreeId: id, target: plan.targetBranch })
    }
    if (plan.status === 'conflict') {
      await this.audit('integration.conflict', record, { targetRef: plan.targetRef, targetCommit: plan.targetCommit, sourceCommit: plan.sourceCommit, conflicts: plan.conflicts })
      return { ...plan, applied: false, previousTargetCommit: plan.targetCommit }
    }
    if (plan.status === 'up_to_date') {
      await this.audit('integration.up_to_date', record, { targetRef: plan.targetRef, targetCommit: plan.targetCommit, sourceCommit: plan.sourceCommit })
      return { ...plan, applied: false, previousTargetCommit: plan.targetCommit }
    }
    if (!plan.applicable) {
      if (plan.reason === 'target_checked_out') throw new WorktreeIntegrationError('target_checked_out', 'Refusing to integrate into ' + plan.targetBranch + ': it is checked out at ' + String(plan.targetWorktreePath) + '; this engine only updates refs that are not checked out', { worktreeId: id, target: plan.targetBranch })
      throw new WorktreeIntegrationError('integration_blocked', 'Integration is blocked: ' + String(plan.reason), { worktreeId: id, target: plan.targetBranch })
    }
    let newCommit: string
    let strategy: 'fast_forward' | 'merge'
    if (plan.status === 'fast_forward') {
      newCommit = plan.sourceCommit
      strategy = 'fast_forward'
    } else {
      if (plan.mergeTree === null) throw new WorktreeStateError('unexpected_git_output', 'Merge plan has no tree object', id)
      const message = requestedMessage ?? 'AgentTeams: integrate ' + record.memberId + ' (' + record.id + ') into ' + plan.targetBranch
      newCommit = await this.gitText(paths.repositoryRoot, ['commit-tree', plan.mergeTree, '-p', plan.targetCommit, '-p', plan.sourceCommit, '-m', message], { env: this.authorEnv() })
      newCommit = assertOid(newCommit, 'integration merge commit')
      strategy = 'merge'
    }
    // Guard against concurrent source branch movement before the CAS ref update.
    const observedSource = await this.revParseCommit(paths.repositoryRoot, record.branchRef)
    if (observedSource !== plan.sourceCommit) throw new WorktreeIntegrationError('source_moved', 'Source branch ' + record.branch + ' moved during integration; re-run prepareIntegration', { worktreeId: id })
    const observedTarget = await this.revParseCommit(paths.repositoryRoot, plan.targetRef)
    if (observedTarget !== plan.targetCommit) throw new WorktreeIntegrationError('target_changed', 'Target ' + plan.targetBranch + ' moved before ref update; re-run prepareIntegration', { worktreeId: id, target: plan.targetBranch })
    const refMessage = 'agent-teams: integrate ' + record.id + ' (' + record.memberId + ') into ' + plan.targetBranch
    try {
      await this.git(paths.repositoryRoot, ['update-ref', '-m', refMessage, plan.targetRef, newCommit, plan.targetCommit])
    } catch (error) {
      throw new WorktreeIntegrationError('target_update_failed', 'Could not update ' + plan.targetBranch + ' with compare-and-swap: ' + errorMessage(error), { worktreeId: id, target: plan.targetBranch, cause: error })
    }
    let verifiedCommit: string
    try {
      verifiedCommit = await this.revParseCommit(paths.repositoryRoot, plan.targetRef)
    } catch (error) {
      throw new WorktreeIntegrationError('target_update_failed', 'Target ref update could not be verified: ' + errorMessage(error), { worktreeId: id, target: plan.targetBranch, cause: error })
    }
    if (verifiedCommit !== newCommit) throw new WorktreeIntegrationError('target_update_failed', 'Target ref did not resolve to the prepared integration commit', { worktreeId: id, target: plan.targetBranch })
    const latest = await this.readRecord(id)
    const integration: WorktreeIntegrationRecord = {
      at: this.isoNow(), targetBranch: plan.targetBranch, targetRef: plan.targetRef,
      previousTargetCommit: plan.targetCommit, sourceCommit: plan.sourceCommit, newTargetCommit: newCommit, strategy,
    }
    const stored: WorktreeRecord = {
      ...latest,
      headCommit: plan.sourceCommit,
      integrations: [...latest.integrations, integration],
    }
    await this.writeRecord(stored)
    await this.audit('integration.applied', stored, { targetRef: plan.targetRef, targetBranch: plan.targetBranch, previousTargetCommit: plan.targetCommit, newTargetCommit: newCommit, sourceCommit: plan.sourceCommit, strategy })
    return { ...plan, applied: true, previousTargetCommit: plan.targetCommit, newTargetCommit: newCommit, strategy }
  }

  // -------------------------------------------------------------------------
  // Cleanup and recovery
  // -------------------------------------------------------------------------

  private async planCleanup(record: WorktreeRecord, paths: InitializedPaths, force: boolean, requireAtBase: boolean): Promise<CleanupPlan> {
    this.assertRecordOwnership(record, paths)
    const entries = await this.listRegisteredWorktrees()
    const entry = entries.find((candidate) => samePath(candidate.path, record.path))
    const branchEntry = entries.find((candidate) => candidate.branch === record.branchRef && (entry === undefined || !samePath(candidate.path, record.path)))
    if (entry !== undefined) {
      if (entry.bare === true) throw new WorktreeOwnershipError('metadata_mismatch', 'Recorded path is a bare repository, not a linked worktree', record.id)
      if (entry.branch !== record.branchRef) throw new WorktreeOwnershipError('worktree_branch_mismatch', 'Refusing cleanup: registered worktree at the recorded path is not on its generated branch ' + record.branch, record.id)
      if (entry.locked) throw new WorktreeOwnershipError('worktree_locked', 'Refusing cleanup: plugin-owned worktree ' + record.id + ' is locked (possibly in use); unlock it explicitly after confirming no process needs it', record.id)
    }
    if (entry === undefined && branchEntry !== undefined) throw new WorktreeOwnershipError('branch_checked_out_elsewhere', 'Refusing cleanup: branch ' + record.branch + ' is checked out at another worktree ' + branchEntry.path, record.id)
    const exists = await pathExists(record.path)
    if (entry === undefined && exists) throw new WorktreeOwnershipError('unregistered_path_exists', 'Refusing cleanup: path ' + record.path + ' exists but is not registered to this plugin worktree; no files were deleted', record.id)
    const branchOid = await this.readBranchOid(record.branchRef)
    let status: WorktreeStatus | undefined
    if (entry !== undefined && exists) {
      status = await this.readStatus(record)
      if (!status.clean && !force) throw new WorktreeDirtyError(record.id, status, 'remove')
    }
    const mergedVia: string[] = []
    if (branchOid !== null) {
      const atBase = await this.isAncestor(branchOid, record.baseCommit)
      if (requireAtBase && !atBase) throw new WorktreeUnmergedError(record, branchOid)
      if (!force && !requireAtBase) {
        let merged = atBase
        if (!merged) {
          for (const integration of record.integrations) {
            let targetOid: string | null = null
            try { targetOid = await this.revParseCommit(paths.repositoryRoot, integration.targetRef) } catch { targetOid = null }
            if (targetOid !== null && await this.isAncestor(branchOid, targetOid)) {
              merged = true
              mergedVia.push(integration.targetRef)
            }
          }
        }
        if (!merged) throw new WorktreeUnmergedError(record, branchOid)
      }
    }
    return { entry, pathExists: exists, branchOid, mergedVia, status }
  }

  private async executeCleanup(record: WorktreeRecord, paths: InitializedPaths, plan: CleanupPlan, force: boolean): Promise<CleanupExecution> {
    let pathRemoved = false
    let branchRemoved = false
    if (plan.entry !== undefined) {
      const args: string[] = ['worktree', 'remove']
      if (force || !plan.pathExists) args.push('--force')
      args.push(record.path)
      await this.git(paths.repositoryRoot, args)
      if (await pathExists(record.path)) throw new WorktreeStateError('cleanup_incomplete', 'Git reported worktree removal but the path still exists: ' + record.path, record.id)
      pathRemoved = plan.pathExists
    }
    if (plan.branchOid !== null) {
      // Compare-and-delete: if the branch moved after preflight, leave it untouched.
      await this.git(paths.repositoryRoot, ['update-ref', '-d', record.branchRef, plan.branchOid])
      branchRemoved = true
    }
    return { pathRemoved, branchRemoved }
  }

  private async cleanupInternal(record: WorktreeRecord, force: boolean, options: CleanupInternalOptions): Promise<CleanupResult> {
    const paths = await this.ready()
    const priorError = record.lastError
    let plan: CleanupPlan
    try {
      plan = await this.planCleanup(record, paths, force, options.requireAtBase)
    } catch (error) {
      await this.audit('cleanup.refused', record, { reason: options.reason, forced: force, code: error instanceof WorktreeError ? error.code : 'error', message: truncate(errorMessage(error), 1000) })
      throw error
    }
    const pending: WorktreeRecord = {
      ...record, state: 'cleanup_pending', cleanupRequested: { force, at: this.isoNow() },
      ...(options.finalState === 'removed' ? {} : { lastError: priorError ?? record.lastError }),
    }
    if (options.finalState === 'removed') delete (pending as { lastError?: string }).lastError
    delete (pending as { removedAt?: string }).removedAt
    await this.writeRecord(pending)
    await this.audit('cleanup.start', pending, { forced: force, reason: options.reason, finalState: options.finalState, branchOid: plan.branchOid, mergedVia: plan.mergedVia })
    try {
      const result = await this.executeCleanup(pending, paths, plan, force)
      const finishedAt = this.isoNow()
      const finished: WorktreeRecord = {
        ...pending,
        state: options.finalState,
        headCommit: plan.branchOid ?? pending.headCommit,
        ...(options.finalState === 'removed' ? { removedAt: finishedAt } : { rolledBackAt: finishedAt, ...(priorError !== undefined ? { lastError: priorError } : {}) }),
      }
      delete (finished as { cleanupRequested?: WorktreeCleanupRequest }).cleanupRequested
      if (options.finalState === 'removed') delete (finished as { lastError?: string }).lastError
      await this.writeRecord(finished)
      await this.audit('cleanup.complete', finished, { forced: force, reason: options.reason, finalState: options.finalState, pathRemoved: result.pathRemoved, branchRemoved: result.branchRemoved })
      return { worktreeId: record.id, removed: true, alreadyRemoved: false, forced: force, pathRemoved: result.pathRemoved, branchRemoved: result.branchRemoved }
    } catch (error) {
      const latest = await this.readRecord(record.id).catch(() => pending)
      const failedRecord: WorktreeRecord = {
        ...latest, state: options.failureState,
        lastError: truncate((priorError !== undefined ? priorError + '; ' : '') + 'cleanup failed: ' + errorMessage(error), 4000),
      }
      await this.writeRecord(failedRecord).catch(() => undefined)
      await this.audit('cleanup.failed', failedRecord, { forced: force, reason: options.reason, error: truncate(errorMessage(error), 1500) })
      throw new WorktreeCleanupError(record.id, 'Cleanup of worktree ' + record.id + ' did not complete; the record was retained for recovery: ' + errorMessage(error), error)
    }
  }

  /**
   * Remove a plugin-owned worktree and its generated branch. Without force,
   * both the worktree must be clean and its branch commits must already be in
   * the captured base or a recorded integration target that still contains
   * them. Cleanup refuses any path/branch that is not proven plugin-owned.
   */
  async cleanup(id: string, options: CleanupOptions = {}): Promise<CleanupResult> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.cleanup', () => this.cleanupSerialized(paths, id, options))
  }

  private async cleanupSerialized(paths: InitializedPaths, id: string, options: CleanupOptions): Promise<CleanupResult> {
    this.assertRecordIdShape(id)
    if (!isRecordObject(options)) throw new WorktreeInputError('options', 'must be an object')
    if (options.force !== undefined && typeof options.force !== 'boolean') throw new WorktreeInputError('force', 'must be a boolean')
    const force = options.force === true
    const record = await this.readRecord(id)
    if (record.state === 'removed') return { worktreeId: id, removed: true, alreadyRemoved: true, forced: force, pathRemoved: false, branchRemoved: false }
    try {
      this.assertRecordOwnership(record, paths)
    } catch (error) {
      // A forged or stale record is refused before any Git inspection; still leave an audit trail of the attempt.
      await this.audit('cleanup.refused', record, { reason: 'cleanup', forced: force, code: error instanceof WorktreeError ? error.code : 'error', message: truncate(errorMessage(error), 1000) })
      throw error
    }
    return this.cleanupInternal(record, force, { finalState: 'removed', failureState: 'cleanup_pending', requireAtBase: false, reason: 'cleanup' })
  }

  /**
   * Reconcile durable records after a crash:
   *  - provisioning records with a clean, complete owned checkout are adopted as ready;
   *  - incomplete provisioning artifacts are rolled back only while the branch
   *    has no commits beyond its base, otherwise they are marked failed;
   *  - cleanup_pending records retry their recorded cleanup authorization;
   *  - ready records have their observed branch tip refreshed and health reported.
   * No uncommitted content of a ready worktree is ever overwritten or removed.
   */
  async recover(): Promise<RecoveryReport> {
    const paths = await this.ready()
    return this.runLocked(paths, 'worktree.recover', () => this.recoverSerialized(paths))
  }

  private async recoverSerialized(paths: InitializedPaths): Promise<RecoveryReport> {
    const records = await this.readAllRecords()
    const entries: RecoveryEntry[] = []
    for (const initial of records) {
      if (initial.state === 'removed') continue
      let record = await this.readRecord(initial.id)
      const stateBefore = record.state
      const issues: string[] = []
      let action = 'none'
      try {
        this.assertRecordOwnership(record, paths)
        if (record.state === 'cleanup_pending') {
          const force = record.cleanupRequested?.force === true
          try {
            await this.cleanupInternal(record, force, { finalState: 'removed', failureState: 'cleanup_pending', requireAtBase: false, reason: 'recovery' })
            action = 'cleanup_completed'
          } catch (error) {
            issues.push(errorMessage(error))
            action = 'cleanup_failed'
          }
          record = await this.readRecord(record.id)
        } else if (record.state === 'provisioning') {
          const registered = (await this.listRegisteredWorktrees()).find((entry) => samePath(entry.path, record.path))
          const exists = await pathExists(record.path)
          const branchOid = await this.readBranchOid(record.branchRef)
          if (registered !== undefined && registered.branch === record.branchRef && exists) {
            const status = await this.readStatus(record)
            if (status.headCommit === record.baseCommit && status.clean) {
              const adopted: WorktreeRecord = { ...record, state: 'ready', headCommit: status.headCommit }
              delete (adopted as { lastError?: string }).lastError
              await this.writeRecord(adopted)
              const stored = await this.readRecord(record.id)
              await this.audit('recover.adopted', stored, { headCommit: status.headCommit, baseCommit: record.baseCommit })
              action = 'adopted_ready'
              record = stored
            } else if (!status.clean) {
              // A complete checkout may already have been used by a member before the crash. Uncommitted
              // content is never auto-discarded just because the durable state still says provisioning.
              issues.push('partial_checkout', 'artifacts_retained')
              const retained: WorktreeRecord = {
                ...record, state: 'failed', headCommit: status.headCommit,
                lastError: 'Interrupted provisioning left uncommitted changes; artifacts retained. Inspect the worktree, then remove it explicitly (cleanup) or clean it before cleanup.',
              }
              await this.writeRecord(retained)
              action = 'needs_attention'
              record = await this.readRecord(record.id)
            } else {
              issues.push('partial_checkout')
              action = await this.rollbackInterrupted(record, branchOid, issues)
              record = await this.readRecord(record.id)
            }
          } else if (registered === undefined && !exists && branchOid === null) {
            const failed: WorktreeRecord = { ...record, state: 'failed', headCommit: null, lastError: 'Interrupted before provisioning created artifacts' }
            await this.writeRecord(failed)
            action = 'marked_failed'
            record = await this.readRecord(record.id)
          } else {
            if (registered === undefined && exists) issues.push('unregistered_path_exists')
            if (registered !== undefined && registered.branch !== record.branchRef) issues.push('worktree_branch_mismatch')
            action = await this.rollbackInterrupted(record, branchOid, issues)
            record = await this.readRecord(record.id)
          }
        } else if (record.state === 'ready') {
          const registered = (await this.listRegisteredWorktrees()).find((entry) => samePath(entry.path, record.path))
          const exists = await pathExists(record.path)
          if (!exists || registered === undefined) issues.push('worktree_missing_or_unregistered')
          else if (registered.branch !== record.branchRef) issues.push('worktree_branch_mismatch')
          const branchOid = await this.readBranchOid(record.branchRef)
          if (branchOid === null) issues.push('branch_missing')
          else if (branchOid !== record.headCommit) {
            await this.writeRecord({ ...record, headCommit: branchOid })
            issues.push('head_refreshed')
          }
          action = issues.length === 0 ? 'healthy' : 'needs_attention'
          record = await this.readRecord(record.id)
        } else if (record.state === 'failed') {
          action = 'already_failed'
          if (record.rolledBackAt !== undefined) issues.push('rolled_back')
        } else {
          action = 'unchanged'
        }
      } catch (error) {
        issues.push(errorMessage(error))
        action = 'needs_attention'
      }
      entries.push({ worktreeId: initial.id, memberId: initial.memberId, stateBefore, stateAfter: record.state, action, issues })
    }
    const report: RecoveryReport = { checkedAt: this.isoNow(), entries }
    await this.audit('recover.summary', undefined, {
      checked: entries.length,
      actions: entries.reduce<Record<string, number>>((acc, entry) => { acc[entry.action] = (acc[entry.action] ?? 0) + 1; return acc }, {}),
    })
    return report
  }

  private async rollbackInterrupted(record: WorktreeRecord, branchOid: string | null, issues: string[]): Promise<string> {
    // Never auto-discard commits beyond the base; they might be a crashed
    // caller's real work. Only an interrupted provisioning branch still at
    // (or behind) its captured base is rolled back.
    if (branchOid !== null) {
      const atBase = await this.isAncestor(branchOid, record.baseCommit)
      if (!atBase) {
        const failed: WorktreeRecord = { ...record, state: 'failed', headCommit: branchOid, lastError: 'Interrupted provisioning left commits beyond the captured base; artifacts retained for inspection and explicit cleanup' }
        await this.writeRecord(failed)
        issues.push('commits_beyond_base')
        return 'marked_failed'
      }
    }
    try {
      await this.cleanupInternal(record, true, { finalState: 'removed', failureState: 'cleanup_pending', requireAtBase: true, reason: 'recovery-rollback' })
      return 'rolled_back'
    } catch (error) {
      issues.push(errorMessage(error))
      try {
        const latest = await this.readRecord(record.id)
        if (latest.state === 'provisioning') await this.writeRecord({ ...latest, state: 'failed', lastError: truncate('Recovery rollback failed: ' + errorMessage(error), 4000) })
      } catch { /* preserve original error in report */ }
      return 'rollback_failed'
    }
  }
}

/** Convenience factory mirroring the class constructor. */
export function createGitWorktreeEngine(config: GitWorktreeEngineConfig): GitWorktreeEngine {
  return new GitWorktreeEngine(config)
}
