/**
 * Crash-safe transactional durable state for AgentTeams v0.5.
 *
 * Backend: Node's built-in SQLite (node:sqlite) in WAL mode with
 * synchronous=FULL. Every logical commit is one SQLite transaction and also
 * carries an application SHA-256 commit-chain checksum plus a SHA-256 checksum
 * per record. Reads verify checksums and fail closed on mismatch. SQLite
 * recovers committed WAL frames and discards an incomplete/torn WAL tail on
 * open; an interrupted commit is either fully visible or not visible at all.
 * A separate atomically replaced <db>.anchor.json records the latest committed
 * head. Because the anchor lives outside the WAL, recovery to an older prefix
 * after damage to previously anchored frames is detected (anchor_ahead) and
 * reads fail closed instead of silently presenting stale state. A crash after
 * COMMIT but before the anchor rename leaves the database ahead of an ancestor
 * anchor, which is verified against the commit chain and reconciled on reopen.
 *
 * Honest boundary: checksums and the local anchor detect accidental corruption,
 * not an attacker who can rewrite data, checksums and the anchor together.
 * Externalize the head digest for that threat. This store replaces no existing
 * product state automatically; callers choose it through the migration adapter
 * or transaction API.
 * @module dsh-agent-teams/durable-state
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DURABLE_STATE_SCHEMA = 'agent-teams-durable-state'
export const DURABLE_STATE_SCHEMA_VERSION = 1
export const DURABLE_STATE_FILE = 'durable-state.sqlite'
export const DURABLE_GENESIS_CHECKSUM = '0'.repeat(64)
export const DURABLE_STATE_FORMAT = 'agent-teams-durable-state@1'
export const DURABLE_ANCHOR_SCHEMA = 'agent-teams-durable-anchor'
export const DURABLE_ANCHOR_VERSION = 1
export const DURABLE_ANCHOR_FILE_SUFFIX = '.anchor.json'
export const DURABLE_STATE_LIMITATIONS: readonly string[] = Object.freeze([
  'Transactions are synchronous on one connection; do not call store.transact from inside another transaction on the same store.',
  'Application checksums and the local anchor are unkeyed: they detect accidental corruption, not a privileged writer who recomputes values, checksums and the anchor together. Export and externalize the head checksum for that threat.',
  'SQLite WAL preserves committed transactions and ignores an incomplete or torn trailing frame. The separate committed-history anchor (<database>.anchor.json) makes loss or rollback of previously anchored commits fail integrityCheck() and reads. The anchor is updated after COMMIT, so a crash in that small window leaves the database ahead of the anchor and the newer commit is accepted on reopen; a lost tail at or before the anchored head is detected, not silently recovered.',
  'The anchor is a local corruption witness, not a backup or a second replica. Deleting it re-establishes it from the stored database head. Copy or restore the database, WAL and anchor as one unit; restoring an older database with a newer anchor fails closed until an operator resolves the mismatch.',
  'WAL mode requires a local filesystem supported by SQLite shared-memory locking; do not place the database on NFS/SMB.',
  'The legacy importer copies v0.4.2 team.json and a valid recovery-checkpoint.json into the durable store; it does not rewrite the legacy files or claim to make existing legacy readers use SQLite.',
])

export type DurableStateErrorCode =
  | 'DURABLE_INVALID_ARGUMENT'
  | 'DURABLE_OPEN_FAILED'
  | 'DURABLE_IO'
  | 'DURABLE_BUSY'
  | 'DURABLE_SCHEMA_UNSUPPORTED'
  | 'DURABLE_CHECKSUM_MISMATCH'
  | 'DURABLE_RECORD_EXISTS'
  | 'DURABLE_REVISION_CONFLICT'
  | 'DURABLE_STORE_CLOSED'
  | 'DURABLE_CORRUPT'
  | 'DURABLE_MIGRATION_SOURCE_MISSING'
  | 'DURABLE_MIGRATION_SOURCE_INVALID'

export class DurableStateError extends Error {
  override readonly name = 'DurableStateError'
  readonly code: DurableStateErrorCode
  constructor(code: DurableStateErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.code = code
  }
}

export type DurableJsonValue = null | boolean | number | string | DurableJsonValue[] | { [key: string]: DurableJsonValue }

export interface DurableRecord<T = unknown> {
  readonly namespace: string
  readonly key: string
  /** Monotonic per-key revision. Deletes leave tombstones, so a recreated key never reuses an old revision. */
  readonly revision: number
  readonly value: T
  readonly checksum: string
  readonly updatedAt: number
}

export interface DurableMutation {
  readonly namespace: string
  readonly key: string
  readonly operation: 'put' | 'delete'
  readonly revision: number
  readonly checksum: string | null
}

export interface DurableCommit {
  readonly seq: number
  readonly prevChecksum: string
  readonly checksum: string
  readonly actor: string
  readonly createdAt: number
  readonly mutations: readonly DurableMutation[]
}

export interface DurableHead {
  readonly seq: number
  readonly checksum: string
}

export interface DurableIntegrityIssue {
  readonly code: string
  readonly detail: string
  readonly namespace?: string
  readonly key?: string
  readonly seq?: number
}

export interface DurableIntegrityReport {
  readonly ok: boolean
  readonly schemaVersion: number
  readonly sqliteVersion: string
  readonly records: number
  readonly commits: number
  readonly head: DurableHead | null
  readonly issues: readonly DurableIntegrityIssue[]
  readonly note: string
}

export interface DurableWalCheckpoint {
  readonly mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'
  readonly busy: number
  readonly log: number
  readonly checkpointed: number
}

export interface DurableRecoveryReport {
  readonly ok: boolean
  readonly integrity: DurableIntegrityReport
  readonly checkpoint?: DurableWalCheckpoint
  readonly checkpointError?: string
  readonly note: string
}

