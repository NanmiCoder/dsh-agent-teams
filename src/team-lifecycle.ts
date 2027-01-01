/**
 * AgentTeams v0.5.0 lifecycle core: rename, pin, archive, trash, restore,
 * preview-then-confirm permanent purge, retention selection and storage stats.
 *
 * The filesystem is the source of truth for where a team lives:
 *   live      <stateRoot>/<teamId>/
 *   archived  <stateRoot>/archive/<teamId>/      (existing archive location)
 *   trash     <stateRoot>/.lifecycle/trash/<teamId>/
 *   purging   <stateRoot>/.lifecycle/purging/<stagingName>/
 * Lifecycle metadata (pin, timestamps, retention policy, tombstones, pending
 * purge journal) lives under the hidden <stateRoot>/.lifecycle/ directory,
 * which every existing state-root scanner ignores.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { appendFile, lstat, mkdir, readdir, readFile, realpath, rename as fsRename, rmdir, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { archiveTeamDir, atomicWriteText, readTeam, sanitizeKey, withTeamLock, writeTeam } from './state.ts'
import type { TeamState } from './types.ts'

export const LIFECYCLE_DIR = '.lifecycle'
export const LIFECYCLE_ARCHIVE_DIR = 'archive'
export const LIFECYCLE_TRASH_DIR = 'trash'
export const LIFECYCLE_PURGING_DIR = 'purging'
export const LIFECYCLE_INDEX_FILE = 'records.json'
export const LIFECYCLE_AUDIT_FILE = 'audit.jsonl'
export const LIFECYCLE_INDEX_VERSION = 1
export const RETENTION_PRESETS = [7, 30, 90] as const
export const RETENTION_DEFAULT_DAYS = 30
export const RETENTION_MIN_DAYS = 1
export const RETENTION_MAX_DAYS = 3650
export const DAY_MS = 86_400_000
export const PURGE_PREVIEW_TTL_MS = 10 * 60_000
export const MAX_TEAM_ID_LENGTH = 64
export const MAX_TEAM_NAME_LENGTH = 120
export const MAX_TRASH_REASON_LENGTH = 200
export const DEFAULT_MAX_SCAN_ENTRIES = 100_000
export const DEFAULT_MAX_PREVIEW_ENTRIES = 500
export const MAX_TOMBSTONES = 500

/** Existing state-root entries that a lifecycle team id may never shadow. */
const RESERVED_ROOT_NAMES: ReadonlySet<string> = new Set([
  'archive', 'traces', 'worktrees', 'insights', 'security-secrets', 'trash', 'purging',
])
/** Known non-team entries directly under the state root (shared workspace state). */
const SHARED_ROOT_NAMES: ReadonlySet<string> = new Set([
  'traces', 'worktrees', 'insights', 'security-secrets', 'retired-members.json', 'security-audit.jsonl',
])

export type LifecycleState = 'live' | 'archived' | 'trash'
export type RecordedLifecycleState = LifecycleState | 'purging'
export type AuditPolicy = 'retain' | 'purge'
export type PurgeReason = 'explicit' | 'retention'

export interface PurgePolicy {
  /** Keep the template reference (never the team data) in the tombstone. Default true. */
  keepTemplate: boolean
  /** Keep a redacted tombstone receipt. Default true. */
  keepTombstone: boolean
  /** Keep lifecycle audit events for this team, or remove them as part of the purge. Default retain. */
  auditPolicy: AuditPolicy
}
export type PurgePolicyInput = Partial<PurgePolicy>

export type LifecycleErrorCode =
  | 'invalid_request'
  | 'invalid_team_id'
  | 'invalid_name'
  | 'invalid_retention_days'
  | 'invalid_options'
  | 'team_not_found'
  | 'conflict'
  | 'team_active'
  | 'in_use_or_locked'
  | 'illegal_state'
  | 'confirmation_required'
  | 'invalid_confirmation'
  | 'preview_required'
  | 'preview_expired'
  | 'stale_preview'
  | 'unsafe_path'
  | 'too_large'
  | 'index_corrupt'
  | 'team_state_invalid'
  | 'purge_incomplete'
  | 'partial_failure'
  | 'io_error'

const ERROR_STATUS: Readonly<Record<LifecycleErrorCode, number>> = {
  invalid_request: 400,
  invalid_team_id: 400,
  invalid_name: 400,
  invalid_retention_days: 400,
  invalid_options: 400,
  team_not_found: 404,
  conflict: 409,
  team_active: 409,
  in_use_or_locked: 409,
  illegal_state: 409,
  confirmation_required: 400,
  invalid_confirmation: 409,
  preview_required: 409,
  preview_expired: 409,
  stale_preview: 409,
  unsafe_path: 409,
  too_large: 422,
  index_corrupt: 500,
  team_state_invalid: 500,
  purge_incomplete: 500,
  partial_failure: 500,
  io_error: 500,
}

/** Typed lifecycle failure carrying an HTTP-ready status and safe structured details. */
export class LifecycleError extends Error {
  readonly code: LifecycleErrorCode
  readonly status: number
  readonly details?: Record<string, unknown>
  constructor(code: LifecycleErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'LifecycleError'
    this.code = code
    this.status = ERROR_STATUS[code]
    if (details !== undefined) this.details = details
  }
}

export interface LifecycleAuditEvent {
  id: string
  at: number
  action: string
  teamId: string
  actor?: string
  from?: RecordedLifecycleState
  to?: RecordedLifecycleState
  generation?: number
  details?: Record<string, string | number | boolean>
}

export interface PurgePreviewState {
  tokenHash: string
  expiresAt: number
  fingerprint: string
  policy: PurgePolicy
  createdAt: number
  /** Actor that requested the preview; carried into the purge journal if this preview authorises a purge. */
  actor?: string
}

export interface PurgeContentCounts {
  files: number
  directories: number
  bytes: number
  inboxFiles: number
  tasks: { total: number; pending: number; claimed: number; in_progress: number; completed: number; failed: number; cancelled: number }
  members: { total: number; active: number; removed: number }
}

export interface PendingPurgeState {
  tokenHash: string
  stagingName: string
  generation: number
  startedAt: number
  bytes: number
  files: number
  directories: number
  counts: PurgeContentCounts
  policy: PurgePolicy
  templateId?: string
  reason: PurgeReason
  /** Actor that started the purge; carried in the durable journal so recovery attributes it correctly. */
  actor?: string
}

export interface LifecycleRecord {
  teamId: string
  state: RecordedLifecycleState
  pinned: boolean
  pinnedAt?: number
  renamedAt?: number
  originalName?: string
  archivedAt?: number
  trashedAt?: number
  trashReason?: string
  trashOrigin?: 'live' | 'archived'
  purgePreview?: PurgePreviewState
  purge?: PendingPurgeState
  generation: number
  updatedAt: number
}

/** Redacted receipt of a permanent purge: never contains names, messages, tasks or member data. */
export interface LifecycleTombstone {
  teamId: string
  generation: number
  purgedAt: number
  reason: PurgeReason
  bytes: number
  files: number
  directories: number
  /** Only present when keepTemplate was true and the team came from a template. */
  templateId?: string
  /** Hash of the confirmation token that authorized this purge (idempotent replay only). */
  receiptHash?: string
}

export interface RetentionSetting {
  retentionDays: number
  updatedAt: number
}

export interface LifecycleIndex {
  version: number
  teams: Record<string, LifecycleRecord>
  generations: Record<string, number>
  tombstones: LifecycleTombstone[]
  retention: RetentionSetting | null
  updatedAt: number
}

export interface LifecycleIo {
  rename(from: string, to: string): Promise<void>
  removeTree(path: string): Promise<void>
}

export interface LifecycleOptions {
  now?: number | (() => number)
  actor?: string
  /** Host runtime hook: return true while any live session/turn for this team is running. */
  isTeamActive?: (teamId: string, stateRoot: string) => boolean | Promise<boolean>
  io?: Partial<LifecycleIo>
  maxScanEntries?: number
  maxPreviewEntries?: number
}

export interface TeamLocation {
  canonicalRoot: string
  state: LifecycleState
  dir: string
  team: TeamState
}

export interface ActivityReport {
  active: boolean
  reasons: string[]
}

export interface TeamLifecycleView {
  teamId: string
  name: string
  state: RecordedLifecycleState
  location: string
  pinned: boolean
  active: boolean
  activeReasons: string[]
  generation: number
  templateId?: string
  createdAt?: number
  archivedAt?: number
  trashedAt?: number
  trashReason?: string
  trashOrigin?: 'live' | 'archived'
  purgeAfterAt?: number
  retentionDays: number
  bytes: number
  files: number
  directories: number
  purging?: { stagingPath: string; startedAt: number; generation: number }
  tombstones: LifecycleTombstone[]
}

export interface LifecycleMutationResult {
  ok: true
  action: 'rename' | 'pin' | 'unpin' | 'archive' | 'trash' | 'restore'
  changed: boolean
  teamId: string
  team: TeamLifecycleView
}

export interface PurgePreviewPath {
  path: string
  relativePath: string
  kind: 'file' | 'directory'
  bytes: number
}

export interface PurgeRefusal {
  code: 'not_in_trash' | 'team_active' | 'purge_in_progress'
  message: string
  reasons?: string[]
}

export interface PurgeEffects {
  hidingOnly: false
  removesHistory: true
  deletesData: true
  templateKept: boolean
  tombstoneKept: boolean
  auditRemoved: boolean
  note: string
}

export interface PurgePreview {
  ok: true
  teamId: string
  state: RecordedLifecycleState
  eligible: boolean
  refusal?: PurgeRefusal
  token?: string
  expiresAt?: number
  rootPath: string
  counts: PurgeContentCounts
  paths: PurgePreviewPath[]
  pathsTruncated: boolean
  /** Total files + directories + links in the tree before the preview path list was bounded. */
  pathsTotalEntries: number
  teamName: string
  pinned: boolean
  active: boolean
  activeReasons: string[]
  templateId?: string
  createdAt?: number
  archivedAt?: number
  trashedAt?: number
  trashReason?: string
  policy: PurgePolicy
  effects: PurgeEffects
}

export interface PurgeResult {
  ok: true
  action: 'purge'
  teamId: string
  alreadyPurged: boolean
  resumed: boolean
  purgedAt: number
  generation: number
  bytesFreed: number
  files: number
  directories: number
  reason: PurgeReason
  templateId?: string
  tombstone?: LifecycleTombstone
  auditPurged: boolean
}

export interface RetentionCandidate {
  teamId: string
  name: string
  trashedAt: number
  trashedAtSource: 'record' | 'mtime'
  ageMs: number
  ageDays: number
  bytes: number
  files: number
  directories: number
  templateId?: string
  /** True when the directory scan stopped at its entry cap; counts are lower bounds. */
  truncated: boolean
}

export interface RetentionSelection {
  retentionDays: number
  retentionMs: number
  now: number
  cutoff: number
  configured: boolean
  candidates: RetentionCandidate[]
  skipped: { pinned: string[]; active: string[]; notExpired: number }
  trashTeams: number
  totalBytes: number
  totalFiles: number
}

export interface RetentionRunItem {
  teamId: string
  status: 'purged' | 'skipped' | 'failed'
  bytesFreed?: number
  generation?: number
  code?: string
  error?: string
}

export interface RetentionRunResult {
  ok: boolean
  dryRun: boolean
  retentionDays: number
  now: number
  purged: number
  failed: number
  skipped: number
  bytesFreed: number
  results: RetentionRunItem[]
  selection?: RetentionSelection
  policy?: PurgePolicy
}

export interface RecoveryRunItem {
  teamId: string
  status: 'completed' | 'failed' | 'skipped'
  bytesFreed?: number
  generation?: number
  code?: string
  error?: string
}

export interface RecoveryRunResult {
  ok: boolean
  completed: number
  failed: number
  results: RecoveryRunItem[]
}

export interface StorageUsage {
  bytes: number
  files: number
  directories: number
  truncated: boolean
}

export interface StorageTeamEntry extends StorageUsage {
  teamId: string
  name: string
  state: RecordedLifecycleState
  location: string
  relativePath: string
  pinned: boolean
  active: boolean
  activeReasons: string[]
  generation: number
  templateId?: string
  archivedAt?: number
  trashedAt?: number
  purgeAfterAt?: number
  renameable: boolean
}

export interface StorageOrphan extends StorageUsage {
  kind: 'orphan_directory' | 'orphan_file' | 'unsafe_symlink' | 'unreferenced_purge_residue' | 'dangling_record'
  relativePath: string
  reason: string
  teamId?: string
}

export interface StorageSharedEntry extends StorageUsage {
  name: string
  relativePath: string
}

export interface StorageDashboard {
  workspace?: string
  stateRoot: string
  exists: boolean
  generatedAt: number
  retention: { retentionDays: number; configured: boolean; updatedAt?: number }
  totals: {
    bytes: number
    files: number
    directories: number
    teams: number
    liveTeams: number
    archivedTeams: number
    trashTeams: number
    purgingTeams: number
    pinnedTeams: number
    orphans: number
    truncated: boolean
    /** Size of the lifecycle journal and audit files (records.json + audit.jsonl). */
    metadataBytes: number
  }
  teams: StorageTeamEntry[]
  orphans: StorageOrphan[]
  shared: StorageSharedEntry[]
}

