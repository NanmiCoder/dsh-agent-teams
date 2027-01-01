/**
 * Cross-process OS file locks for AgentTeams v0.5.
 *
 * Each named lock is an otherwise empty SQLite database file held inside
 * `BEGIN EXCLUSIVE`. SQLite's native OS VFS (LockFileEx on Windows, fcntl
 * byte-range locks on Unix) owns the lock, so the kernel releases it when the
 * holding process exits or is killed. The small owner JSON sidecar is only
 * diagnostic metadata for tokens and stale-owner reporting; it is never used
 * to decide whether a live lock may be stolen.
 *
 * Explicit limit: this serializes processes on one local host/filesystem using
 * the same local lock path. It is not a distributed lease and makes no claim
 * about NFS/SMB or about code that does not take the same named lock.
 * @module dsh-agent-teams/os-lock
 */
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const OS_LOCK_METADATA_VERSION = 1
export const OS_LOCK_SCHEMA = 'agent-teams-os-lock-owner'
export const OS_LOCK_LIMITATIONS: readonly string[] = Object.freeze([
  'Locks are exclusive only for participants that acquire the same resolved lock path on the same local host/filesystem.',
  'The kernel lock is released automatically when the holding process exits or crashes; the empty .sqlite file may remain and is not itself a held lock.',
  'The .owner.json sidecar is diagnostic metadata, not a lease: wall-clock age never authorizes stealing a live kernel lock.',
  'Locks are not reentrant within one process; a second acquisition waits until the first releases or times out.',
  'NFS/SMB, containers sharing a path, and non-cooperating writers are not claimed as safe. SQLite VFS support for the filesystem is the platform boundary.',
])

export type OsLockErrorCode =
  | 'OS_LOCK_INVALID_ARGUMENT'
  | 'OS_LOCK_IO'
  | 'OS_LOCK_TIMEOUT'
  | 'OS_LOCK_LOST'

export class OsLockError extends Error {
  override readonly name = 'OsLockError'
  readonly code: OsLockErrorCode
  readonly lockPath?: string
  readonly holder?: OsLockOwner
  constructor(code: OsLockErrorCode, message: string, details: { lockPath?: string; holder?: OsLockOwner; cause?: unknown } = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.code = code
    if (details.lockPath !== undefined) this.lockPath = details.lockPath
    if (details.holder !== undefined) this.holder = details.holder
  }
}

export interface OsLockOwner {
  readonly schema: typeof OS_LOCK_SCHEMA
  readonly version: typeof OS_LOCK_METADATA_VERSION
  readonly name: string
  /** Opaque 128-bit ownership token; release refuses a handle whose token is no longer current. */
  readonly token: string
  readonly pid: number
  readonly hostname: string
  readonly acquiredAt: string
  readonly acquiredAtMs: number
  readonly backend: 'sqlite-begin-exclusive'
}

export interface OsLockMetadataInspection {
  readonly state: 'missing' | 'valid' | 'corrupt'
  readonly owner?: OsLockOwner
  /** Present only for corrupt metadata; bounded, never contains unbounded file content. */
  readonly reason?: string
}

export interface OsLockOptions {
  /** Maximum time to wait for another process to release; 0 makes exactly one attempt. */
  acquireTimeoutMs?: number
  pollMinMs?: number
  pollMaxMs?: number
}

export interface OsLockHandle {
  readonly lockPath: string
  readonly metadataPath: string
  readonly name: string
  readonly token: string
  readonly owner: OsLockOwner
  readonly acquiredAtMs: number
  readonly waitedMs: number
  /** Present when acquisition found leftover owner metadata from a crashed or unclean prior holder and replaced it after taking the kernel lock. */
  readonly recoveredStaleOwner?: OsLockOwner
  /** True only while this handle has not released and the sidecar still carries its token. */
  isHeldByOwner(): boolean
  /** Release the kernel lock. Throws OS_LOCK_LOST when the metadata token is no longer ours, after still releasing our own kernel lock. Idempotent after a successful release. */
  release(): Promise<void>
  releaseSync(): void
}

function normalizeOptions(options: OsLockOptions): Required<OsLockOptions> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'OS lock options must be an object')
  for (const key of Object.keys(options)) {
    if (!['acquireTimeoutMs', 'pollMinMs', 'pollMaxMs'].includes(key)) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'Unsupported OS lock option: ' + key)
  }
  const numberField = (key: 'acquireTimeoutMs' | 'pollMinMs' | 'pollMaxMs', min: number, max: number, fallback: number): number => {
    const value = options[key] ?? fallback
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'OS lock option ' + key + ' must be an integer from ' + min + ' through ' + max)
    return value
  }
  const acquireTimeoutMs = numberField('acquireTimeoutMs', 0, 300_000, 5_000)
  const pollMinMs = numberField('pollMinMs', 1, 1_000, 3)
  const pollMaxMs = numberField('pollMaxMs', pollMinMs, 2_000, 15)
  return { acquireTimeoutMs, pollMinMs, pollMaxMs }
}