export interface DurableTransactionOptions {
  /** Fixed commit/write timestamp; defaults to Date.now(). */
  now?: number
  /** Diagnostic hook invoked after SQL changes are applied inside the open transaction and before the commit row/COMMIT. Throwing rolls everything back. */
  beforeCommit?: () => void
}

export interface DurableTransaction {
  get<T = unknown>(namespace: string, key: string): DurableRecord<T> | undefined
  list<T = unknown>(namespace: string, prefix?: string): DurableRecord<T>[]
  /** Unconditional upsert; revision increments from the latest record or tombstone. */
  put<T>(namespace: string, key: string, value: T): DurableRecord<T>
  /** Create only when no active record exists (a tombstone is not active). */
  create<T>(namespace: string, key: string, value: T): DurableRecord<T>
  /** expectedRevision=null means create only; a number must equal the active record revision. */
  compareAndSwap<T>(namespace: string, key: string, expectedRevision: number | null, value: T): DurableRecord<T>
  /** Delete an active record. With expectedRevision, mismatch (including missing) throws conflict. Returns whether an active record was deleted. */
  delete(namespace: string, key: string, expectedRevision?: number): boolean
}

export interface OpenDurableStateOptions {
  /** Bound for SQLite's in-process busy wait on BEGIN/COMMIT. */
  busyTimeoutMs?: number
}

interface DurableAnchorFile extends DurableHead {
  schema: typeof DURABLE_ANCHOR_SCHEMA
  version: typeof DURABLE_ANCHOR_VERSION
  format: typeof DURABLE_STATE_FORMAT
}

const NULL_CHAR = String.fromCharCode(0)
const RECORD_DOMAIN = 'agent-teams-durable-record:v1'
const COMMIT_DOMAIN = 'agent-teams-durable-commit:v1'
const MAX_NAMESPACE_LENGTH = 128
const MAX_KEY_LENGTH = 512
const MAX_ACTOR_LENGTH = 128
const MAX_VALUE_CHARS = 16 * 1024 * 1024
const MAX_CANONICAL_DEPTH = 64

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Deterministic JSON with recursively sorted object keys. Rejects non-JSON
 * values instead of silently dropping undefined, coercing NaN or calling toJSON.
 */
export function durableCanonicalJson(value: unknown): string {
  const ancestors = new Set<object>()
  const encode = (input: unknown, depth: number): string => {
    if (depth > MAX_CANONICAL_DEPTH) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'JSON value exceeds maximum nesting depth ' + MAX_CANONICAL_DEPTH)
    if (input === null) return 'null'
    switch (typeof input) {
      case 'string': return JSON.stringify(input)
      case 'boolean': return input ? 'true' : 'false'
      case 'number': {
        if (!Number.isFinite(input)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable JSON numbers must be finite')
        return JSON.stringify(input)
      }
      case 'object': break
      default: throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Unsupported durable JSON value type: ' + typeof input)
    }
    const object = input as object
    if (ancestors.has(object)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable JSON value contains a cycle')
    ancestors.add(object)
    try {
      if (Array.isArray(object)) {
        const parts: string[] = []
        for (let i = 0; i < object.length; i += 1) {
          if (!(i in object)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable JSON arrays must not be sparse')
          parts.push(encode(object[i], depth + 1))
        }
        return '[' + parts.join(',') + ']'
      }
      const prototype: unknown = Object.getPrototypeOf(object)
      if (prototype !== Object.prototype && prototype !== null) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable JSON accepts only plain objects and arrays, not class instances')
      const record = object as Record<string, unknown>
      const parts: string[] = []
      for (const key of Object.keys(record).sort()) {
        const item = record[key]
        if (item === undefined) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable JSON objects must not contain undefined properties')
        parts.push(JSON.stringify(key) + ':' + encode(item, depth + 1))
      }
      return '{' + parts.join(',') + '}'
    } finally {
      ancestors.delete(object)
    }
  }
  return encode(value, 0)
}

function recordChecksum(namespace: string, key: string, revision: number, valueJson: string): string {
  return sha256([RECORD_DOMAIN, namespace, key, String(revision), valueJson].join(NULL_CHAR))
}

function commitChecksum(seq: number, prevChecksum: string, actor: string, createdAt: number, mutations: readonly DurableMutation[]): string {
  return sha256(COMMIT_DOMAIN + NULL_CHAR + durableCanonicalJson({ seq, prevChecksum, actor, createdAt, mutations }))
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validateNamespace(namespace: unknown): asserts namespace is string {
  if (typeof namespace !== 'string' || namespace.length === 0 || namespace.length > MAX_NAMESPACE_LENGTH || hasControl(namespace)) {
    throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable namespace must be a non-empty single-line string of at most ' + MAX_NAMESPACE_LENGTH + ' characters')
  }
}

function validateKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || hasControl(key)) {
    throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable key must be a non-empty single-line string of at most ' + MAX_KEY_LENGTH + ' characters')
  }
}

function validateActor(actor: unknown): asserts actor is string {
  if (typeof actor !== 'string' || actor.length === 0 || actor.length > MAX_ACTOR_LENGTH || hasControl(actor)) {
    throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable transaction actor must be a non-empty single-line string of at most ' + MAX_ACTOR_LENGTH + ' characters')
  }
}

function validateTimestamp(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable timestamp must be a non-negative safe integer')
}

function validatePrefix(prefix: unknown): asserts prefix is string | undefined {
  if (prefix === undefined) return
  if (typeof prefix !== 'string' || prefix.length > MAX_KEY_LENGTH || hasControl(prefix)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable key prefix must be a single-line string of at most ' + MAX_KEY_LENGTH + ' characters')
}

function serializeValue(value: unknown): string {
  const json = durableCanonicalJson(value)
  if (json.length > MAX_VALUE_CHARS) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable value exceeds ' + MAX_VALUE_CHARS + ' canonical JSON characters')
  return json
}

function isBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { errcode?: unknown; message?: unknown }
  if (e.errcode === 5 || e.errcode === 6) return true
  return typeof e.message === 'string' && /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(e.message)
}

function isSqliteError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ERR_SQLITE_ERROR'
}