interface TreeEntry { path: string; relativePath: string; kind: 'file' | 'directory' | 'symlink' | 'other'; bytes: number; mtimeMs: number }

interface TreeScan {
  files: number
  directories: number
  bytes: number
  inboxFiles: number
  entries: TreeEntry[]
  truncatedPreview: boolean
  symlinks: string[]
  others: string[]
  fingerprint: string
  truncated: boolean
}

function errnoOf(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isoDuration(ms: number): string {
  return Math.max(0, ms) + 'ms'
}

function nowOf(options?: LifecycleOptions): number {
  const now = options?.now
  if (typeof now === 'function') return now()
  if (typeof now === 'number' && Number.isFinite(now)) return now
  return Date.now()
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function safeHashEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length || left.length === 0) return false
  return timingSafeEqual(left, right)
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Validate a team id as a canonical single path segment produced by sanitizeKey. */
export function assertValidTeamId(teamId: unknown): asserts teamId is string {
  if (typeof teamId !== 'string' || teamId.length === 0 || teamId.length > MAX_TEAM_ID_LENGTH) {
    throw new LifecycleError('invalid_team_id', 'teamId must be a non-empty canonical team id of at most ' + MAX_TEAM_ID_LENGTH + ' characters')
  }
  if (teamId !== sanitizeKey(teamId)) {
    throw new LifecycleError('invalid_team_id', 'teamId is not a canonical team id')
  }
  if (RESERVED_ROOT_NAMES.has(teamId)) {
    throw new LifecycleError('invalid_team_id', 'teamId is a reserved state directory name')
  }
}

/** Validate and normalize a display name. Renames never change the team id. */
export function normalizeTeamName(name: unknown): string {
  if (typeof name !== 'string') throw new LifecycleError('invalid_name', 'name must be a string')
  const trimmed = name.trim()
  if (trimmed.length === 0) throw new LifecycleError('invalid_name', 'name must not be empty')
  if ([...trimmed].length > MAX_TEAM_NAME_LENGTH) throw new LifecycleError('invalid_name', 'name must be at most ' + MAX_TEAM_NAME_LENGTH + ' characters')
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new LifecycleError('invalid_name', 'name must not contain control characters')
  return trimmed
}

/** Validate retention days: 7, 30, 90 presets or any custom integer of 1..3650 days. */
export function validateRetentionDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < RETENTION_MIN_DAYS || value > RETENTION_MAX_DAYS) {
    throw new LifecycleError('invalid_retention_days', 'retentionDays must be an integer between ' + RETENTION_MIN_DAYS + ' and ' + RETENTION_MAX_DAYS)
  }
  return value
}

/** Normalize purge policy; defaults keep the template reference, keep a redacted tombstone and retain audit. */
export function normalizePurgePolicy(input?: unknown): PurgePolicy {
  const policy: PurgePolicy = { keepTemplate: true, keepTombstone: true, auditPolicy: 'retain' }
  if (input === undefined) return policy
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new LifecycleError('invalid_options', 'purge policy must be an object')
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'keepTemplate' && key !== 'keepTombstone' && key !== 'auditPolicy') {
      throw new LifecycleError('invalid_options', 'unexpected purge policy option: ' + key)
    }
  }
  if (record['keepTemplate'] !== undefined) {
    if (typeof record['keepTemplate'] !== 'boolean') throw new LifecycleError('invalid_options', 'keepTemplate must be a boolean')
    policy.keepTemplate = record['keepTemplate']
  }
  if (record['keepTombstone'] !== undefined) {
    if (typeof record['keepTombstone'] !== 'boolean') throw new LifecycleError('invalid_options', 'keepTombstone must be a boolean')
    policy.keepTombstone = record['keepTombstone']
  }
  if (record['auditPolicy'] !== undefined) {
    if (record['auditPolicy'] !== 'retain' && record['auditPolicy'] !== 'purge') {
      throw new LifecycleError('invalid_options', 'auditPolicy must be "retain" or "purge"')
    }
    policy.auditPolicy = record['auditPolicy']
  }
  return policy
}

export function samePurgePolicy(a: PurgePolicy, b: PurgePolicy): boolean {
  return a.keepTemplate === b.keepTemplate && a.keepTombstone === b.keepTombstone && a.auditPolicy === b.auditPolicy
}

function templateIdOf(team: TeamState): string | undefined {
  const name = team.profile?.name
  if (typeof name !== 'string') return undefined
  if (!name.startsWith('template:')) return undefined
  const id = name.slice('template:'.length).trim()
  return id === '' ? undefined : id
}

function cleanTrashReason(reason: unknown): string | undefined {
  if (reason === undefined) return undefined
  if (typeof reason !== 'string') throw new LifecycleError('invalid_request', 'reason must be a string')
  const trimmed = reason.trim()
  if (trimmed.length === 0) return undefined
  if ([...trimmed].length > MAX_TRASH_REASON_LENGTH) throw new LifecycleError('invalid_request', 'reason must be at most ' + MAX_TRASH_REASON_LENGTH + ' characters')
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new LifecycleError('invalid_request', 'reason must not contain control characters')
  return trimmed
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  return samePath(root, candidate) || isContained(root, candidate)
}

async function canonicalStateRoot(stateRoot: string, mustExist: boolean): Promise<string> {
  if (typeof stateRoot !== 'string' || stateRoot.trim() === '') {
    throw new LifecycleError('invalid_request', 'stateRoot must be a non-empty path')
  }
  const absolute = resolve(stateRoot)
  try {
    return await realpath(absolute)
  } catch (error: unknown) {
    if (errnoOf(error) === 'ENOENT' && !mustExist) return absolute
    if (errnoOf(error) === 'ENOENT') throw new LifecycleError('team_not_found', 'workspace state root does not exist')
    throw new LifecycleError('io_error', 'cannot resolve state root: ' + errorMessage(error))
  }
}

interface ContainedPath { path: string; exists: boolean }

/**
 * Walk path segments from a canonical root without following links. Every
 * existing component must be a real directory/file (never a symlink or
 * Windows junction), and the final realpath must equal the lexical path.
 */
async function resolveContained(root: string, segments: readonly string[], allowMissing: boolean): Promise<ContainedPath> {
  let current = root
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment === undefined || segment === '' || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\') || segment.includes('\u0000')) {
      throw new LifecycleError('unsafe_path', 'path segment is not a safe name')
    }
    const next = join(current, segment)
    if (!isContained(root, next)) throw new LifecycleError('unsafe_path', 'path escapes the workspace state root')
    let stat
    try {
      stat = await lstat(next)
    } catch (error: unknown) {
      if (errnoOf(error) === 'ENOENT') {
        return { path: join(root, ...segments), exists: false }
      }
      throw new LifecycleError('io_error', 'cannot inspect path component: ' + errorMessage(error))
    }
    if (stat.isSymbolicLink()) {
      throw new LifecycleError('unsafe_path', 'path traverses a symbolic link or junction: ' + segment)
    }
    current = next
  }
  let real: string
  try {
    real = await realpath(current)
  } catch (error: unknown) {
    if (errnoOf(error) === 'ENOENT' && allowMissing) return { path: join(root, ...segments), exists: false }
    throw new LifecycleError('io_error', 'cannot resolve canonical path: ' + errorMessage(error))
  }
  if (!isContained(root, real) || !samePath(real, current)) {
    throw new LifecycleError('unsafe_path', 'resolved path is not the canonical path inside the state root')
  }
  void current
  return { path: current, exists: true }
}

async function ensureRealDir(root: string, segments: readonly string[]): Promise<string> {
  const existing = await resolveContained(root, segments, true)
  if (existing.exists) return existing.path
  // Create only the missing tail; every existing prefix was link-checked above.
  let current = root
  for (const segment of segments) {
    const next = join(current, segment)
    if (!isContained(root, next)) throw new LifecycleError('unsafe_path', 'path escapes the workspace state root')
    try {
      await mkdir(next)
    } catch (error: unknown) {
      if (errnoOf(error) !== 'EEXIST') throw new LifecycleError('io_error', 'cannot create lifecycle directory: ' + errorMessage(error))
    }
    const stat = await lstat(next)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new LifecycleError('unsafe_path', 'lifecycle directory is not a real directory')
    current = next
  }
  const verified = await resolveContained(root, segments, false)
  if (!verified.exists) throw new LifecycleError('io_error', 'lifecycle directory was not created')
  return verified.path
}

async function ensureLifecycleDirs(root: string): Promise<{ lifecycle: string; trash: string; purging: string }> {
  const lifecycle = await ensureRealDir(root, [LIFECYCLE_DIR])
  const trash = await ensureRealDir(root, [LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR])
  const purging = await ensureRealDir(root, [LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR])
  return { lifecycle, trash, purging }
}

async function pathExistsNoFollow(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) throw new LifecycleError('unsafe_path', 'target path is a symbolic link or junction')
    return true
  } catch (error: unknown) {
    if (error instanceof LifecycleError) throw error
    if (errnoOf(error) === 'ENOENT') return false
    throw error
  }
}

// ---------------------------------------------------------------------------
// Retrying rename and bounded scanning/removal
// ---------------------------------------------------------------------------

function isRetryableRenameError(error: unknown): boolean {
  const code = errnoOf(error)
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => { setTimeout(resolveSleep, ms) })
}

async function defaultRename(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsRename(from, to)
      return
    } catch (error: unknown) {
      if (isRetryableRenameError(error) && attempt < 8) {
        await sleep(20)
        continue
      }
      throw error
    }
  }
}

function mapMoveError(error: unknown, teamId: string): never {
  if (error instanceof LifecycleError) throw error
  const code = errnoOf(error)
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    throw new LifecycleError('in_use_or_locked', 'team "' + teamId + '" could not be moved because its files are in use or locked', { cause: code })
  }
  if (code === 'ENOTEMPTY' || code === 'EEXIST') {
    throw new LifecycleError('conflict', 'team "' + teamId + '" destination already exists')
  }
  throw new LifecycleError('io_error', 'failed to move team "' + teamId + '": ' + errorMessage(error))
}

function scanOptions(options?: LifecycleOptions): { maxScanEntries: number; maxPreviewEntries: number } {
  const maxScanEntries = options?.maxScanEntries ?? DEFAULT_MAX_SCAN_ENTRIES
  const maxPreviewEntries = options?.maxPreviewEntries ?? DEFAULT_MAX_PREVIEW_ENTRIES
  if (!Number.isInteger(maxScanEntries) || maxScanEntries < 1) throw new LifecycleError('invalid_options', 'maxScanEntries must be a positive integer')
  if (!Number.isInteger(maxPreviewEntries) || maxPreviewEntries < 0) throw new LifecycleError('invalid_options', 'maxPreviewEntries must be a non-negative integer')
  return { maxScanEntries, maxPreviewEntries }
}

/**
 * Bounded, link-safe tree scan. Never follows a symlink/junction: any such
 * entry is reported in symlinks and blocks a purge. soft mode records
 * truncation instead of throwing when the entry cap is reached.
 */
async function scanTree(rootDir: string, limits: { maxScanEntries: number; maxPreviewEntries: number }, soft: boolean): Promise<TreeScan> {
  const scan: TreeScan = {
    files: 0, directories: 0, bytes: 0, inboxFiles: 0, entries: [], truncatedPreview: false,
    symlinks: [], others: [], fingerprint: '', truncated: false,
  }
  const hash = createHash('sha256')
  let visited = 0
  const stack: string[] = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) break
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (error: unknown) {
      throw new LifecycleError('io_error', 'cannot read team storage directory: ' + errorMessage(error))
    }
    names.sort()
    const childDirs: string[] = []
    for (const name of names) {
      const full = join(dir, name)
      let stat
      try {
        stat = await lstat(full)
      } catch (error: unknown) {
        if (errnoOf(error) === 'ENOENT') continue
        throw new LifecycleError('io_error', 'cannot inspect team storage entry: ' + errorMessage(error))
      }
      visited += 1
      if (visited > limits.maxScanEntries) {
        if (soft) { scan.truncated = true; return finishScan(scan, hash) }
        throw new LifecycleError('too_large', 'team storage exceeds the scan limit of ' + limits.maxScanEntries + ' entries')
      }
      const relativePath = relative(rootDir, full).split(sep).join('/')
      let kind: TreeEntry['kind']
      let bytes = 0
      if (stat.isSymbolicLink()) {
        kind = 'symlink'
        bytes = stat.size
        scan.symlinks.push(relativePath)
      } else if (stat.isDirectory()) {
        kind = 'directory'
        scan.directories += 1
        childDirs.push(full)
      } else if (stat.isFile()) {
        kind = 'file'
        bytes = stat.size
        scan.files += 1
        scan.bytes += bytes
        if (relativePath === 'inbox' || relativePath.startsWith('inbox/')) scan.inboxFiles += 1
      } else {
        kind = 'other'
        bytes = stat.size
        scan.others.push(relativePath)
      }
      hash.update(relativePath + '|' + kind + '|' + String(bytes) + '|' + String(stat.mtimeMs) + '\n')
      if (scan.entries.length < limits.maxPreviewEntries) {
        scan.entries.push({ path: full, relativePath, kind, bytes, mtimeMs: stat.mtimeMs })
      } else {
        scan.truncatedPreview = true
      }
    }
    for (let index = childDirs.length - 1; index >= 0; index -= 1) {
      const child = childDirs[index]
      if (child !== undefined) stack.push(child)
    }
  }
  return finishScan(scan, hash)
}