function sleepSync(ms: number): void {
  // Short bounded waits only. The lock itself is held by the OS-backed SQLite connection, not by this sleep.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.min(ms, 50)))
}

function parseOwner(raw: string, expectedName: string): OsLockOwner | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const o = parsed as Record<string, unknown>
  if (o.schema !== OS_LOCK_SCHEMA || o.version !== OS_LOCK_METADATA_VERSION || o.backend !== 'sqlite-begin-exclusive') return undefined
  if (typeof o.name !== 'string' || o.name !== expectedName || o.name.length === 0 || o.name.length > 512) return undefined
  if (typeof o.token !== 'string' || !/^[0-9a-f]{32}$/.test(o.token)) return undefined
  if (typeof o.pid !== 'number' || !Number.isSafeInteger(o.pid) || o.pid <= 0) return undefined
  if (typeof o.hostname !== 'string' || o.hostname.length === 0 || o.hostname.length > 255) return undefined
  if (typeof o.acquiredAtMs !== 'number' || !Number.isFinite(o.acquiredAtMs) || typeof o.acquiredAt !== 'string' || o.acquiredAt.length > 64) return undefined
  return Object.freeze({ schema: OS_LOCK_SCHEMA, version: OS_LOCK_METADATA_VERSION, name: o.name, token: o.token, pid: o.pid, hostname: o.hostname, acquiredAt: o.acquiredAt, acquiredAtMs: o.acquiredAtMs, backend: 'sqlite-begin-exclusive' as const })
}

/** Read the diagnostic owner sidecar. Never proves the kernel lock is held or free. */
export function inspectOsLockMetadata(lockPath: string): OsLockMetadataInspection {
  const metadataPath = metadataPathFor(lockPath)
  let raw: string
  try { raw = readFileSync(metadataPath, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' }
    return { state: 'corrupt', reason: 'unreadable owner metadata: ' + (error instanceof Error ? error.message : String(error)).slice(0, 200) }
  }
  const owner = parseOwner(raw, lockNameFor(lockPath))
  if (owner === undefined) return { state: 'corrupt', reason: 'owner metadata failed schema or token validation' }
  return { state: 'valid', owner }
}

/** Resolve a named lock under a directory. Names allow letters, digits, dot, underscore, dash and colon. */
export function osLockPathFor(lockDir: string, name: string): string {
  if (typeof lockDir !== 'string' || lockDir.length === 0 || lockDir.includes('\0')) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'OS lock directory must be a non-empty path without NUL')
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(name)) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'OS lock name must be 1-128 characters of letters, digits, dot, underscore, dash or colon')
  return resolve(lockDir, name + '.lock.sqlite')
}

function resolveLockPath(lockPath: string): string {
  if (typeof lockPath !== 'string' || lockPath.length === 0 || lockPath.includes('\0')) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'OS lock path must be a non-empty path without NUL')
  return resolve(lockPath)
}

function lockNameFor(lockPath: string): string {
  return basename(lockPath).replace(/\.lock\.sqlite$/, '')
}

function metadataPathFor(lockPath: string): string {
  return resolve(lockPath) + '.owner.json'
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { errcode?: unknown; code?: unknown; message?: unknown }
  if (e.errcode === 5 || e.errcode === 6) return true
  return typeof e.message === 'string' && /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(e.message)
}

function writeOwnerMetadata(metadataPath: string, owner: OsLockOwner): void {
  const temporary = metadataPath + '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex')
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(owner) + '\n', 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, metadataPath)
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* preserve original failure */ } }
    try { rmSync(temporary, { force: true }) } catch { /* best effort cleanup */ }
    throw error
  }
}

/**
 * Acquire an exclusive cross-process OS lock. Contention is bounded by
 * acquireTimeoutMs. A crashed owner's kernel lock is already gone; its
 * leftover metadata is reported in recoveredStaleOwner and replaced only
 * after this process owns the kernel lock.
 */