function mapSqliteError(error: unknown, action: string): DurableStateError {
  if (error instanceof DurableStateError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (isBusyError(error)) return new DurableStateError('DURABLE_BUSY', 'Durable store was busy during ' + action + ': ' + message, { cause: error })
  return new DurableStateError('DURABLE_IO', 'SQLite failure during ' + action + ': ' + message, { cause: error })
}

interface RawRecordRow {
  namespace: string
  record_key: string
  revision: number
  checksum: string | null
  value: string | null
  updated_at: number
  deleted: number
}

function readRawRow(db: DatabaseSync, namespace: string, key: string): RawRecordRow | undefined {
  const row = db.prepare('SELECT namespace, record_key, revision, checksum, value, updated_at, deleted FROM durable_records WHERE namespace = ? AND record_key = ?').get(namespace, key)
  return row === undefined ? undefined : row as unknown as RawRecordRow
}

function decodeActiveRow<T>(row: RawRecordRow): DurableRecord<T> {
  if (row.deleted !== 0 || typeof row.value !== 'string' || typeof row.checksum !== 'string') throw new DurableStateError('DURABLE_CORRUPT', 'Durable record ' + row.namespace + '/' + row.record_key + ' has an invalid active row layout')
  if (!Number.isSafeInteger(row.revision) || row.revision < 1 || !Number.isSafeInteger(row.updated_at)) throw new DurableStateError('DURABLE_CORRUPT', 'Durable record ' + row.namespace + '/' + row.record_key + ' has an invalid revision or timestamp')
  const expected = recordChecksum(row.namespace, row.record_key, row.revision, row.value)
  if (row.checksum !== expected) throw new DurableStateError('DURABLE_CHECKSUM_MISMATCH', 'Durable record checksum mismatch for ' + row.namespace + '/' + row.record_key + ' revision ' + row.revision)
  let value: unknown
  try { value = JSON.parse(row.value) } catch (error) { throw new DurableStateError('DURABLE_CORRUPT', 'Durable record ' + row.namespace + '/' + row.record_key + ' contains invalid JSON', { cause: error }) }
  return Object.freeze({ namespace: row.namespace, key: row.record_key, revision: row.revision, value: value as T, checksum: row.checksum, updatedAt: row.updated_at })
}

function parseHead(raw: unknown): DurableHead {
  if (typeof raw !== 'string') throw new DurableStateError('DURABLE_CORRUPT', 'Durable commit head is missing')
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch (error) { throw new DurableStateError('DURABLE_CORRUPT', 'Durable commit head is not valid JSON', { cause: error }) }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new DurableStateError('DURABLE_CORRUPT', 'Durable commit head is not an object')
  const head = parsed as Record<string, unknown>
  if (typeof head.seq !== 'number' || !Number.isSafeInteger(head.seq) || head.seq < 0 || typeof head.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(head.checksum)) throw new DurableStateError('DURABLE_CORRUPT', 'Durable commit head has an invalid shape')
  return Object.freeze({ seq: head.seq, checksum: head.checksum })
}

function readHead(db: DatabaseSync): DurableHead {
  const row = db.prepare("SELECT value FROM durable_meta WHERE key = 'commit_head'").get() as { value?: unknown } | undefined
  return parseHead(row?.value)
}

/** Path of the committed-history anchor that accompanies a durable state file. */
export function durableAnchorPathFor(stateFile: string): string {
  if (typeof stateFile !== 'string' || stateFile.length === 0 || stateFile.includes(NULL_CHAR) || stateFile === ':memory:') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable state requires a non-empty filesystem path without NUL (in-memory databases are not durable)')
  return resolve(stateFile) + DURABLE_ANCHOR_FILE_SUFFIX
}

function anchorError(error: unknown): DurableStateError {
  if (error instanceof DurableStateError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new DurableStateError('DURABLE_IO', 'Unable to persist the durable committed-history anchor: ' + message, { cause: error })
}

/**
 * Atomically publish the last known committed head outside SQLite's WAL. The
 * file is fsynced under a unique temporary name and renamed over the anchor, so
 * a reader sees either the previous or the next complete JSON document.
 */
function writeAnchorFile(stateFile: string, head: DurableHead): void {
  const anchorPath = durableAnchorPathFor(stateFile)
  const value: DurableAnchorFile = { schema: DURABLE_ANCHOR_SCHEMA, version: DURABLE_ANCHOR_VERSION, format: DURABLE_STATE_FORMAT, seq: head.seq, checksum: head.checksum }
  const bytes = Buffer.from(JSON.stringify(value) + '\n', 'utf8')
  const temporary = anchorPath + '.' + String(process.pid) + '.' + randomBytes(8).toString('hex') + '.tmp'
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'wx', 0o600)
    let written = 0
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written, written)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, anchorPath)
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* preserve write failure */ } }
    try { rmSync(temporary, { force: true }) } catch { /* preserve write failure */ }
    throw anchorError(error)
  }
}

type AnchorReadResult = { kind: 'absent' } | { kind: 'corrupt'; detail: string } | { kind: 'valid'; anchor: DurableHead }