function finishScan(scan: TreeScan, hash: ReturnType<typeof createHash>): TreeScan {
  scan.fingerprint = 'sha256:' + hash.digest('hex')
  return scan
}

function isMissingError(error: unknown): boolean {
  return errnoOf(error) === 'ENOENT'
}

/** Safe recursive removal used for staging trees: unlinks only, never follows links. */
async function removeTreeNoFollow(target: string): Promise<void> {
  let stat
  try {
    stat = await lstat(target)
  } catch (error: unknown) {
    if (isMissingError(error)) return
    throw error
  }
  if (stat.isSymbolicLink()) throw new LifecycleError('unsafe_path', 'refusing to remove a symbolic link or junction')
  if (stat.isDirectory()) {
    const names = await readdir(target)
    names.sort()
    for (const name of names) {
      await removeTreeNoFollow(join(target, name))
    }
    await rmdir(target)
    return
  }
  if (stat.isFile()) {
    await unlink(target)
    return
  }
  throw new LifecycleError('unsafe_path', 'refusing to remove a non-regular filesystem entry')
}

function resolveIo(options?: LifecycleOptions): LifecycleIo {
  const io = options?.io
  return {
    rename: io?.rename ?? defaultRename,
    removeTree: io?.removeTree ?? removeTreeNoFollow,
  }
}

// ---------------------------------------------------------------------------
// Lifecycle index, audit and tombstones
// ---------------------------------------------------------------------------

function defaultIndex(): LifecycleIndex {
  return { version: LIFECYCLE_INDEX_VERSION, teams: {}, generations: {}, tombstones: [], retention: null, updatedAt: 0 }
}

function indexFilePath(root: string): string { return join(root, LIFECYCLE_DIR, LIFECYCLE_INDEX_FILE) }
function auditFilePath(root: string): string { return join(root, LIFECYCLE_DIR, LIFECYCLE_AUDIT_FILE) }

function parseIndex(raw: string): LifecycleIndex {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new LifecycleError('index_corrupt', 'lifecycle index is not valid JSON') }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new LifecycleError('index_corrupt', 'lifecycle index must be an object')
  const record = value as Record<string, unknown>
  if (record['version'] !== LIFECYCLE_INDEX_VERSION) throw new LifecycleError('index_corrupt', 'unsupported lifecycle index version')
  if (typeof record['teams'] !== 'object' || record['teams'] === null || Array.isArray(record['teams'])) throw new LifecycleError('index_corrupt', 'lifecycle index teams map is invalid')
  if (typeof record['generations'] !== 'object' || record['generations'] === null || Array.isArray(record['generations'])) throw new LifecycleError('index_corrupt', 'lifecycle index generations map is invalid')
  if (!Array.isArray(record['tombstones'])) throw new LifecycleError('index_corrupt', 'lifecycle index tombstones must be an array')
  const retentionRaw = record['retention']
  if (retentionRaw !== null && retentionRaw !== undefined) {
    if (typeof retentionRaw !== 'object' || Array.isArray(retentionRaw)) throw new LifecycleError('index_corrupt', 'lifecycle index retention setting is invalid')
    const retention = retentionRaw as Record<string, unknown>
    if (typeof retention['retentionDays'] !== 'number' || !Number.isInteger(retention['retentionDays']) || retention['retentionDays'] < RETENTION_MIN_DAYS || retention['retentionDays'] > RETENTION_MAX_DAYS) {
      throw new LifecycleError('index_corrupt', 'lifecycle index retention days are invalid')
    }
    if (typeof retention['updatedAt'] !== 'number') throw new LifecycleError('index_corrupt', 'lifecycle index retention timestamp is invalid')
  }
  const teams: Record<string, LifecycleRecord> = {}
  for (const [teamId, entry] of Object.entries(record['teams'] as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new LifecycleError('index_corrupt', 'lifecycle record for "' + teamId + '" is invalid')
    const item = entry as Record<string, unknown>
    if (item['teamId'] !== teamId || !['live', 'archived', 'trash', 'purging'].includes(String(item['state'])) || typeof item['pinned'] !== 'boolean' || typeof item['generation'] !== 'number' || typeof item['updatedAt'] !== 'number') {
      throw new LifecycleError('index_corrupt', 'lifecycle record for "' + teamId + '" is invalid')
    }
    teams[teamId] = item as unknown as LifecycleRecord
  }
  const generations: Record<string, number> = {}
  for (const [teamId, generation] of Object.entries(record['generations'] as Record<string, unknown>)) {
    if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) throw new LifecycleError('index_corrupt', 'lifecycle generation for "' + teamId + '" is invalid')
    generations[teamId] = generation
  }
  return {
    version: LIFECYCLE_INDEX_VERSION,
    teams,
    generations,
    tombstones: record['tombstones'] as LifecycleTombstone[],
    retention: (retentionRaw ?? null) as RetentionSetting | null,
    updatedAt: typeof record['updatedAt'] === 'number' ? record['updatedAt'] : 0,
  }
}

async function readIndex(canonicalRoot: string): Promise<LifecycleIndex> {
  // Refuse a linked metadata directory/file before reading.
  const existing = await resolveContained(canonicalRoot, [LIFECYCLE_DIR], true)
  if (!existing.exists) return defaultIndex()
  const dirStat = await lstat(existing.path)
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new LifecycleError('unsafe_path', 'lifecycle metadata path is not a real directory')
  const filePath = indexFilePath(canonicalRoot)
  try {
    const stat = await lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new LifecycleError('unsafe_path', 'lifecycle index is not a regular file')
  } catch (error: unknown) {
    if (error instanceof LifecycleError) throw error
    if (errnoOf(error) === 'ENOENT') return defaultIndex()
    throw new LifecycleError('io_error', 'cannot inspect lifecycle index: ' + errorMessage(error))
  }
  let raw: string
  try { raw = await readFile(filePath, 'utf8') } catch (error: unknown) {
    if (errnoOf(error) === 'ENOENT') return defaultIndex()
    throw new LifecycleError('io_error', 'cannot read lifecycle index: ' + errorMessage(error))
  }
  return parseIndex(raw)
}

async function writeIndex(canonicalRoot: string, index: LifecycleIndex): Promise<void> {
  await ensureLifecycleDirs(canonicalRoot)
  try {
    await atomicWriteText(indexFilePath(canonicalRoot), JSON.stringify(index, null, 2))
  } catch (error: unknown) {
    throw new LifecycleError('io_error', 'cannot write lifecycle index: ' + errorMessage(error))
  }
}

async function mutateIndex<T>(canonicalRoot: string, mutate: (index: LifecycleIndex) => T | Promise<T>): Promise<T> {
  const key = 'lifecycle-index:' + canonicalRoot
  return withTeamLock(key, async () => {
    const index = await readIndex(canonicalRoot)
    const result = await mutate(index)
    try {
      await writeIndex(canonicalRoot, index)
    } catch (error: unknown) {
      throw error instanceof LifecycleError ? error : new LifecycleError('io_error', 'cannot write lifecycle index: ' + errorMessage(error))
    }
    return result
  })
}

function buildAuditEvent(input: { at: number; action: string; teamId: string; actor?: string; from?: RecordedLifecycleState; to?: RecordedLifecycleState; generation?: number; details?: Record<string, unknown> }): LifecycleAuditEvent {
  const event: LifecycleAuditEvent = { id: randomUUID(), at: input.at, action: input.action, teamId: input.teamId }
  if (input.actor !== undefined) event.actor = input.actor
  if (input.from !== undefined) event.from = input.from
  if (input.to !== undefined) event.to = input.to
  if (input.generation !== undefined) event.generation = input.generation
  if (input.details !== undefined) {
    const clean: Record<string, string | number | boolean> = {}
    for (const [key, value] of Object.entries(input.details)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') clean[key] = value
    }
    if (Object.keys(clean).length > 0) event.details = clean
  }
  return event
}

async function appendAuditEvent(canonicalRoot: string, event: LifecycleAuditEvent): Promise<void> {
  try {
    await ensureLifecycleDirs(canonicalRoot)
    await appendFile(auditFilePath(canonicalRoot), JSON.stringify(event) + '\n', 'utf8')
  } catch (error: unknown) {
    if (error instanceof LifecycleError) throw error
    throw new LifecycleError('io_error', 'cannot append lifecycle audit event: ' + errorMessage(error))
  }
}

async function removeTeamAuditEvents(canonicalRoot: string, teamId: string): Promise<void> {
  const file = auditFilePath(canonicalRoot)
  let raw: string
  try {
    const existing = await resolveContained(canonicalRoot, [LIFECYCLE_DIR], true)
    if (!existing.exists) return
    raw = await readFile(file, 'utf8')
  } catch (error: unknown) {
    if (isMissingError(error)) return
    if (error instanceof LifecycleError) throw error
    throw new LifecycleError('io_error', 'cannot read lifecycle audit file: ' + errorMessage(error))
  }
  const kept: string[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let belongs = false
    try {
      const parsed = JSON.parse(line) as { teamId?: unknown }
      belongs = parsed.teamId === teamId
    } catch {
      belongs = false
    }
    if (!belongs) kept.push(line)
  }
  try {
    await atomicWriteText(file, kept.length === 0 ? '' : kept.join('\n') + '\n')
  } catch (error: unknown) {
    throw new LifecycleError('io_error', 'cannot rewrite lifecycle audit file: ' + errorMessage(error))
  }
}

/** Read the lifecycle audit log for a workspace (oldest first). */
export async function readLifecycleAudit(stateRoot: string): Promise<LifecycleAuditEvent[]> {
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  try {
    const raw = await readFile(auditFilePath(canonicalRoot), 'utf8')
    const events: LifecycleAuditEvent[] = []
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      try { events.push(JSON.parse(line) as LifecycleAuditEvent) } catch { /* skip malformed line */ }
    }
    return events
  } catch (error: unknown) {
    if (isMissingError(error)) return []
    throw new LifecycleError('io_error', 'cannot read lifecycle audit file: ' + errorMessage(error))
  }
}

// ---------------------------------------------------------------------------
// Team location and activity
// ---------------------------------------------------------------------------

function lifecycleRecordFor(index: LifecycleIndex, teamId: string): LifecycleRecord | undefined {
  return index.teams[teamId]
}

function effectiveRecord(index: LifecycleIndex, teamId: string, actual: RecordedLifecycleState): LifecycleRecord {
  const existing = index.teams[teamId]
  const generation = index.generations[teamId] ?? existing?.generation ?? 0
  if (existing !== undefined && existing.state !== 'purging') return { ...existing, state: actual, generation }
  return { teamId, state: actual, pinned: false, generation, updatedAt: 0 }
}

async function probeTeamAt(root: string, segments: readonly string[], teamId: string): Promise<{ dir: string; team: TeamState } | undefined> {
  const resolved = await resolveContained(root, segments, true)
  if (!resolved.exists) return undefined
  const teamFile = join(resolved.path, 'team.json')
  try {
    const stat = await lstat(teamFile)
    if (stat.isSymbolicLink()) throw new LifecycleError('unsafe_path', 'team.json is a symbolic link or junction')
    if (!stat.isFile()) return undefined
  } catch (error: unknown) {
    if (error instanceof LifecycleError) throw error
    if (isMissingError(error)) return undefined
    throw new LifecycleError('io_error', 'cannot inspect team.json: ' + errorMessage(error))
  }
  let team: TeamState | undefined
  try {
    team = await readTeam(root, teamId)
  } catch (error: unknown) {
    throw new LifecycleError('team_state_invalid', 'team "' + teamId + '" has an unreadable state record: ' + errorMessage(error))
  }
  if (team === undefined) return undefined
  return { dir: resolved.path, team }
}

/** Locate a live, archived or trashed team by id. Live takes precedence on id reuse. */
export async function locateLifecycleTeam(stateRoot: string, teamId: string): Promise<TeamLocation | undefined> {
  assertValidTeamId(teamId)
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  const live = await probeTeamAt(canonicalRoot, [teamId], teamId)
  if (live !== undefined) return { canonicalRoot, state: 'live', dir: live.dir, team: live.team }
  const archiveRoot = join(canonicalRoot, LIFECYCLE_ARCHIVE_DIR)
  const archived = await probeTeamAt(archiveRoot, [teamId], teamId)
  if (archived !== undefined) return { canonicalRoot, state: 'archived', dir: archived.dir, team: archived.team }
  const trashRoot = join(canonicalRoot, LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR)
  const trashed = await probeTeamAt(trashRoot, [teamId], teamId)
  if (trashed !== undefined) return { canonicalRoot, state: 'trash', dir: trashed.dir, team: trashed.team }
  return undefined
}

/** On-disk quiescence heuristic. A live host check can be supplied through options.isTeamActive. */
export async function inspectTeamActivity(team: TeamState, stateRoot?: string, options?: LifecycleOptions): Promise<ActivityReport> {
  const reasons: string[] = []
  if (options?.isTeamActive !== undefined) {
    let live = false
    try {
      live = await options.isTeamActive(team.id, stateRoot ?? '')
    } catch (error: unknown) {
      throw new LifecycleError('in_use_or_locked', 'cannot verify live activity for team "' + team.id + '": ' + errorMessage(error))
    }
    if (live) reasons.push('runtime:live')
  }
  for (const member of team.members) {
    if (member.status !== 'removed' && member.status === 'working') reasons.push('member:working:' + member.name)
  }
  const staged = team.phase === 'staged'
  for (const task of team.tasks) {
    const inFlight = task.status === 'claimed' || task.status === 'in_progress'
    const pending = task.status === 'pending'
    if (inFlight || (pending && !staged)) reasons.push('task:' + task.id + ':' + task.status)
  }
  const control = team.runtimeControl
  if (control !== undefined && control.status !== 'running') reasons.push('runtime-control:' + control.status)
  return { active: reasons.length > 0, reasons }
}