export async function acquireOsLock(lockPath: string, options: OsLockOptions = {}): Promise<OsLockHandle> {
  const resolved = resolveLockPath(lockPath)
  const policy = normalizeOptions(options)
  const name = lockNameFor(resolved)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(name)) throw new OsLockError('OS_LOCK_INVALID_ARGUMENT', 'OS lock file name stem must be 1-128 characters of letters, digits, dot, underscore, dash or colon', { lockPath: resolved })
  const metadataPath = metadataPathFor(resolved)
  try { mkdirSync(dirname(resolved), { recursive: true }) } catch (error) {
    throw new OsLockError('OS_LOCK_IO', 'Unable to create OS lock directory for ' + resolved + ': ' + (error instanceof Error ? error.message : String(error)), { lockPath: resolved, cause: error })
  }
  const started = Date.now()
  const deadline = started + policy.acquireTimeoutMs
  let attempts = 0
  for (;;) {
    attempts += 1
    let db: DatabaseSync | undefined
    let acquired = false
    let failure: unknown
    try {
      db = new DatabaseSync(resolved)
      db.exec('PRAGMA busy_timeout = 0')
      db.exec('BEGIN EXCLUSIVE')
      acquired = true
    } catch (error) {
      failure = error
      if (db !== undefined) { try { db.close() } catch { /* opening failed; nothing to keep */ } }
      db = undefined
    }
    if (acquired && db !== undefined) {
      // We own the kernel lock. Any metadata present now belongs to a prior holder that crashed or exited uncleanly.
      const previous = inspectOsLockMetadata(resolved)
      const token = randomBytes(16).toString('hex')
      const acquiredAtMs = Date.now()
      const owner: OsLockOwner = Object.freeze({
        schema: OS_LOCK_SCHEMA, version: OS_LOCK_METADATA_VERSION, name, token, pid: process.pid, hostname: hostname(),
        acquiredAt: new Date(acquiredAtMs).toISOString(), acquiredAtMs, backend: 'sqlite-begin-exclusive',
      })
      try {
        writeOwnerMetadata(metadataPath, owner)
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* preserve metadata failure */ }
        try { db.close() } catch { /* preserve metadata failure */ }
        throw new OsLockError('OS_LOCK_IO', 'Unable to write OS lock owner metadata for ' + resolved + ': ' + (error instanceof Error ? error.message : String(error)), { lockPath: resolved, cause: error })
      }
      let released = false
      const releaseSync = (): void => {
        if (released) return
        released = true
        let lost = false
        let current: OsLockOwner | undefined
        try {
          const inspection = inspectOsLockMetadata(resolved)
          current = inspection.owner
          if (inspection.state !== 'valid' || current?.token !== token) lost = true
          // Unlink our metadata BEFORE releasing the kernel lock so a successor cannot have its fresh metadata removed.
          if (!lost) {
            try { rmSync(metadataPath, { force: true }) } catch { lost = true }
          }
        } finally {
          try { db.exec('ROLLBACK') } catch { /* closing below also releases the SQLite lock */ }
          try { db.close() } catch { /* kernel lock is released on close or process exit */ }
        }
        if (lost) throw new OsLockError('OS_LOCK_LOST', 'OS lock ownership metadata for ' + resolved + ' no longer carries this handle token; this handle kernel lock was released', { lockPath: resolved, ...(current !== undefined ? { holder: current } : {}) })
      }
      const handle: OsLockHandle = {
        lockPath: resolved, metadataPath, name, token, owner, acquiredAtMs, waitedMs: acquiredAtMs - started,
        ...(previous.state !== 'missing' && previous.owner !== undefined ? { recoveredStaleOwner: previous.owner } : {}),
        isHeldByOwner(): boolean {
          if (released) return false
          const inspection = inspectOsLockMetadata(resolved)
          return inspection.state === 'valid' && inspection.owner?.token === token
        },
        async release(): Promise<void> { releaseSync() },
        releaseSync,
      }
      return handle
    }
    if (!isBusyError(failure)) {
      throw new OsLockError('OS_LOCK_IO', 'Unable to open or exclusively lock ' + resolved + ': ' + (failure instanceof Error ? failure.message : String(failure)), { lockPath: resolved, ...(failure !== undefined ? { cause: failure } : {}) })
    }
    const elapsed = Date.now() - started
    if (elapsed >= policy.acquireTimeoutMs) {
      const inspection = inspectOsLockMetadata(resolved)
      throw new OsLockError('OS_LOCK_TIMEOUT', 'Timed out after ' + elapsed + 'ms waiting for OS lock ' + resolved + (inspection.state === 'valid' && inspection.owner !== undefined ? ' (last recorded owner pid ' + inspection.owner.pid + ' on ' + inspection.owner.hostname + ')' : ''), { lockPath: resolved, ...(inspection.state === 'valid' && inspection.owner !== undefined ? { holder: inspection.owner } : {}) })
    }
    const cap = Math.min(policy.pollMaxMs, policy.pollMinMs * (2 ** Math.min(attempts - 1, 6)))
    const delay = Math.max(1, Math.min(remainingBudget(deadline), Math.max(policy.pollMinMs, Math.floor(cap * (0.5 + Math.random() * 0.5)))))
    sleepSync(delay)
  }
}

function remainingBudget(deadline: number): number {
  return Math.max(1, deadline - Date.now())
}