function readAnchorFile(stateFile: string): AnchorReadResult {
  const anchorPath = durableAnchorPathFor(stateFile)
  let text: string
  try {
    text = readFileSync(anchorPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'absent' }
    return { kind: 'corrupt', detail: 'anchor file is unreadable: ' + (error instanceof Error ? error.message : String(error)) }
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return { kind: 'corrupt', detail: 'anchor file is not valid JSON' } }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { kind: 'corrupt', detail: 'anchor file is not a JSON object' }
  const candidate = parsed as Record<string, unknown>
  const keys = Object.keys(candidate).sort()
  const expectedKeys = ['checksum', 'format', 'schema', 'seq', 'version']
  if (candidate.schema !== DURABLE_ANCHOR_SCHEMA || candidate.version !== DURABLE_ANCHOR_VERSION || candidate.format !== DURABLE_STATE_FORMAT || typeof candidate.seq !== 'number' || !Number.isSafeInteger(candidate.seq) || candidate.seq < 0 || typeof candidate.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(candidate.checksum) || keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    return { kind: 'corrupt', detail: 'anchor file does not match the ' + DURABLE_ANCHOR_SCHEMA + ' v' + String(DURABLE_ANCHOR_VERSION) + ' shape' }
  }
  return { kind: 'valid', anchor: Object.freeze({ seq: candidate.seq, checksum: candidate.checksum }) }
}