async function assertQuiescent(team: TeamState, canonicalRoot: string, action: string, options?: LifecycleOptions): Promise<void> {
  const activity = await inspectTeamActivity(team, canonicalRoot, options)
  if (activity.active) {
    throw new LifecycleError('team_active', 'team "' + team.id + '" is active or in use (' + activity.reasons.join(', ') + ') and cannot be ' + action, {
      teamId: team.id, reasons: activity.reasons, action,
    })
  }
}

function lockKeyFor(stateRoot: string, teamId: string): string {
  return 'team:' + resolve(stateRoot) + ':' + teamId
}

async function withTeamLifecycleLock<T>(stateRoot: string, teamId: string, fn: () => Promise<T>): Promise<T> {
  // Same key shape as tools.ts/runtime locks so a lifecycle mutation and a
  // runtime team mutation for the same state root + team serialize together.
  return withTeamLock(lockKeyFor(stateRoot, teamId), fn)
}

function defaultLifecyclePolicy(index: LifecycleIndex): { retentionDays: number; configured: boolean; updatedAt?: number } {
  if (index.retention !== null) return { retentionDays: index.retention.retentionDays, configured: true, updatedAt: index.retention.updatedAt }
  return { retentionDays: RETENTION_DEFAULT_DAYS, configured: false }
}

// ---------------------------------------------------------------------------
// Records, views and simple lifecycle mutations
// ---------------------------------------------------------------------------

function reconcileRecord(index: LifecycleIndex, teamId: string, actual: RecordedLifecycleState, at: number): LifecycleRecord {
  const generation = index.generations[teamId] ?? index.teams[teamId]?.generation ?? 0
  let record = index.teams[teamId]
  if (record === undefined) {
    record = { teamId, state: actual, pinned: false, generation, updatedAt: at }
    index.teams[teamId] = record
  }
  if (record.state !== 'purging' || actual === 'purging') record.state = actual
  record.generation = generation
  record.updatedAt = at
  return record
}

function locationLabel(state: RecordedLifecycleState, teamId: string, pending?: PendingPurgeState): string {
  if (state === 'live') return teamId
  if (state === 'archived') return LIFECYCLE_ARCHIVE_DIR + '/' + teamId
  if (state === 'trash') return LIFECYCLE_DIR + '/' + LIFECYCLE_TRASH_DIR + '/' + teamId
  return LIFECYCLE_DIR + '/' + LIFECYCLE_PURGING_DIR + '/' + (pending?.stagingName ?? teamId)
}

async function buildTeamView(canonicalRoot: string, teamId: string, index: LifecycleIndex, limits: { maxScanEntries: number; maxPreviewEntries: number }, options?: LifecycleOptions): Promise<TeamLifecycleView> {
  const record = index.teams[teamId]
  const tombstones = index.tombstones.filter((item) => item.teamId === teamId)
  const retention = defaultLifecyclePolicy(index)
  const location = await locateLifecycleTeam(canonicalRoot, teamId)
  if (location === undefined) {
    if (record !== undefined && record.state === 'purging' && record.purge !== undefined) {
      const pending = record.purge
      let bytes = 0
      let files = 0
      let directories = 0
      try {
        const staging = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR, pending.stagingName], true)
        if (staging.exists) {
          const scan = await scanTree(staging.path, limits, true)
          bytes = scan.bytes; files = scan.files; directories = scan.directories
        }
      } catch { /* staging unavailable: report journaled counters */ }
      if (files === 0 && directories === 0 && bytes === 0) {
        bytes = pending.bytes; files = pending.files; directories = pending.directories
      }
      return {
        teamId, name: '(purging ' + teamId + ')', state: 'purging', location: locationLabel('purging', teamId, pending),
        pinned: record.pinned, active: true, activeReasons: ['purge:pending'], generation: pending.generation,
        ...(pending.templateId !== undefined ? { templateId: pending.templateId } : {}),
        bytes, files, directories, retentionDays: retention.retentionDays,
        purging: { stagingPath: join(canonicalRoot, LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR, pending.stagingName), startedAt: pending.startedAt, generation: pending.generation },
        tombstones,
      }
    }
    throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
  }
  const effective = effectiveRecord(index, teamId, location.state)
  const activity = await inspectTeamActivity(location.team, canonicalRoot, options)
  const scan = await scanTree(location.dir, limits, true)
  const templateId = templateIdOf(location.team)
  const view: TeamLifecycleView = {
    teamId,
    name: location.team.name,
    state: location.state,
    location: locationLabel(location.state, teamId),
    pinned: effective.pinned,
    active: activity.active,
    activeReasons: activity.reasons,
    generation: effective.generation,
    ...(templateId !== undefined ? { templateId } : {}),
    ...(location.team.createdAt !== undefined ? { createdAt: location.team.createdAt } : {}),
    ...(effective.archivedAt !== undefined ? { archivedAt: effective.archivedAt } : {}),
    ...(location.state === 'trash' && effective.trashedAt !== undefined ? { trashedAt: effective.trashedAt } : {}),
    ...(location.state === 'trash' && effective.trashReason !== undefined ? { trashReason: effective.trashReason } : {}),
    ...(location.state === 'trash' && effective.trashOrigin !== undefined ? { trashOrigin: effective.trashOrigin } : {}),
    ...(location.state === 'trash' && effective.trashedAt !== undefined ? { purgeAfterAt: effective.trashedAt + retention.retentionDays * DAY_MS } : {}),
    retentionDays: retention.retentionDays,
    bytes: scan.bytes,
    files: scan.files,
    directories: scan.directories,
    tombstones,
  }
  return view
}

/** Lifecycle view of one team (also reports a pending purge journal entry). */
export async function getTeamLifecycle(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<TeamLifecycleView> {
  assertValidTeamId(teamId)
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  const index = await readIndex(canonicalRoot)
  return buildTeamView(canonicalRoot, teamId, index, scanOptions(options), options)
}

/**
 * Rename a team's display name. The team id, directory and history stay put.
 * Allowed for live and archived teams; a trashed team must be restored first.
 */
export async function renameTeam(stateRoot: string, teamId: string, name: string, options?: LifecycleOptions): Promise<LifecycleMutationResult> {
  assertValidTeamId(teamId)
  const normalized = normalizeTeamName(name)
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    if (index.teams[teamId]?.state === 'purging') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" is being purged and cannot be renamed', { teamId, state: 'purging', code: 'purge_in_progress' })
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    if (location.state === 'trash') {
      throw new LifecycleError('illegal_state', 'restore team "' + teamId + '" from trash before renaming it', { teamId, state: 'trash' })
    }
    const before = location.team.name
    const changed = before !== normalized
    if (changed) {
      const updated: TeamState = { ...location.team, name: normalized }
      if (location.state === 'live') {
        await writeTeam(canonicalRoot, updated)
      } else {
        try { await atomicWriteText(join(location.dir, 'team.json'), JSON.stringify(updated, null, 2)) } catch (error: unknown) {
          throw new LifecycleError('io_error', 'cannot write renamed team record: ' + errorMessage(error))
        }
      }
      await mutateIndex(canonicalRoot, (draft) => {
        const record = reconcileRecord(draft, teamId, location.state, at)
        if (record.originalName === undefined) record.originalName = before
        record.renamedAt = at
        record.updatedAt = at
      })
      await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: 'rename', teamId, actor: options?.actor, from: location.state, generation: index.generations[teamId] ?? 0, details: { fromName: before, toName: normalized } }))
    }
    const freshIndex = await readIndex(canonicalRoot)
    const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
    return { ok: true as const, action: 'rename' as const, changed, teamId, team: view }
  })
}

/** Pin or unpin a team: metadata only, never touches team.json or history. Pinned teams are skipped by retention. */
export async function setTeamPinned(stateRoot: string, teamId: string, pinned: boolean, options?: LifecycleOptions): Promise<LifecycleMutationResult> {
  assertValidTeamId(teamId)
  if (typeof pinned !== 'boolean') throw new LifecycleError('invalid_request', 'pinned must be a boolean')
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    if (index.teams[teamId]?.state === 'purging') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" is being purged and cannot be pinned', { teamId, state: 'purging', code: 'purge_in_progress' })
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    let changed = false
    await mutateIndex(canonicalRoot, (draft) => {
      const record = reconcileRecord(draft, teamId, location.state, at)
      changed = record.pinned !== pinned
      if (changed) {
        record.pinned = pinned
        if (pinned) record.pinnedAt = at
        else delete record.pinnedAt
        record.updatedAt = at
      }
    })
    if (changed) {
      await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: pinned ? 'pin' : 'unpin', teamId, actor: options?.actor, from: location.state, generation: index.generations[teamId] ?? 0, details: { pinned } }))
    }
    const freshIndex = await readIndex(canonicalRoot)
    const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
    return { ok: true as const, action: pinned ? 'pin' as const : 'unpin' as const, changed, teamId, team: view }
  })
}

/**
 * Archive: hide a quiescent team from active lists while preserving its full
 * history under <stateRoot>/archive/<teamId>/ (the existing archive location).
 * Active/running/in-use teams are refused. Repeating archive is idempotent.
 */
export async function archiveTeam(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<LifecycleMutationResult> {
  assertValidTeamId(teamId)
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    if (index.teams[teamId]?.state === 'purging') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" is being purged and cannot be archived', { teamId, state: 'purging', code: 'purge_in_progress' })
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    if (location.state === 'trash') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" is in trash; restore it before archiving', { teamId, state: 'trash' })
    }
    if (location.state === 'archived') {
      const record = index.teams[teamId]
      if (record === undefined || record.state !== 'archived' || record.archivedAt === undefined) {
        await mutateIndex(canonicalRoot, (draft) => {
          const current = reconcileRecord(draft, teamId, 'archived', at)
          if (current.archivedAt === undefined) current.archivedAt = at
          current.updatedAt = at
        })
      }
      const freshIndex = await readIndex(canonicalRoot)
      const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
      return { ok: true as const, action: 'archive' as const, changed: false, teamId, team: view }
    }
    await assertQuiescent(location.team, canonicalRoot, 'archived', options)
    await ensureRealDir(canonicalRoot, [LIFECYCLE_ARCHIVE_DIR])
    try {
      await archiveTeamDir(canonicalRoot, teamId)
    } catch (error: unknown) {
      mapMoveError(error, teamId)
    }
    try {
      await mutateIndex(canonicalRoot, (draft) => {
        const record = reconcileRecord(draft, teamId, 'archived', at)
        record.archivedAt = at
        delete record.trashedAt
        delete record.trashReason
        delete record.trashOrigin
        delete record.purgePreview
        record.updatedAt = at
      })
    } catch (error: unknown) {
      throw new LifecycleError('partial_failure', 'team "' + teamId + '" was moved to the archive but its lifecycle metadata could not be updated', { teamId, moved: true, to: 'archived', cause: errorMessage(error) })
    }
    await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: 'archive', teamId, actor: options?.actor, from: 'live', to: 'archived', generation: index.generations[teamId] ?? 0, details: { bytes: (await scanTree(join(canonicalRoot, LIFECYCLE_ARCHIVE_DIR, teamId), scanOptions(options), true)).bytes } }))
    const freshIndex = await readIndex(canonicalRoot)
    const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
    return { ok: true as const, action: 'archive' as const, changed: true, teamId, team: view }
  })
}

async function rollbackMove(io: LifecycleIo, from: string, backTo: string): Promise<boolean> {
  try {
    await io.rename(from, backTo)
    return true
  } catch {
    return false
  }
}

/**
 * Move a quiescent live or archived team to trash (soft delete). History stays
 * intact and restorable; nothing is deleted here. Active/running/in-use teams
 * are refused. Repeating trash is idempotent.
 */
export async function trashTeam(stateRoot: string, teamId: string, reason?: string, options?: LifecycleOptions): Promise<LifecycleMutationResult> {
  assertValidTeamId(teamId)
  const cleanReason = cleanTrashReason(reason)
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    const existing = index.teams[teamId]
    if (existing?.state === 'purging') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" is being purged and cannot be trashed', { teamId, state: 'purging', code: 'purge_in_progress' })
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    if (location.state === 'trash') {
      await mutateIndex(canonicalRoot, (draft) => {
        const record = reconcileRecord(draft, teamId, 'trash', at)
        if (record.trashedAt === undefined) record.trashedAt = at
        if (record.trashOrigin === undefined) record.trashOrigin = existing?.trashOrigin ?? 'live'
        if (cleanReason !== undefined && record.trashReason === undefined) record.trashReason = cleanReason
        delete record.purgePreview
        record.updatedAt = at
      })
      const freshIndex = await readIndex(canonicalRoot)
      const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
      return { ok: true as const, action: 'trash' as const, changed: false, teamId, team: view }
    }
    await assertQuiescent(location.team, canonicalRoot, 'moved to trash', options)
    const origin: 'live' | 'archived' = location.state === 'archived' ? 'archived' : 'live'
    const dirs = await ensureLifecycleDirs(canonicalRoot)
    const target = join(dirs.trash, teamId)
    if (await pathExistsNoFollow(target)) {
      throw new LifecycleError('conflict', 'trash already contains a team with id "' + teamId + '"', { teamId, state: 'trash' })
    }
    const io = resolveIo(options)
    try {
      await io.rename(location.dir, target)
    } catch (error: unknown) {
      mapMoveError(error, teamId)
    }
    try {
      await mutateIndex(canonicalRoot, (draft) => {
        const record = reconcileRecord(draft, teamId, 'trash', at)
        record.trashedAt = at
        record.trashOrigin = origin
        if (cleanReason !== undefined) record.trashReason = cleanReason
        else delete record.trashReason
        delete record.purgePreview
        record.updatedAt = at
      })
    } catch (error: unknown) {
      const rolledBack = await rollbackMove(io, target, location.dir)
      if (rolledBack) {
        if (error instanceof LifecycleError) throw error
        throw new LifecycleError('io_error', 'cannot update lifecycle metadata: ' + errorMessage(error))
      }
      throw new LifecycleError('partial_failure', 'team "' + teamId + '" was moved to trash but its lifecycle metadata could not be updated and rollback failed', { teamId, moved: true, to: 'trash', cause: errorMessage(error) })
    }
    await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: 'trash', teamId, actor: options?.actor, from: origin, to: 'trash', generation: index.generations[teamId] ?? 0, details: cleanReason === undefined ? { origin } : { origin, reason: cleanReason } }))
    const freshIndex = await readIndex(canonicalRoot)
    const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
    return { ok: true as const, action: 'trash' as const, changed: true, teamId, team: view }
  })
}

/**
 * Restore a trashed team to where it came from (live, or archive when it was
 * trashed from the archive); restoring an archived team unarchives it to live.
 * Never overwrites an existing live/archived team with the same id.
 */
export async function restoreTeam(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<LifecycleMutationResult> {
  assertValidTeamId(teamId)
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    const existing = index.teams[teamId]
    if (existing?.state === 'purging') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" is being purged and cannot be restored; finish purge recovery instead', { teamId, state: 'purging', code: 'purge_in_progress' })
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    if (location.state === 'live') {
      const record = index.teams[teamId]
      // A live directory with this id may be a newly created team that reused
      // an id whose earlier incarnation is still in trash or archive. Restore
      // must never report that other copy as restored or adopt the new live
      // team as its replacement: refuse while any other copy exists.
      const archivedCopy = await probeTeamAt(join(canonicalRoot, LIFECYCLE_ARCHIVE_DIR), [teamId], teamId)
      const trashedCopy = await probeTeamAt(join(canonicalRoot, LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR), [teamId], teamId)
      if (archivedCopy !== undefined || trashedCopy !== undefined) {
        throw new LifecycleError('conflict', 'cannot restore team "' + teamId + '": a different live team already uses this id while another copy remains in ' + (trashedCopy !== undefined ? 'trash' : 'the archive'), { teamId, liveExists: true, archivedCopy: archivedCopy !== undefined, trashedCopy: trashedCopy !== undefined })
      }
      if (record === undefined || record.state !== 'live' || record.trashOrigin !== undefined || record.trashedAt !== undefined || record.archivedAt !== undefined) {
        await mutateIndex(canonicalRoot, (draft) => {
          const current = reconcileRecord(draft, teamId, 'live', at)
          delete current.trashOrigin; delete current.trashedAt; delete current.trashReason; delete current.archivedAt; delete current.purgePreview
          current.updatedAt = at
        })
      }
      const freshIndex = await readIndex(canonicalRoot)
      const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
      return { ok: true as const, action: 'restore' as const, changed: false, teamId, team: view }
    }
    let targetState: 'live' | 'archived'
    if (location.state === 'archived') targetState = 'live'
    else targetState = existing?.trashOrigin === 'archived' ? 'archived' : 'live'
    const archiveRoot = await ensureRealDir(canonicalRoot, [LIFECYCLE_ARCHIVE_DIR])
    const target = targetState === 'live' ? join(canonicalRoot, teamId) : join(archiveRoot, teamId)
    if (await pathExistsNoFollow(target)) {
      throw new LifecycleError('conflict', 'cannot restore team "' + teamId + '": ' + targetState + ' already contains a team with this id', { teamId, targetState })
    }
    const io = resolveIo(options)
    try {
      await io.rename(location.dir, target)
    } catch (error: unknown) {
      mapMoveError(error, teamId)
    }
    try {
      await mutateIndex(canonicalRoot, (draft) => {
        const record = reconcileRecord(draft, teamId, targetState, at)
        delete record.trashOrigin
        delete record.trashedAt
        delete record.trashReason
        delete record.purgePreview
        if (targetState === 'live') delete record.archivedAt
        else if (record.archivedAt === undefined) record.archivedAt = at
        record.updatedAt = at
      })
    } catch (error: unknown) {
      const rolledBack = await rollbackMove(io, target, location.dir)
      if (rolledBack) {
        if (error instanceof LifecycleError) throw error
        throw new LifecycleError('io_error', 'cannot update lifecycle metadata: ' + errorMessage(error))
      }
      throw new LifecycleError('partial_failure', 'team "' + teamId + '" was restored but its lifecycle metadata could not be updated and rollback failed', { teamId, moved: true, to: targetState, cause: errorMessage(error) })
    }
    await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: 'restore', teamId, actor: options?.actor, from: location.state, to: targetState, generation: index.generations[teamId] ?? 0 }))
    const freshIndex = await readIndex(canonicalRoot)
    const view = await buildTeamView(canonicalRoot, teamId, freshIndex, scanOptions(options), options)
    return { ok: true as const, action: 'restore' as const, changed: true, teamId, team: view }
  })
}

// ---------------------------------------------------------------------------
// Retention policy and candidate selection
// ---------------------------------------------------------------------------

export interface RetentionPolicyView {
  retentionDays: number
  configured: boolean
  updatedAt?: number
  presets: readonly number[]
  minDays: number
  maxDays: number
}

/** Read the stored retention policy (fallback 30 days, reported as configured:false). */
export async function getRetentionPolicy(stateRoot: string): Promise<RetentionPolicyView> {
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  const index = await readIndex(canonicalRoot)
  const setting = defaultLifecyclePolicy(index)
  return { retentionDays: setting.retentionDays, configured: setting.configured, ...(setting.updatedAt !== undefined ? { updatedAt: setting.updatedAt } : {}), presets: RETENTION_PRESETS, minDays: RETENTION_MIN_DAYS, maxDays: RETENTION_MAX_DAYS }
}

/** Persist retention days (presets 7/30/90 or a custom integer 1..3650). */
export async function setRetentionPolicy(stateRoot: string, retentionDays: number, options?: LifecycleOptions): Promise<{ ok: true; retentionDays: number; updatedAt: number; preset: boolean; configured: true }> {
  const days = validateRetentionDays(retentionDays)
  const at = nowOf(options)
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  await mutateIndex(canonicalRoot, (index) => {
    index.retention = { retentionDays: days, updatedAt: at }
  })
  await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: 'retention_policy', teamId: '*workspace*', actor: options?.actor, details: { retentionDays: days, preset: (RETENTION_PRESETS as readonly number[]).includes(days) } }))
  return { ok: true as const, retentionDays: days, updatedAt: at, preset: (RETENTION_PRESETS as readonly number[]).includes(days), configured: true as const }
}

export interface RetentionInput {
  /** Overrides the stored policy for this selection/run only. */
  retentionDays?: number
}

async function collectTrashTeamIds(canonicalRoot: string): Promise<string[]> {
  const root = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR], true)
  if (!root.exists) return []
  let entries
  try {
    entries = await readdir(root.path, { withFileTypes: true })
  } catch (error: unknown) {
    throw new LifecycleError('io_error', 'cannot list trash: ' + errorMessage(error))
  }
  const ids: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    try {
      assertValidTeamId(entry.name)
    } catch {
      continue
    }
    ids.push(entry.name)
  }
  ids.sort()
  return ids
}

async function selectRetentionInternal(canonicalRoot: string, input: RetentionInput | undefined, options: LifecycleOptions | undefined, at: number): Promise<RetentionSelection> {
  const index = await readIndex(canonicalRoot)
  const setting = defaultLifecyclePolicy(index)
  const retentionDays = input?.retentionDays !== undefined ? validateRetentionDays(input.retentionDays) : setting.retentionDays
  const retentionMs = retentionDays * DAY_MS
  const limits = scanOptions(options)
  const trashRoot = join(canonicalRoot, LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR)
  const ids = await collectTrashTeamIds(canonicalRoot)
  const candidates: RetentionCandidate[] = []
  const skipped: { pinned: string[]; active: string[]; notExpired: number } = { pinned: [], active: [], notExpired: 0 }
  let trashTeams = 0
  let totalBytes = 0
  let totalFiles = 0
  for (const teamId of ids) {
    const located = await probeTeamAt(trashRoot, [teamId], teamId)
    if (located === undefined) continue
    trashTeams += 1
    const record = index.teams[teamId]
    const pinned = record?.pinned === true
    const activity = await inspectTeamActivity(located.team, canonicalRoot, options)
    if (activity.active) {
      skipped.active.push(teamId)
      continue
    }
    if (pinned) {
      skipped.pinned.push(teamId)
      continue
    }
    let trashedAt: number
    let source: 'record' | 'mtime'
    if (record !== undefined && record.state === 'trash' && typeof record.trashedAt === 'number' && Number.isFinite(record.trashedAt)) {
      trashedAt = record.trashedAt
      source = 'record'
    } else {
      const stat = await lstat(located.dir)
      trashedAt = stat.mtimeMs
      source = 'mtime'
    }
    const ageMs = Math.max(0, at - trashedAt)
    if (ageMs < retentionMs) {
      skipped.notExpired += 1
      continue
    }
    const scan = await scanTree(located.dir, limits, true)
    const templateId = templateIdOf(located.team)
    candidates.push({
      teamId,
      name: located.team.name,
      trashedAt,
      trashedAtSource: source,
      ageMs,
      ageDays: Math.floor(ageMs / DAY_MS),
      bytes: scan.bytes,
      files: scan.files,
      directories: scan.directories,
      ...(templateId !== undefined ? { templateId } : {}),
      truncated: scan.truncated,
    })
    totalBytes += scan.bytes
    totalFiles += scan.files
  }
  return {
    retentionDays, retentionMs, now: at, cutoff: at - retentionMs, configured: setting.configured,
    candidates, skipped, trashTeams, totalBytes, totalFiles,
  }
}

/**
 * Pure scheduled candidate selection: expired, unpinned, quiescent trash
 * teams only. Never mutates storage. Active trash anomalies are listed under
 * skipped.active and are never candidates.
 */
export async function selectRetentionCandidates(stateRoot: string, input?: RetentionInput & { now?: number }, options?: LifecycleOptions): Promise<RetentionSelection> {
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  const at = input?.now ?? nowOf(options)
  return selectRetentionInternal(canonicalRoot, input, options, at)
}

/** Dry-run retention preview (read-only; alias of selectRetentionCandidates). */
export async function previewRetention(stateRoot: string, input?: RetentionInput & { now?: number }, options?: LifecycleOptions): Promise<RetentionSelection> {
  return selectRetentionCandidates(stateRoot, input, options)
}

export interface RetentionRunInput extends RetentionInput {
  now?: number
  /** Default true: only list candidates. Set false with confirm:true to purge. */
  dryRun?: boolean
  confirm?: boolean
  policy?: PurgePolicyInput
}

/**
 * Run retention: dry-run by default. Applying requires dryRun:false and
 * confirm:true; it previews and confirms each candidate individually, skips
 * pinned/active entries and reports per-team failures without aborting others.
 */
export async function runRetention(stateRoot: string, input?: RetentionRunInput, options?: LifecycleOptions): Promise<RetentionRunResult> {
  const at = input?.now ?? nowOf(options)
  const dryRun = input?.dryRun !== false
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  const policy = normalizePurgePolicy(input?.policy)
  const preview = await selectRetentionInternal(canonicalRoot, input, options, at)
  if (dryRun) {
    return {
      ok: true, dryRun: true, retentionDays: preview.retentionDays, now: at, purged: 0, failed: 0,
      skipped: preview.skipped.pinned.length + preview.skipped.active.length, bytesFreed: 0, results: [], selection: preview, policy,
    }
  }
  if (input?.confirm !== true) {
    throw new LifecycleError('confirmation_required', 'applying retention requires dryRun:false and confirm:true', { retentionDays: preview.retentionDays, candidates: preview.candidates.length })
  }
  const results: RetentionRunItem[] = []
  let purged = 0
  let failed = 0
  let skipped = preview.skipped.pinned.length + preview.skipped.active.length
  let bytesFreed = 0
  for (const candidate of preview.candidates) {
    try {
      const itemPreview = await previewPurge(canonicalRoot, candidate.teamId, policy, { ...options, now: at, actor: options?.actor ?? 'retention' })
      if (!itemPreview.eligible || itemPreview.token === undefined) {
        skipped += 1
        results.push({ teamId: candidate.teamId, status: 'skipped', ...(itemPreview.refusal !== undefined ? { code: itemPreview.refusal.code, error: itemPreview.refusal.message } : {}) })
        continue
      }
      const result = await confirmPurge(canonicalRoot, candidate.teamId, { token: itemPreview.token, confirm: true }, { ...options, now: at, actor: options?.actor ?? 'retention' })
      purged += 1
      bytesFreed += result.bytesFreed
      results.push({ teamId: candidate.teamId, status: 'purged', bytesFreed: result.bytesFreed, generation: result.generation })
    } catch (error: unknown) {
      failed += 1
      results.push({ teamId: candidate.teamId, status: 'failed', code: error instanceof LifecycleError ? error.code : 'internal_error', error: errorMessage(error) })
    }
  }
  return { ok: failed === 0, dryRun: false, retentionDays: preview.retentionDays, now: at, purged, failed, skipped, bytesFreed, results, selection: preview, policy }
}