function writePutRow(db: DatabaseSync, namespace: string, key: string, current: RawRecordRow | undefined, value: unknown, now: number): DurableRecord<unknown> {
  const valueJson = serializeValue(value)
  const revision = (current === undefined ? 0 : current.revision) + 1
  if (!Number.isSafeInteger(revision)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable record revision would exceed safe integer range')
  const checksum = recordChecksum(namespace, key, revision, valueJson)
  db.prepare('INSERT INTO durable_records (namespace, record_key, revision, checksum, value, updated_at, deleted) VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT(namespace, record_key) DO UPDATE SET revision = excluded.revision, checksum = excluded.checksum, value = excluded.value, updated_at = excluded.updated_at, deleted = 0').run(namespace, key, revision, checksum, valueJson, now)
  return Object.freeze({ namespace, key, revision, value: JSON.parse(valueJson) as unknown, checksum, updatedAt: now })
}

function mutationId(namespace: string, key: string): string { return namespace + NULL_CHAR + key }

class DurableTransactionImpl implements DurableTransaction {
  private readonly db: DatabaseSync
  private readonly now: number
  private readonly mutations = new Map<string, DurableMutation>()
  private finished = false

  constructor(db: DatabaseSync, now: number) {
    this.db = db
    this.now = now
  }

  private assertActive(): void {
    if (this.finished) throw new DurableStateError('DURABLE_STORE_CLOSED', 'Durable transaction handle is no longer active')
  }

  get<T = unknown>(namespace: string, key: string): DurableRecord<T> | undefined {
    this.assertActive()
    validateNamespace(namespace)
    validateKey(key)
    const row = readRawRow(this.db, namespace, key)
    if (row === undefined || row.deleted === 1) return undefined
    return decodeActiveRow<T>(row)
  }

  list<T = unknown>(namespace: string, prefix?: string): DurableRecord<T>[] {
    this.assertActive()
    validateNamespace(namespace)
    validatePrefix(prefix)
    const rows = this.db.prepare('SELECT namespace, record_key, revision, checksum, value, updated_at, deleted FROM durable_records WHERE namespace = ? AND deleted = 0 ORDER BY record_key').all(namespace) as unknown as RawRecordRow[]
    const out: DurableRecord<T>[] = []
    for (const row of rows) {
      if (prefix !== undefined && !row.record_key.startsWith(prefix)) continue
      out.push(decodeActiveRow<T>(row))
    }
    return out
  }

  put<T>(namespace: string, key: string, value: T): DurableRecord<T> {
    this.assertActive()
    validateNamespace(namespace)
    validateKey(key)
    const current = readRawRow(this.db, namespace, key)
    const record = writePutRow(this.db, namespace, key, current, value, this.now)
    this.mutations.set(mutationId(namespace, key), Object.freeze({ namespace, key, operation: 'put', revision: record.revision, checksum: record.checksum }))
    return record as DurableRecord<T>
  }

  create<T>(namespace: string, key: string, value: T): DurableRecord<T> {
    this.assertActive()
    validateNamespace(namespace)
    validateKey(key)
    const current = readRawRow(this.db, namespace, key)
    if (current !== undefined && current.deleted === 0) throw new DurableStateError('DURABLE_RECORD_EXISTS', 'Durable record already exists: ' + namespace + '/' + key)
    const record = writePutRow(this.db, namespace, key, current, value, this.now)
    this.mutations.set(mutationId(namespace, key), Object.freeze({ namespace, key, operation: 'put', revision: record.revision, checksum: record.checksum }))
    return record as DurableRecord<T>
  }

  compareAndSwap<T>(namespace: string, key: string, expectedRevision: number | null, value: T): DurableRecord<T> {
    this.assertActive()
    validateNamespace(namespace)
    validateKey(key)
    if (expectedRevision !== null && (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'expectedRevision must be null or a positive safe integer')
    const current = readRawRow(this.db, namespace, key)
    const active = current !== undefined && current.deleted === 0 ? current : undefined
    if (expectedRevision === null) {
      if (active !== undefined) throw new DurableStateError('DURABLE_REVISION_CONFLICT', 'Durable record already exists at revision ' + active.revision + ': ' + namespace + '/' + key)
    } else if (active === undefined || active.revision !== expectedRevision) {
      throw new DurableStateError('DURABLE_REVISION_CONFLICT', 'Durable revision conflict for ' + namespace + '/' + key + ': expected ' + expectedRevision + ', current ' + (active === undefined ? 'missing' : String(active.revision)))
    }
    const record = writePutRow(this.db, namespace, key, current, value, this.now)
    this.mutations.set(mutationId(namespace, key), Object.freeze({ namespace, key, operation: 'put', revision: record.revision, checksum: record.checksum }))
    return record as DurableRecord<T>
  }

  delete(namespace: string, key: string, expectedRevision?: number): boolean {
    this.assertActive()
    validateNamespace(namespace)
    validateKey(key)
    if (expectedRevision !== undefined && (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'expectedRevision must be a positive safe integer when provided')
    const current = readRawRow(this.db, namespace, key)
    const active = current !== undefined && current.deleted === 0 ? current : undefined
    if (expectedRevision !== undefined && (active === undefined || active.revision !== expectedRevision)) {
      throw new DurableStateError('DURABLE_REVISION_CONFLICT', 'Durable revision conflict deleting ' + namespace + '/' + key + ': expected ' + expectedRevision + ', current ' + (active === undefined ? 'missing' : String(active.revision)))
    }
    if (active === undefined) return false
    const revision = active.revision + 1
    if (!Number.isSafeInteger(revision)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable record revision would exceed safe integer range')
    const info = this.db.prepare('UPDATE durable_records SET revision = ?, checksum = NULL, value = NULL, updated_at = ?, deleted = 1 WHERE namespace = ? AND record_key = ? AND deleted = 0').run(revision, this.now, namespace, key)
    if (Number(info.changes) !== 1) throw new DurableStateError('DURABLE_IO', 'Durable delete did not affect exactly one active record: ' + namespace + '/' + key)
    this.mutations.set(mutationId(namespace, key), Object.freeze({ namespace, key, operation: 'delete', revision, checksum: null }))
    return true
  }

  /** @internal */
  mutationList(): readonly DurableMutation[] {
    return [...this.mutations.values()].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key))
  }

  /** @internal */
  finish(): void { this.finished = true }
}

/**
 * Open (creating if absent) the crash-safe durable state store at a file path.
 * WAL mode and synchronous=FULL are enforced on every open.
 */
export class DurableStateStore {
  readonly file: string
  private readonly db: DatabaseSync
  private closed = false
  private inTransaction = false
  private anchorSuspect: DurableIntegrityIssue | undefined

  constructor(file: string, options: OpenDurableStateOptions = {}) {
    if (typeof file !== 'string' || file.length === 0 || file.includes(NULL_CHAR) || file === ':memory:') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable state requires a non-empty filesystem path without NUL (in-memory databases are not durable)')
    if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable open options must be an object')
    for (const key of Object.keys(options)) if (key !== 'busyTimeoutMs') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Unsupported durable open option: ' + key)
    const busyTimeoutMs = options.busyTimeoutMs ?? 5_000
    if (typeof busyTimeoutMs !== 'number' || !Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 300_000) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'busyTimeoutMs must be an integer from 0 through 300000')
    this.file = resolve(file)
    try { mkdirSync(dirname(this.file), { recursive: true }) } catch (error) { throw new DurableStateError('DURABLE_OPEN_FAILED', 'Unable to create durable state directory: ' + (error instanceof Error ? error.message : String(error)), { cause: error }) }
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(this.file)
      db.exec('PRAGMA busy_timeout = ' + String(busyTimeoutMs))
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = FULL')
      db.exec('PRAGMA foreign_keys = ON')
      this.initializeSchema(db)
    } catch (error) {
      if (db !== undefined) { try { db.close() } catch { /* preserve open failure */ } }
      if (error instanceof DurableStateError) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (isBusyError(error)) throw new DurableStateError('DURABLE_BUSY', 'Durable store is busy opening: ' + message, { cause: error })
      throw new DurableStateError('DURABLE_OPEN_FAILED', 'Unable to open durable state at ' + this.file + ': ' + message, { cause: error })
    }
    this.db = db
  }

  private initializeSchema(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
      const version = Number(row?.user_version ?? 0)
      if (version === 0) {
        db.exec(`CREATE TABLE IF NOT EXISTS durable_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS durable_records (
          namespace TEXT NOT NULL,
          record_key TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          checksum TEXT,
          value TEXT,
          updated_at INTEGER NOT NULL,
          deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
          PRIMARY KEY (namespace, record_key),
          CHECK ((deleted = 0 AND checksum IS NOT NULL AND value IS NOT NULL) OR (deleted = 1 AND checksum IS NULL AND value IS NULL))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS durable_commits (
          seq INTEGER PRIMARY KEY CHECK (seq >= 1),
          prev_checksum TEXT NOT NULL,
          checksum TEXT NOT NULL,
          actor TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          mutations TEXT NOT NULL
        ) STRICT;`)
        const insertMeta = db.prepare('INSERT INTO durable_meta (key, value) VALUES (?, ?)')
        insertMeta.run('schema', DURABLE_STATE_SCHEMA)
        insertMeta.run('schema_version', String(DURABLE_STATE_SCHEMA_VERSION))
        insertMeta.run('commit_head', JSON.stringify({ seq: 0, checksum: DURABLE_GENESIS_CHECKSUM }))
        db.exec('PRAGMA user_version = ' + String(DURABLE_STATE_SCHEMA_VERSION))
      } else if (version !== DURABLE_STATE_SCHEMA_VERSION) {
        throw new DurableStateError('DURABLE_SCHEMA_UNSUPPORTED', 'Unsupported durable state schema version ' + String(version) + '; this build supports ' + String(DURABLE_STATE_SCHEMA_VERSION))
      }
      const schema = db.prepare("SELECT value FROM durable_meta WHERE key = 'schema'").get() as { value?: unknown } | undefined
      const schemaVersion = db.prepare("SELECT value FROM durable_meta WHERE key = 'schema_version'").get() as { value?: unknown } | undefined
      if (schema?.value !== DURABLE_STATE_SCHEMA || schemaVersion?.value !== String(DURABLE_STATE_SCHEMA_VERSION)) throw new DurableStateError('DURABLE_CORRUPT', 'Durable state schema metadata does not match the supported schema')
      readHead(db)
      // Reconcile the committed-history witness under the same write lock that
      // excludes concurrent commits, so another writer cannot advance the
      // anchor between reading the database head and publishing the anchor.
      this.reconcileAnchorLocked(db)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* preserve initialization failure */ }
      throw error
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new DurableStateError('DURABLE_STORE_CLOSED', 'Durable state store is closed: ' + this.file)
  }

  private assertHealthy(): void {
    this.assertOpen()
    if (this.anchorSuspect !== undefined) throw new DurableStateError('DURABLE_CORRUPT', 'Durable store failed its committed-history check (' + this.anchorSuspect.code + '): ' + this.anchorSuspect.detail)
  }

  /**
   * Compare the separately persisted committed head with the state SQLite
   * actually recovered. Called inside BEGIN IMMEDIATE while opening. A database
   * ahead of its anchor is the honest crash window after COMMIT and before the
   * anchor rename (or a stale concurrent anchor write); accept it only when the
   * anchor is a real ancestor in the recovered commit chain, then catch it up.
   * Any anchor ahead of recovered state, or on a different chain, is a suspect
   * integrity event and is never repaired or overwritten here.
   */
  private reconcileAnchorLocked(db: DatabaseSync): void {
    const dbHead = readHead(db)
    const stored = readAnchorFile(this.file)
    if (stored.kind === 'corrupt') {
      this.anchorSuspect = Object.freeze({ code: 'anchor_corrupt', detail: stored.detail })
      return
    }
    if (stored.kind === 'absent') {
      writeAnchorFile(this.file, dbHead)
      return
    }
    const anchor = stored.anchor
    if (anchor.seq > dbHead.seq) {
      this.anchorSuspect = Object.freeze({ code: 'anchor_ahead', detail: 'Committed-history anchor records seq ' + String(anchor.seq) + ', but the recovered database is only at seq ' + String(dbHead.seq) + '; a previously anchored commit is missing or the WAL was rolled back' })
      return
    }
    if (anchor.seq === dbHead.seq) {
      if (anchor.checksum !== dbHead.checksum) this.anchorSuspect = Object.freeze({ code: 'anchor_mismatch', detail: 'Anchor and recovered database both claim seq ' + String(anchor.seq) + ' but have different head checksums' })
      return
    }
    let ancestorChecksum: unknown
    try {
      if (anchor.seq === 0) ancestorChecksum = DURABLE_GENESIS_CHECKSUM
      else ancestorChecksum = (db.prepare('SELECT checksum FROM durable_commits WHERE seq = ?').get(anchor.seq) as { checksum?: unknown } | undefined)?.checksum
    } catch (error) {
      this.anchorSuspect = Object.freeze({ code: 'anchor_mismatch', detail: 'Unable to verify anchor seq ' + String(anchor.seq) + ' as an ancestor of the recovered commit chain: ' + (error instanceof Error ? error.message : String(error)) })
      return
    }
    if (ancestorChecksum !== anchor.checksum) {
      this.anchorSuspect = Object.freeze({ code: 'anchor_mismatch', detail: 'Anchor seq ' + String(anchor.seq) + ' is not an ancestor with the recorded checksum in the recovered commit chain' })
      return
    }
    writeAnchorFile(this.file, dbHead)
  }

  /** Current commit-chain head. seq 0 means no commit has happened yet. */
  head(): DurableHead {
    this.assertHealthy()
    try { return readHead(this.db) } catch (error) {
      if (error instanceof DurableStateError) throw error
      throw mapSqliteError(error, 'reading commit head')
    }
  }

  get<T = unknown>(namespace: string, key: string): DurableRecord<T> | undefined {
    this.assertHealthy()
    validateNamespace(namespace)
    validateKey(key)
    try {
      const row = readRawRow(this.db, namespace, key)
      if (row === undefined || row.deleted === 1) return undefined
      return decodeActiveRow<T>(row)
    } catch (error) {
      if (error instanceof DurableStateError) throw error
      throw mapSqliteError(error, 'reading record')
    }
  }

  list<T = unknown>(namespace: string, prefix?: string): DurableRecord<T>[] {
    this.assertHealthy()
    validateNamespace(namespace)
    validatePrefix(prefix)
    try {
      const rows = this.db.prepare('SELECT namespace, record_key, revision, checksum, value, updated_at, deleted FROM durable_records WHERE namespace = ? AND deleted = 0 ORDER BY record_key').all(namespace) as unknown as RawRecordRow[]
      const out: DurableRecord<T>[] = []
      for (const row of rows) {
        if (prefix !== undefined && !row.record_key.startsWith(prefix)) continue
        out.push(decodeActiveRow<T>(row))
      }
      return out
    } catch (error) {
      if (error instanceof DurableStateError) throw error
      throw mapSqliteError(error, 'listing records')
    }
  }

  /**
   * Run a synchronous ACID transaction. All writes commit together or roll back
   * together. A thrown callback/hook, a constraint failure or a process exit
   * before COMMIT leaves no partial records and no commit-log entry.
   */
  transact<T>(actor: string, fn: (tx: DurableTransaction) => T, options: DurableTransactionOptions = {}): T {
    this.assertHealthy()
    validateActor(actor)
    if (this.inTransaction) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Nested durable transactions are not supported on one store instance')
    if (typeof fn !== 'function') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable transaction callback must be a function')
    if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable transaction options must be an object')
    for (const key of Object.keys(options)) if (key !== 'now' && key !== 'beforeCommit') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Unsupported durable transaction option: ' + key)
    const now = options.now ?? Date.now()
    validateTimestamp(now)
    if (options.beforeCommit !== undefined && typeof options.beforeCommit !== 'function') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'beforeCommit must be a function when provided')
    try {
      this.db.exec('BEGIN IMMEDIATE')
    } catch (error) {
      throw mapSqliteError(error, 'BEGIN IMMEDIATE')
    }
    this.inTransaction = true
    const tx = new DurableTransactionImpl(this.db, now)
    let committedHead: DurableHead | undefined
    try {
      const result = fn(tx)
      if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable transactions are synchronous; the callback must not return a Promise')
      options.beforeCommit?.()
      const mutations = tx.mutationList()
      if (mutations.length > 0) {
        const head = readHead(this.db)
        const seq = head.seq + 1
        if (!Number.isSafeInteger(seq)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Durable commit sequence exceeds safe integer range')
        const checksum = commitChecksum(seq, head.checksum, actor, now, mutations)
        this.db.prepare('INSERT INTO durable_commits (seq, prev_checksum, checksum, actor, created_at, mutations) VALUES (?, ?, ?, ?, ?, ?)').run(seq, head.checksum, checksum, actor, now, durableCanonicalJson(mutations))
        this.db.prepare("INSERT INTO durable_meta (key, value) VALUES ('commit_head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify({ seq, checksum }))
        committedHead = Object.freeze({ seq, checksum })
      }
      this.db.exec('COMMIT')
      if (committedHead !== undefined) {
        try {
          this.publishAnchor(committedHead)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          this.anchorSuspect = Object.freeze({ code: 'anchor_update_failed', detail: 'Commit seq ' + String(committedHead.seq) + ' reached COMMIT, but the committed-history anchor could not be updated: ' + detail })
          throw new DurableStateError('DURABLE_IO', 'Durable commit seq ' + String(committedHead.seq) + ' succeeded, but updating the committed-history anchor failed; reads fail closed until the store is reopened: ' + detail, { cause: error })
        }
      }
      return result
    } catch (error) {
      // A COMMIT failure may leave the transaction open; rollback is best effort. Callback errors never reached COMMIT.
      try { this.db.exec('ROLLBACK') } catch { /* preserve original failure */ }
      if (error instanceof DurableStateError) throw error
      if (isSqliteError(error) || isBusyError(error)) throw mapSqliteError(error, 'transaction commit')
      throw error
    } finally {
      tx.finish()
      this.inTransaction = false
    }
  }

  /**
   * Publish our committed head, then read the current database head again and
   * catch up if concurrent writers committed ahead of us. Without that second
   * step a slow writer could overwrite a newer writer's anchor with its older
   * head. Bounded so a hot writer cannot hold this caller indefinitely; a
   * remaining lag is the ordinary database-ahead-of-anchor crash window and is
   * reconciled on the next open only after ancestor verification.
   */
  private publishAnchor(committed: DurableHead): void {
    let candidate = committed
    for (let attempt = 0; attempt < 32; attempt += 1) {
      writeAnchorFile(this.file, candidate)
      let observed: DurableHead
      try { observed = readHead(this.db) } catch (error) { throw anchorError(error) }
      if (observed.seq <= candidate.seq) return
      candidate = observed
    }
  }

  /** SQLite WAL checkpoint helper for tests, shutdown and external backup coordination. */
  checkpoint(mode: DurableWalCheckpoint['mode'] = 'PASSIVE'): DurableWalCheckpoint {
    this.assertHealthy()
    if (!['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(mode)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Unsupported WAL checkpoint mode: ' + String(mode))
    try {
      const row = this.db.prepare('PRAGMA wal_checkpoint(' + mode + ')').get() as { busy?: unknown; log?: unknown; checkpointed?: unknown } | undefined
      return Object.freeze({ mode, busy: Number(row?.busy ?? 0), log: Number(row?.log ?? 0), checkpointed: Number(row?.checkpointed ?? 0) })
    } catch (error) {
      throw mapSqliteError(error, 'WAL checkpoint ' + mode)
    }
  }

  /**
   * Read-only verification of SQLite pages, record checksums and the complete
   * commit checksum chain against the declared head. Never repairs silently.
   */
  integrityCheck(): DurableIntegrityReport {
    this.assertOpen()
    const issues: DurableIntegrityIssue[] = []
    let sqliteVersion = 'unknown'
    let records = 0
    let commits = 0
    let head: DurableHead | null = null
    const add = (issue: DurableIntegrityIssue): void => { issues.push(Object.freeze(issue)) }
    try { sqliteVersion = String((this.db.prepare('SELECT sqlite_version() AS version').get() as { version?: unknown } | undefined)?.version ?? 'unknown') } catch { /* reported by integrity check below */ }
    let schemaVersion = 0
    try {
      const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
      schemaVersion = Number(row?.user_version ?? 0)
      if (schemaVersion !== DURABLE_STATE_SCHEMA_VERSION) add({ code: 'schema_version_mismatch', detail: 'user_version is ' + String(schemaVersion) + ', expected ' + String(DURABLE_STATE_SCHEMA_VERSION) })
    } catch (error) { add({ code: 'schema_unreadable', detail: error instanceof Error ? error.message : String(error) }) }
    try {
      const rows = this.db.prepare('PRAGMA integrity_check').all() as unknown as Array<Record<string, unknown>>
      const values = rows.map(row => String(Object.values(row)[0] ?? ''))
      if (values.length !== 1 || values[0] !== 'ok') add({ code: 'sqlite_integrity', detail: values.slice(0, 5).join('; ').slice(0, 500) || 'PRAGMA integrity_check returned no result' })
    } catch (error) { add({ code: 'sqlite_integrity', detail: error instanceof Error ? error.message : String(error) }) }
    try {
      const rows = this.db.prepare('SELECT namespace, record_key, revision, checksum, value, updated_at, deleted FROM durable_records ORDER BY namespace, record_key').all() as unknown as RawRecordRow[]
      for (const row of rows) {
        if (row.deleted === 1) {
          if (row.value !== null || row.checksum !== null) add({ code: 'tombstone_layout', detail: 'deleted record carries a value or checksum', namespace: row.namespace, key: row.record_key })
        } else if (row.deleted === 0) {
          records += 1
          if (!Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.value !== 'string' || typeof row.checksum !== 'string' || !Number.isSafeInteger(row.updated_at)) {
            add({ code: 'record_layout', detail: 'active record has an invalid column shape', namespace: row.namespace, key: row.record_key })
            continue
          }
          if (row.checksum !== recordChecksum(row.namespace, row.record_key, row.revision, row.value)) add({ code: 'record_checksum_mismatch', detail: 'stored record checksum does not match revision and value', namespace: row.namespace, key: row.record_key })
          try { JSON.parse(row.value) } catch { add({ code: 'record_invalid_json', detail: 'stored record value is not valid JSON', namespace: row.namespace, key: row.record_key }) }
        } else add({ code: 'record_layout', detail: 'deleted flag is neither 0 nor 1', namespace: row.namespace, key: row.record_key })
      }
    } catch (error) { add({ code: 'records_unreadable', detail: error instanceof Error ? error.message : String(error) }) }
    let previousChecksum = DURABLE_GENESIS_CHECKSUM
    let lastSeq = 0
    let lastChecksum: string | undefined
    try {
      const rows = this.db.prepare('SELECT seq, prev_checksum, checksum, actor, created_at, mutations FROM durable_commits ORDER BY seq').all() as unknown as Array<{ seq: number; prev_checksum: string; checksum: string; actor: string; created_at: number; mutations: string }>
      for (const row of rows) {
        commits += 1
        const expectedSeq = lastSeq + 1
        if (row.seq !== expectedSeq) add({ code: 'commit_sequence_gap', detail: 'expected commit seq ' + expectedSeq + ', found ' + String(row.seq), seq: row.seq })
        if (row.prev_checksum !== previousChecksum) add({ code: 'commit_chain_break', detail: 'prev_checksum does not match the preceding commit', seq: row.seq })
        let mutations: DurableMutation[] | undefined
        try { mutations = JSON.parse(row.mutations) as DurableMutation[] } catch { add({ code: 'commit_invalid_json', detail: 'commit mutations are not valid JSON', seq: row.seq }) }
        if (mutations !== undefined) {
          if (!Array.isArray(mutations)) add({ code: 'commit_invalid_json', detail: 'commit mutations are not an array', seq: row.seq })
          else {
            try {
              const expected = commitChecksum(row.seq, row.prev_checksum, row.actor, row.created_at, mutations)
              if (row.checksum !== expected) add({ code: 'commit_checksum_mismatch', detail: 'commit checksum does not match its contents', seq: row.seq })
            } catch (error) { add({ code: 'commit_invalid_payload', detail: error instanceof Error ? error.message : String(error), seq: row.seq }) }
          }
        }
        previousChecksum = row.checksum
        lastSeq = row.seq
        lastChecksum = row.checksum
      }
      const declared = readHead(this.db)
      head = declared
      const expectedHead = lastSeq === 0 ? DURABLE_GENESIS_CHECKSUM : lastChecksum
      if (declared.seq !== lastSeq || declared.checksum !== expectedHead) add({ code: 'head_mismatch', detail: 'declared commit head does not match the last commit record' })
    } catch (error) { add({ code: 'commits_unreadable', detail: error instanceof Error ? error.message : String(error) }) }
    if (this.anchorSuspect !== undefined) add(this.anchorSuspect)
    return Object.freeze({
      ok: issues.length === 0, schemaVersion, sqliteVersion, records, commits, head: head === null ? null : Object.freeze(head), issues: Object.freeze(issues),
      note: 'Unkeyed SHA-256 checksums and the local committed-history anchor detect accidental corruption and loss of anchored commits; they are not a MAC against a privileged rewrite of the database and anchor together.',
    })
  }

  /**
   * Re-run integrity verification and force a TRUNCATE WAL checkpoint. SQLite
   * already auto-recovers valid committed frames and ignores a torn WAL tail
   * when opening/first reading this connection.
   */
  recover(): DurableRecoveryReport {
    this.assertOpen()
    const integrity = this.integrityCheck()
    if (!integrity.ok) {
      return Object.freeze({ ok: false, integrity, note: 'Integrity verification failed; no checkpoint, rollback or repair was attempted. SQLite may have recovered only a valid prefix of the WAL; inspect issues before returning the store to service.' })
    }
    try {
      const checkpoint = this.checkpoint('TRUNCATE')
      return Object.freeze({ ok: true, integrity, checkpoint, note: 'SQLite recovered committed WAL frames on open and the committed-history anchor matches the recovered head; an incomplete trailing WAL frame is ignored. Anchored commits missing after WAL damage fail integrityCheck and reads fail closed.' })
    } catch (error) {
      return Object.freeze({ ok: integrity.ok, integrity, checkpointError: error instanceof Error ? error.message : String(error), note: 'Integrity completed but WAL checkpoint failed; another connection may still be using the WAL.' })
    }
  }

  /** Close the connection. SQLite releases OS locks and checkpoints the WAL for the last connection. */
  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.db.close() } catch (error) { throw mapSqliteError(error, 'closing store') }
  }
}

/** Open a DurableStateStore for a file path. */
export function openDurableStateStore(file: string, options: OpenDurableStateOptions = {}): DurableStateStore {
  return new DurableStateStore(file, options)
}

/** Conventional per-team state path: <stateRoot>/<teamId>/durable-state.sqlite. */
export function durableStatePathFor(stateRoot: string, teamId: string): string {
  if (typeof stateRoot !== 'string' || stateRoot.length === 0 || stateRoot.includes(NULL_CHAR)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'stateRoot must be a non-empty path without NUL')
  if (typeof teamId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(teamId)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'teamId must be 1-128 characters of letters, digits, dot, underscore or dash')
  return resolve(stateRoot, teamId, DURABLE_STATE_FILE)
}