// ---------------------------------------------------------------------------
// Permanent purge: preview -> confirm -> recoverable journal
// ---------------------------------------------------------------------------

function buildPurgeCounts(scan: TreeScan, team: TeamState): PurgeContentCounts {
  const tasks = { total: team.tasks.length, pending: 0, claimed: 0, in_progress: 0, completed: 0, failed: 0, cancelled: 0 }
  for (const task of team.tasks) {
    if (task.status === 'pending' || task.status === 'claimed' || task.status === 'in_progress' || task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      tasks[task.status] += 1
    }
  }
  let removed = 0
  for (const member of team.members) {
    if (member.status === 'removed') removed += 1
  }
  return {
    files: scan.files, directories: scan.directories, bytes: scan.bytes, inboxFiles: scan.inboxFiles,
    tasks, members: { total: team.members.length, active: team.members.length - removed, removed },
  }
}

function assertPurgeableEntries(scan: TreeScan, teamId: string): void {
  if (scan.symlinks.length > 0) {
    throw new LifecycleError('unsafe_path', 'team "' + teamId + '" storage contains a symbolic link or junction; refusing to purge', { teamId, entries: scan.symlinks.slice(0, 10) })
  }
  if (scan.others.length > 0) {
    throw new LifecycleError('unsafe_path', 'team "' + teamId + '" storage contains an unsupported filesystem entry; refusing to purge', { teamId, entries: scan.others.slice(0, 10) })
  }
}

function buildPurgeEffects(policy: PurgePolicy, templateId: string | undefined): PurgeEffects {
  const templateKept = policy.keepTemplate && templateId !== undefined
  const tombstoneKept = policy.keepTombstone
  const auditRemoved = policy.auditPolicy === 'purge'
  return {
    hidingOnly: false, removesHistory: true, deletesData: true, templateKept, tombstoneKept, auditRemoved,
    note: 'Permanent purge deletes the team directory (team.json with tasks and history, inbox messages, and every other file) from disk. A kept template is only a reusable definition and never contains this team\'s history. A kept tombstone is a redacted receipt with no names, messages, tasks or member data. Audit events for the team are ' + (auditRemoved ? 'removed by explicit policy' : 'retained by default') + '.',
  }
}

function totalTreeEntries(scan: TreeScan): number {
  return scan.files + scan.directories + scan.symlinks.length + scan.others.length
}

function toPreviewPaths(scan: TreeScan): PurgePreviewPath[] {
  const paths: PurgePreviewPath[] = []
  for (const entry of scan.entries) {
    if (entry.kind !== 'file' && entry.kind !== 'directory') continue
    paths.push({ path: entry.path, relativePath: entry.relativePath, kind: entry.kind, bytes: entry.bytes })
  }
  return paths
}

async function clearPurgePreview(canonicalRoot: string, teamId: string, at: number): Promise<void> {
  await mutateIndex(canonicalRoot, (draft) => {
    const record = draft.teams[teamId]
    if (record !== undefined && record.purgePreview !== undefined) {
      delete record.purgePreview
      record.updatedAt = at
    }
  })
}

/**
 * Preview a permanent purge. Only a quiescent team in trash is eligible; a
 * live or archived team returns eligible:false (move it to trash first), and
 * an active/in-use team returns eligible:false with reasons. An eligible
 * preview issues a single-use confirmation token (valid 10 minutes) bound to
 * the exact tree fingerprint and purge policy; the raw token is never stored.
 */
export async function previewPurge(stateRoot: string, teamId: string, policyInput?: PurgePolicyInput, options?: LifecycleOptions): Promise<PurgePreview> {
  assertValidTeamId(teamId)
  const policy = normalizePurgePolicy(policyInput)
  const at = nowOf(options)
  const limits = scanOptions(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    const record = index.teams[teamId]
    if (record?.state === 'purging') {
      throw new LifecycleError('illegal_state', 'team "' + teamId + '" already has a purge in progress; finish or recover that purge instead of previewing again', { teamId, state: 'purging', code: 'purge_in_progress' })
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    const templateId = templateIdOf(location.team)
    const effects = buildPurgeEffects(policy, templateId)
    const activity = await inspectTeamActivity(location.team, canonicalRoot, options)
    if (location.state !== 'trash') {
      if (record?.purgePreview !== undefined) await clearPurgePreview(canonicalRoot, teamId, at)
      const scan = await scanTree(location.dir, limits, true)
      const counts = buildPurgeCounts(scan, location.team)
      return {
        ok: true as const, teamId, state: location.state, eligible: false,
        refusal: { code: 'not_in_trash', message: 'Only a team in trash can be permanently purged. Moving a team to trash or archiving it only hides it; purge is the only operation that deletes team data.' },
        rootPath: canonicalRoot, counts, paths: toPreviewPaths(scan), pathsTruncated: scan.truncatedPreview || scan.truncated, pathsTotalEntries: totalTreeEntries(scan),
        teamName: location.team.name, pinned: record?.pinned === true, active: activity.active, activeReasons: activity.reasons,
        ...(templateId !== undefined ? { templateId } : {}),
        ...(location.team.createdAt !== undefined ? { createdAt: location.team.createdAt } : {}),
        ...(record?.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
        ...(record?.trashedAt !== undefined ? { trashedAt: record.trashedAt } : {}),
        ...(record?.trashReason !== undefined ? { trashReason: record.trashReason } : {}),
        policy, effects,
      }
    }
    const scan = await scanTree(location.dir, limits, false)
    try {
      assertPurgeableEntries(scan, teamId)
    } catch (error: unknown) {
      // An unsafe tree invalidates any earlier confirmation preview for it.
      if (record?.purgePreview !== undefined) await clearPurgePreview(canonicalRoot, teamId, at)
      throw error
    }
    const counts = buildPurgeCounts(scan, location.team)
    const base = {
      ok: true as const, teamId, state: 'trash' as const, rootPath: location.dir, counts,
      paths: toPreviewPaths(scan), pathsTruncated: scan.truncatedPreview || scan.truncated, pathsTotalEntries: totalTreeEntries(scan),
      teamName: location.team.name, pinned: record?.pinned === true, active: activity.active, activeReasons: activity.reasons,
      ...(templateId !== undefined ? { templateId } : {}),
      ...(location.team.createdAt !== undefined ? { createdAt: location.team.createdAt } : {}),
      ...(record?.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
      ...(record?.trashedAt !== undefined ? { trashedAt: record.trashedAt } : {}),
      ...(record?.trashReason !== undefined ? { trashReason: record.trashReason } : {}),
      policy, effects,
    }
    if (activity.active) {
      if (record?.purgePreview !== undefined) await clearPurgePreview(canonicalRoot, teamId, at)
      return { ...base, eligible: false, refusal: { code: 'team_active', message: 'Active or in-use team data can never be purged; stop the running sessions and tasks first.', reasons: activity.reasons } }
    }
    const token = randomBytes(32).toString('base64url')
    const tokenHash = sha256Hex(token)
    const expiresAt = at + PURGE_PREVIEW_TTL_MS
    await mutateIndex(canonicalRoot, (draft) => {
      const current = reconcileRecord(draft, teamId, 'trash', at)
      current.purgePreview = { tokenHash, expiresAt, fingerprint: scan.fingerprint, policy, createdAt: at, ...(options?.actor !== undefined ? { actor: options.actor } : {}) }
      current.updatedAt = at
    })
    await appendAuditEvent(canonicalRoot, buildAuditEvent({ at, action: 'purge_preview', teamId, actor: options?.actor, from: 'trash', generation: index.generations[teamId] ?? 0, details: { bytes: scan.bytes, files: scan.files, directories: scan.directories, expiresAt, keepTemplate: policy.keepTemplate, keepTombstone: policy.keepTombstone, auditPolicy: policy.auditPolicy } }))
    return { ...base, eligible: true, token, expiresAt }
  })
}

async function stagingStillExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error: unknown) {
    if (errnoOf(error) === 'ENOENT') return false
    throw error
  }
}

async function completePendingPurge(canonicalRoot: string, teamId: string, pending: PendingPurgeState, options: LifecycleOptions | undefined, at: number, resumed: boolean): Promise<PurgeResult> {
  const io = resolveIo(options)
  let stagingPath: string | undefined
  const purgingDir = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR], true)
  if (purgingDir.exists) {
    const staging = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR, pending.stagingName], true)
    if (staging.exists) {
      const stagingStat = await lstat(staging.path)
      if (stagingStat.isSymbolicLink() || !stagingStat.isDirectory()) throw new LifecycleError('unsafe_path', 'purge staging path is not a real directory', { teamId })
      stagingPath = staging.path
    }
  }
  if (stagingPath !== undefined) {
    try {
      await io.removeTree(stagingPath)
    } catch (error: unknown) {
      if (error instanceof LifecycleError && error.code === 'unsafe_path') throw error
      throw new LifecycleError('purge_incomplete', 'purge of team "' + teamId + '" did not finish; residual files stay in purge staging and the purge can be resumed', { teamId, recoverable: true, stagingPath, generation: pending.generation, cause: errorMessage(error) })
    }
    let remains: boolean
    try {
      remains = await stagingStillExists(stagingPath)
    } catch (error: unknown) {
      throw new LifecycleError('purge_incomplete', 'cannot verify purge staging removal for team "' + teamId + '": ' + errorMessage(error), { teamId, recoverable: true, stagingPath, generation: pending.generation })
    }
    if (remains) {
      throw new LifecycleError('purge_incomplete', 'purge staging for team "' + teamId + '" still exists after removal; the purge can be resumed', { teamId, recoverable: true, stagingPath, generation: pending.generation })
    }
  }
  let auditPurged = false
  if (pending.policy.auditPolicy === 'purge') {
    await removeTeamAuditEvents(canonicalRoot, teamId)
    auditPurged = true
  }
  const keptTemplateId = pending.policy.keepTemplate ? pending.templateId : undefined
  const tombstoneInput: LifecycleTombstone = {
    teamId, generation: pending.generation, purgedAt: at, reason: pending.reason,
    bytes: pending.bytes, files: pending.files, directories: pending.directories,
    ...(keptTemplateId !== undefined ? { templateId: keptTemplateId } : {}),
    receiptHash: pending.tokenHash,
  }
  let tombstone: LifecycleTombstone | undefined
  try {
    await mutateIndex(canonicalRoot, (index) => {
      const current = index.teams[teamId]
      if (current !== undefined && current.state === 'purging') delete index.teams[teamId]
      index.generations[teamId] = Math.max(index.generations[teamId] ?? 0, pending.generation)
      if (pending.policy.keepTombstone) {
        const existingIndex = index.tombstones.findIndex((item) => item.teamId === teamId && item.generation === pending.generation)
        const existing = existingIndex >= 0 ? index.tombstones[existingIndex] : undefined
        if (existing !== undefined) {
          tombstone = existing
        } else {
          index.tombstones.push(tombstoneInput)
          tombstone = tombstoneInput
          while (index.tombstones.length > MAX_TOMBSTONES) index.tombstones.shift()
        }
      }
      index.updatedAt = at
    })
  } catch (error: unknown) {
    throw new LifecycleError('purge_incomplete', 'purge data was removed but the lifecycle journal could not be finalized for team "' + teamId + '"; resume the purge to finalize it', { teamId, recoverable: true, generation: pending.generation, cause: errorMessage(error) })
  }
  if (pending.policy.auditPolicy === 'retain') {
    await appendAuditEvent(canonicalRoot, buildAuditEvent({
      at, action: 'purge', teamId, actor: options?.actor ?? pending.actor, from: 'purging', generation: pending.generation,
      details: { bytes: pending.bytes, files: pending.files, directories: pending.directories, reason: pending.reason, templateKept: keptTemplateId !== undefined, tombstoneKept: pending.policy.keepTombstone, auditPolicy: pending.policy.auditPolicy, resumed },
    }))
  }
  return {
    ok: true as const, action: 'purge' as const, teamId, alreadyPurged: false, resumed, purgedAt: at,
    generation: pending.generation, bytesFreed: pending.bytes, files: pending.files, directories: pending.directories,
    reason: pending.reason,
    ...(keptTemplateId !== undefined ? { templateId: keptTemplateId } : {}),
    ...(tombstone !== undefined ? { tombstone } : {}),
    auditPurged,
  }
}

const STAGING_NAME_PATTERN = /^[A-Za-z0-9._-]+$/

function assertPendingStagingName(teamId: string, pending: PendingPurgeState): void {
  if (!STAGING_NAME_PATTERN.test(pending.stagingName) || !pending.stagingName.startsWith(teamId + '.g' + String(pending.generation) + '.')) {
    throw new LifecycleError('index_corrupt', 'pending purge journal for team "' + teamId + '" has an invalid staging name')
  }
}

async function resumePurgeLocked(canonicalRoot: string, teamId: string, record: LifecycleRecord, options: LifecycleOptions | undefined, at: number): Promise<PurgeResult> {
  const pending = record.purge
  if (pending === undefined) throw new LifecycleError('index_corrupt', 'pending purge journal for team "' + teamId + '" is incomplete')
  assertPendingStagingName(teamId, pending)
  return completePendingPurge(canonicalRoot, teamId, pending, options, at, true)
}

export interface PurgeConfirmInput {
  token: string
  confirm?: boolean
  }

/**
 * Confirm a permanent purge. Requires confirm:true and the token from a fresh
 * preview. Re-checks token, expiry, the exact tree fingerprint and runtime /
 * task quiescence before moving the team into purge staging. The move is
 * journaled as state "purging" before any deletion; a failure while deleting
 * leaves the journal and staging intact for resumePurge/recoverPendingPurges.
 * Replaying the same confirmation after completion is an idempotent success.
 */
export async function confirmPurge(stateRoot: string, teamId: string, input: PurgeConfirmInput, options?: LifecycleOptions): Promise<PurgeResult> {
  assertValidTeamId(teamId)
  if (input === null || typeof input !== 'object') throw new LifecycleError('invalid_request', 'purge confirmation body is required')
  if (typeof input.token !== 'string' || input.token.length < 16 || input.token.length > 256) throw new LifecycleError('invalid_request', 'token must be the string issued by a purge preview')
  if (input.confirm !== true) throw new LifecycleError('confirmation_required', 'permanent purge requires confirm:true', { teamId })
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    const record = index.teams[teamId]
    if (record?.state === 'purging' && record.purge !== undefined) {
      const tokenHash = sha256Hex(input.token)
      if (!safeHashEqual(tokenHash, record.purge.tokenHash)) {
        throw new LifecycleError('invalid_confirmation', 'a different purge is already in progress for team "' + teamId + '"', { teamId, recoverable: true })
      }
      return resumePurgeLocked(canonicalRoot, teamId, record, options, at)
    }
    const location = await locateLifecycleTeam(canonicalRoot, teamId)
    if (location === undefined) {
      const tokenHash = sha256Hex(input.token)
      let replay: LifecycleTombstone | undefined
      for (let position = index.tombstones.length - 1; position >= 0; position -= 1) {
        const item = index.tombstones[position]
        if (item !== undefined && item.teamId === teamId && typeof item.receiptHash === 'string' && safeHashEqual(item.receiptHash, tokenHash)) {
          replay = item
          break
        }
      }
      if (replay !== undefined) {
        return {
          ok: true as const, action: 'purge' as const, teamId, alreadyPurged: true, resumed: false, purgedAt: replay.purgedAt,
          generation: replay.generation, bytesFreed: replay.bytes, files: replay.files, directories: replay.directories,
          reason: replay.reason, ...(replay.templateId !== undefined ? { templateId: replay.templateId } : {}),
          tombstone: replay, auditPurged: false,
        }
      }
      throw new LifecycleError('team_not_found', 'team "' + teamId + '" not found')
    }
    if (location.state !== 'trash') {
      throw new LifecycleError('stale_preview', 'team "' + teamId + '" is no longer in trash (state: ' + location.state + '); preview the purge again', { teamId, state: location.state, previewRequired: true })
    }
    if (record === undefined || record.purgePreview === undefined) {
      throw new LifecycleError('preview_required', 'a purge preview is required before confirming a permanent purge', { teamId })
    }
    const preview = record.purgePreview
    const tokenHash = sha256Hex(input.token)
    if (!safeHashEqual(tokenHash, preview.tokenHash)) {
      throw new LifecycleError('invalid_confirmation', 'purge confirmation token is invalid or was superseded by a newer preview', { teamId })
    }
    if (at > preview.expiresAt) {
      await clearPurgePreview(canonicalRoot, teamId, at)
      throw new LifecycleError('preview_expired', 'purge preview has expired; preview the purge again', { teamId, expiredAt: preview.expiresAt })
    }
    const limits = scanOptions(options)
    const scan = await scanTree(location.dir, limits, false)
    try {
      assertPurgeableEntries(scan, teamId)
    } catch (error: unknown) {
      // Unsafe content (link/junction/special file) invalidates the stored preview.
      await clearPurgePreview(canonicalRoot, teamId, at)
      throw error
    }
    if (scan.fingerprint !== preview.fingerprint) {
      await clearPurgePreview(canonicalRoot, teamId, at)
      throw new LifecycleError('stale_preview', 'team storage changed since the purge preview; preview the purge again', { teamId, previewRequired: true })
    }
    await assertQuiescent(location.team, canonicalRoot, 'purged', options)
    const policy = preview.policy
    const templateId = templateIdOf(location.team)
    const generation = (index.generations[teamId] ?? record.generation ?? 0) + 1
    const counts = buildPurgeCounts(scan, location.team)
    const stagingName = teamId + '.g' + String(generation) + '.' + randomUUID()
    const dirs = await ensureLifecycleDirs(canonicalRoot)
    const stagingPath = join(dirs.purging, stagingName)
    if (await pathExistsNoFollow(stagingPath)) throw new LifecycleError('conflict', 'purge staging path already exists')
    const io = resolveIo(options)
    try {
      await io.rename(location.dir, stagingPath)
    } catch (error: unknown) {
      mapMoveError(error, teamId)
    }
    const pending: PendingPurgeState = {
      tokenHash, stagingName, generation, startedAt: at, bytes: scan.bytes, files: scan.files, directories: scan.directories,
      counts, policy, ...(templateId !== undefined ? { templateId } : {}), reason: 'explicit',
      ...(options?.actor ?? preview.actor) !== undefined ? { actor: options?.actor ?? preview.actor } : {},
    }
    try {
      await mutateIndex(canonicalRoot, (draft) => {
        const current = reconcileRecord(draft, teamId, 'purging', at)
        current.state = 'purging'
        current.purge = pending
        current.generation = generation
        delete current.purgePreview
        current.updatedAt = at
      })
    } catch (error: unknown) {
      const rolledBack = await rollbackMove(io, stagingPath, location.dir)
      if (rolledBack) {
        if (error instanceof LifecycleError) throw error
        throw new LifecycleError('io_error', 'cannot journal the purge: ' + errorMessage(error))
      }
      throw new LifecycleError('partial_failure', 'team "' + teamId + '" was moved to purge staging but the journal could not be updated and rollback failed; run recoverPendingPurges', { teamId, moved: true, stagingName, cause: errorMessage(error) })
    }
    return completePendingPurge(canonicalRoot, teamId, pending, options, at, false)
  })
}

/** Resume an interrupted purge for one team from its durable journal. */
export async function resumePurge(stateRoot: string, teamId: string, options?: LifecycleOptions): Promise<PurgeResult> {
  assertValidTeamId(teamId)
  const at = nowOf(options)
  return withTeamLifecycleLock(stateRoot, teamId, async () => {
    const canonicalRoot = await canonicalStateRoot(stateRoot, true)
    const index = await readIndex(canonicalRoot)
    const record = index.teams[teamId]
    if (record === undefined || record.state !== 'purging') {
      const location = await locateLifecycleTeam(canonicalRoot, teamId)
      if (location !== undefined) throw new LifecycleError('illegal_state', 'team "' + teamId + '" is not awaiting purge recovery (state: ' + location.state + ')', { teamId, state: location.state })
      throw new LifecycleError('team_not_found', 'team "' + teamId + '" has no pending purge to resume')
    }
    return resumePurgeLocked(canonicalRoot, teamId, record, options, at)
  })
}

/**
 * Startup / background recovery: finalize every journaled "purging" team.
 * Removing already-deleted staging is a no-op, so an interrupted finalization
 * (tombstone, generation bump or audit) completes safely. One failure never
 * blocks the others.
 */
export async function recoverPendingPurges(stateRoot: string, options?: LifecycleOptions): Promise<RecoveryRunResult> {
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  if (!(await stagingStillExists(canonicalRoot))) return { ok: true, completed: 0, failed: 0, results: [] }
  const index = await readIndex(canonicalRoot)
  const pendingIds = Object.keys(index.teams).filter((teamId) => index.teams[teamId]?.state === 'purging').sort()
  const results: RecoveryRunItem[] = []
  let completed = 0
  let failed = 0
  for (const teamId of pendingIds) {
    try {
      assertValidTeamId(teamId)
      const result = await withTeamLifecycleLock(canonicalRoot, teamId, async () => {
        const at = nowOf(options)
        const freshRoot = await canonicalStateRoot(canonicalRoot, true)
        const fresh = await readIndex(freshRoot)
        const record = fresh.teams[teamId]
        if (record === undefined || record.state !== 'purging') return undefined
        return resumePurgeLocked(freshRoot, teamId, record, options, at)
      })
      if (result === undefined) {
        results.push({ teamId, status: 'skipped' })
      } else {
        completed += 1
        results.push({ teamId, status: 'completed', bytesFreed: result.bytesFreed, generation: result.generation })
      }
    } catch (error: unknown) {
      failed += 1
      results.push({ teamId, status: 'failed', code: error instanceof LifecycleError ? error.code : 'internal_error', error: errorMessage(error) })
    }
  }
  return { ok: failed === 0, completed, failed, results }
}

// ---------------------------------------------------------------------------
// Storage dashboard (per team, per workspace, orphans)
// ---------------------------------------------------------------------------

async function safeScan(dir: string, limits: { maxScanEntries: number; maxPreviewEntries: number }): Promise<TreeScan | undefined> {
  try {
    const stat = await lstat(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined
    return await scanTree(dir, limits, true)
  } catch {
    return undefined
  }
}

function usageOf(scan: TreeScan): StorageUsage {
  return { bytes: scan.bytes, files: scan.files, directories: scan.directories, truncated: scan.truncated }
}

async function safeActivity(team: TeamState, canonicalRoot: string, options?: LifecycleOptions): Promise<{ active: boolean; reasons: string[] }> {
  try {
    return await inspectTeamActivity(team, canonicalRoot, options)
  } catch (error: unknown) {
    return { active: true, reasons: ['activity:unknown:' + errorMessage(error)] }
  }
}

async function fileUsage(path: string): Promise<StorageUsage> {
  try {
    const stat = await lstat(path)
    if (stat.isSymbolicLink() || !stat.isFile()) return { bytes: 0, files: 0, directories: 0, truncated: false }
    return { bytes: stat.size, files: 1, directories: 0, truncated: false }
  } catch {
    return { bytes: 0, files: 0, directories: 0, truncated: false }
  }
}

/**
 * Read-only workspace storage dashboard: every live, archived, trashed and
 * purging team with its real on-disk bytes/files/directories, shared workspace
 * state, and every orphan (unreadable team directories, unexpected files,
 * symlinks, unreferenced purge staging, displaced archive residue, dangling
 * journal records). Links are reported, never followed.
 */
export async function getStorageDashboard(stateRoot: string, options?: LifecycleOptions): Promise<StorageDashboard> {
  const canonicalRoot = await canonicalStateRoot(stateRoot, false)
  const at = nowOf(options)
  const limits = scanOptions(options)
  const index = await readIndex(canonicalRoot)
  const retention = defaultLifecyclePolicy(index)
  const teams: StorageTeamEntry[] = []
  const orphans: StorageOrphan[] = []
  const shared: StorageSharedEntry[] = []
  const seen = new Set<string>()
  const emptyTotals = { bytes: 0, files: 0, directories: 0, teams: 0, liveTeams: 0, archivedTeams: 0, trashTeams: 0, purgingTeams: 0, pinnedTeams: 0, orphans: 0, truncated: false, metadataBytes: 0 }
  let rootExists = false
  try {
    const rootStat = await lstat(canonicalRoot)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new LifecycleError('invalid_request', 'state root is not a directory')
    rootExists = true
  } catch (error: unknown) {
    if (error instanceof LifecycleError) throw error
    if (errnoOf(error) !== 'ENOENT') throw new LifecycleError('io_error', 'cannot inspect state root: ' + errorMessage(error))
  }
  if (!rootExists) {
    return {
      stateRoot: canonicalRoot, exists: false, generatedAt: at,
      retention: { retentionDays: retention.retentionDays, configured: retention.configured, ...(retention.updatedAt !== undefined ? { updatedAt: retention.updatedAt } : {}) },
      totals: emptyTotals, teams, orphans, shared,
    }
  }
  const addTeam = async (teamId: string, state: RecordedLifecycleState, dir: string, team: TeamState | undefined, scan: TreeScan | undefined, pending?: PendingPurgeState): Promise<void> => {
    const record = index.teams[teamId]
    const generation = index.generations[teamId] ?? record?.generation ?? 0
    const activity = team === undefined ? { active: true, reasons: ['purge:pending'] } : await safeActivity(team, canonicalRoot, options)
    const templateId = team === undefined ? pending?.templateId : templateIdOf(team)
    const trashedAt = state === 'trash' ? (record?.state === 'trash' ? record.trashedAt : undefined) : undefined
    const entry: StorageTeamEntry = {
      teamId,
      name: team === undefined ? '(purging ' + teamId + ')' : team.name,
      state, location: locationLabel(state, teamId, pending),
      relativePath: '.agent-teams/' + locationLabel(state, teamId, pending),
      pinned: record?.pinned === true, active: activity.active, activeReasons: activity.reasons, generation,
      ...(templateId !== undefined ? { templateId } : {}),
      ...(record?.archivedAt !== undefined ? { archivedAt: record.archivedAt } : {}),
      ...(trashedAt !== undefined ? { trashedAt } : {}),
      ...(state === 'trash' && trashedAt !== undefined ? { purgeAfterAt: trashedAt + retention.retentionDays * DAY_MS } : {}),
      ...(scan !== undefined ? usageOf(scan) : { bytes: pending?.bytes ?? 0, files: pending?.files ?? 0, directories: pending?.directories ?? 0, truncated: false }),
      renameable: state === 'live' || state === 'archived',
    }
    teams.push(entry)
  }
  let names: string[] = []
  try { names = (await readdir(canonicalRoot)).sort() } catch (error: unknown) { throw new LifecycleError('io_error', 'cannot list state root: ' + errorMessage(error)) }
  for (const name of names) {
    if (name === LIFECYCLE_DIR || name === LIFECYCLE_ARCHIVE_DIR || SHARED_ROOT_NAMES.has(name)) continue
    const full = join(canonicalRoot, name)
    let stat
    try { stat = await lstat(full) } catch { continue }
    const relativePath = '.agent-teams/' + name
    if (stat.isSymbolicLink()) {
      orphans.push({ kind: 'unsafe_symlink', relativePath, reason: 'symbolic link or junction at the state root is reported, never followed', bytes: stat.size, files: 0, directories: 0, truncated: false })
      continue
    }
    if (stat.isDirectory()) {
      let validId = true
      try { assertValidTeamId(name) } catch { validId = false }
      if (!validId) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'orphan_directory', relativePath, reason: 'directory name is not a valid team id', ...usageOf(scan) })
        continue
      }
      let located: { dir: string; team: TeamState } | undefined
      try { located = await probeTeamAt(canonicalRoot, [name], name) } catch (error: unknown) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'orphan_directory', relativePath, reason: errorMessage(error), teamId: name, ...usageOf(scan) })
        continue
      }
      if (located === undefined) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'orphan_directory', relativePath, reason: 'directory has no readable team.json', teamId: name, ...usageOf(scan) })
        continue
      }
      seen.add(name)
      const scan = await safeScan(full, limits)
      await addTeam(name, 'live', full, located.team, scan)
      if (index.teams[name]?.state === 'purging') {
        orphans.push({ kind: 'dangling_record', relativePath: '.agent-teams/.lifecycle/records.json#' + name, reason: 'lifecycle journal says the team is purging but live team data still exists', teamId: name, bytes: 0, files: 0, directories: 0, truncated: false })
      }
      continue
    }
    orphans.push({ kind: 'orphan_file', relativePath, reason: 'unexpected top-level file at the state root', bytes: stat.isFile() ? stat.size : 0, files: stat.isFile() ? 1 : 0, directories: 0, truncated: false })
  }
  // Archived teams: <stateRoot>/archive/<teamId>/
  const archiveRoot = join(canonicalRoot, LIFECYCLE_ARCHIVE_DIR)
  try {
    const archiveStat = await lstat(archiveRoot)
    if (archiveStat.isSymbolicLink()) {
      orphans.push({ kind: 'unsafe_symlink', relativePath: '.agent-teams/archive', reason: 'archive container is a symbolic link or junction and was not followed', bytes: archiveStat.size, files: 0, directories: 0, truncated: false })
    } else if (!archiveStat.isDirectory()) {
      orphans.push({ kind: 'orphan_file', relativePath: '.agent-teams/archive', reason: 'archive path is not a directory', bytes: archiveStat.size, files: 1, directories: 0, truncated: false })
    } else {
      const archiveNames = (await readdir(archiveRoot)).sort()
      for (const name of archiveNames) {
        const full = join(archiveRoot, name)
        let stat
        try { stat = await lstat(full) } catch { continue }
        const relativePath = '.agent-teams/archive/' + name
        if (stat.isSymbolicLink()) {
          orphans.push({ kind: 'unsafe_symlink', relativePath, reason: 'symbolic link or junction in archive is reported, never followed', bytes: stat.size, files: 0, directories: 0, truncated: false })
          continue
        }
        if (!stat.isDirectory()) {
          orphans.push({ kind: 'orphan_file', relativePath, reason: 'unexpected file in archive directory', bytes: stat.size, files: 1, directories: 0, truncated: false })
          continue
        }
        if (name.startsWith('.')) {
          const scan = await scanTree(full, limits, true)
          orphans.push({ kind: 'orphan_directory', relativePath, reason: 'hidden archive residue (displaced previous archive that was not cleaned up)', ...usageOf(scan) })
          continue
        }
        let validId = true
        try { assertValidTeamId(name) } catch { validId = false }
        if (!validId) {
          const scan = await scanTree(full, limits, true)
          orphans.push({ kind: 'orphan_directory', relativePath, reason: 'archived directory name is not a valid team id', ...usageOf(scan) })
          continue
        }
        let located: { dir: string; team: TeamState } | undefined
        try { located = await probeTeamAt(archiveRoot, [name], name) } catch (error: unknown) {
          const scan = await scanTree(full, limits, true)
          orphans.push({ kind: 'orphan_directory', relativePath, reason: errorMessage(error), teamId: name, ...usageOf(scan) })
          continue
        }
        if (located === undefined) {
          const scan = await scanTree(full, limits, true)
          orphans.push({ kind: 'orphan_directory', relativePath, reason: 'archived directory has no readable team.json', teamId: name, ...usageOf(scan) })
          continue
        }
        seen.add(name)
        await addTeam(name, 'archived', full, located.team, await safeScan(full, limits))
      }
    }
  } catch (error: unknown) {
    if (error instanceof LifecycleError) throw error
    if (errnoOf(error) !== 'ENOENT') throw new LifecycleError('io_error', 'cannot inspect archive: ' + errorMessage(error))
  }
  // Trashed teams: <stateRoot>/.lifecycle/trash/<teamId>/
  const trashRoot = join(canonicalRoot, LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR)
  const trashDir = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_TRASH_DIR], true)
  if (trashDir.exists) {
    const trashNames = (await readdir(trashRoot)).sort()
    for (const name of trashNames) {
      if (name.startsWith('.')) continue
      const full = join(trashRoot, name)
      let stat
      try { stat = await lstat(full) } catch { continue }
      const relativePath = '.agent-teams/.lifecycle/trash/' + name
      if (stat.isSymbolicLink()) {
        orphans.push({ kind: 'unsafe_symlink', relativePath, reason: 'symbolic link or junction in trash is reported, never followed', bytes: stat.size, files: 0, directories: 0, truncated: false })
        continue
      }
      if (!stat.isDirectory()) {
        orphans.push({ kind: 'orphan_file', relativePath, reason: 'unexpected file in trash directory', bytes: stat.size, files: 1, directories: 0, truncated: false })
        continue
      }
      let validId = true
      try { assertValidTeamId(name) } catch { validId = false }
      if (!validId) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'orphan_directory', relativePath, reason: 'trashed directory name is not a valid team id', ...usageOf(scan) })
        continue
      }
      let located: { dir: string; team: TeamState } | undefined
      try { located = await probeTeamAt(trashRoot, [name], name) } catch (error: unknown) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'orphan_directory', relativePath, reason: errorMessage(error), teamId: name, ...usageOf(scan) })
        continue
      }
      if (located === undefined) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'orphan_directory', relativePath, reason: 'trashed directory has no readable team.json', teamId: name, ...usageOf(scan) })
        continue
      }
      seen.add(name)
      await addTeam(name, 'trash', full, located.team, await safeScan(full, limits))
      if (index.teams[name]?.state === 'purging') {
        orphans.push({ kind: 'dangling_record', relativePath: '.agent-teams/.lifecycle/records.json#' + name, reason: 'lifecycle journal says the team is purging but it is still present in trash', teamId: name, bytes: 0, files: 0, directories: 0, truncated: false })
      }
    }
  }
  // Purging teams and unreferenced purge staging residue.
  const purgingRoot = join(canonicalRoot, LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR)
  const referencedStaging = new Set<string>()
  const pendingRecords = Object.values(index.teams).filter((record) => record.state === 'purging' && record.purge !== undefined).sort((a, b) => a.teamId.localeCompare(b.teamId))
  for (const record of pendingRecords) {
    const pending = record.purge
    if (pending === undefined) continue
    referencedStaging.add(pending.stagingName)
    let scan: TreeScan | undefined
    try {
      if (STAGING_NAME_PATTERN.test(pending.stagingName)) {
        const staging = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR, pending.stagingName], true)
        if (staging.exists) scan = await safeScan(staging.path, limits)
      }
    } catch { scan = undefined }
    await addTeam(record.teamId, 'purging', join(purgingRoot, pending.stagingName), undefined, scan, pending)
  }
  const purgingDir = await resolveContained(canonicalRoot, [LIFECYCLE_DIR, LIFECYCLE_PURGING_DIR], true)
  if (purgingDir.exists) {
    const stagingNames = (await readdir(purgingRoot)).sort()
    for (const name of stagingNames) {
      if (referencedStaging.has(name)) continue
      const full = join(purgingRoot, name)
      let stat
      try { stat = await lstat(full) } catch { continue }
      const relativePath = '.agent-teams/.lifecycle/purging/' + name
      if (stat.isSymbolicLink()) {
        orphans.push({ kind: 'unsafe_symlink', relativePath, reason: 'symbolic link or junction in purge staging is reported, never followed', bytes: stat.size, files: 0, directories: 0, truncated: false })
        continue
      }
      if (stat.isDirectory()) {
        const scan = await scanTree(full, limits, true)
        orphans.push({ kind: 'unreferenced_purge_residue', relativePath, reason: 'purge staging directory is not referenced by any pending purge journal', ...usageOf(scan) })
      } else {
        orphans.push({ kind: 'orphan_file', relativePath, reason: 'unexpected file in purge staging', bytes: stat.size, files: 1, directories: 0, truncated: false })
      }
    }
  }
  // Journal records whose team data cannot be found anywhere.
  for (const record of Object.values(index.teams).sort((a, b) => a.teamId.localeCompare(b.teamId))) {
    if (record.state === 'purging') continue
    if (seen.has(record.teamId)) continue
    orphans.push({ kind: 'dangling_record', relativePath: '.agent-teams/.lifecycle/records.json#' + record.teamId, reason: 'lifecycle record says "' + record.state + '" but no team data exists at that location', teamId: record.teamId, bytes: 0, files: 0, directories: 0, truncated: false })
  }
  // Shared workspace state that is neither a team nor lifecycle metadata.
  for (const name of Array.from(SHARED_ROOT_NAMES).sort()) {
    const full = join(canonicalRoot, name)
    let stat
    try { stat = await lstat(full) } catch { continue }
    const relativePath = '.agent-teams/' + name
    if (stat.isSymbolicLink()) {
      orphans.push({ kind: 'unsafe_symlink', relativePath, reason: 'shared workspace entry is a symbolic link or junction and was not followed', bytes: stat.size, files: 0, directories: 0, truncated: false })
      continue
    }
    if (stat.isDirectory()) {
      const scan = await safeScan(full, limits)
      shared.push({ name, relativePath, ...(scan !== undefined ? usageOf(scan) : { bytes: 0, files: 0, directories: 0, truncated: false }) })
    } else if (stat.isFile()) {
      shared.push({ name, relativePath, bytes: stat.size, files: 1, directories: 0, truncated: false })
    }
  }
  teams.sort((a, b) => a.state.localeCompare(b.state) || a.teamId.localeCompare(b.teamId))
  let bytes = 0
  let files = 0
  let directories = 0
  let truncated = false
  for (const entry of [...teams, ...orphans, ...shared]) {
    bytes += entry.bytes; files += entry.files; directories += entry.directories
    if (entry.truncated) truncated = true
  }
  const metadataUsage: StorageUsage = { bytes: 0, files: 0, directories: 0, truncated: false }
  for (const name of [LIFECYCLE_INDEX_FILE, LIFECYCLE_AUDIT_FILE]) {
    const usage = await fileUsage(join(canonicalRoot, LIFECYCLE_DIR, name))
    metadataUsage.bytes += usage.bytes; metadataUsage.files += usage.files
  }
  const totals = {
    bytes, files, directories, teams: teams.length,
    liveTeams: teams.filter((team) => team.state === 'live').length,
    archivedTeams: teams.filter((team) => team.state === 'archived').length,
    trashTeams: teams.filter((team) => team.state === 'trash').length,
    purgingTeams: teams.filter((team) => team.state === 'purging').length,
    pinnedTeams: teams.filter((team) => team.pinned).length,
    orphans: orphans.length, truncated, metadataBytes: metadataUsage.bytes,
  }
  return {
    stateRoot: canonicalRoot, exists: true, generatedAt: at,
    retention: { retentionDays: retention.retentionDays, configured: retention.configured, ...(retention.updatedAt !== undefined ? { updatedAt: retention.updatedAt } : {}) },
    totals, teams, orphans, shared,
  }
}
