/**
 * Idempotent adapter: copy v0.4.2 JSON team state and a valid recovery
 * checkpoint into the durable SQLite store, in one transaction.
 *
 * The legacy files are read-only inputs and are never rewritten or removed.
 * team.json is authoritative and must parse and match the requested team id;
 * a torn team.json fails before anything is written. recovery-checkpoint.json
 * is a metadata-only sidecar: a truncated, torn or checksum-invalid sidecar is
 * recorded as skipped_invalid (with a bounded reason) while the authoritative
 * team record still migrates. The adapter is callable by a future backend
 * switch; it does not switch existing readers by itself.
 * @module dsh-agent-teams/durable-state-migrations
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DurableStateError,
  DURABLE_STATE_LIMITATIONS,
  durableCanonicalJson,
  type DurableStateStore,
  type DurableTransaction,
} from './durable-state.ts'

export const LEGACY_V042_SOURCE_VERSION = 'v0.4.2'
export const LEGACY_V042_MIGRATION_KIND = 'v0.4.2-json-state'
export const LEGACY_MIGRATION_SCHEMA = 'agent-teams-legacy-migration'
export const LEGACY_TEAM_STATE_SCHEMA = 'agent-teams-legacy-team-state'
export const LEGACY_RECOVERY_CHECKPOINT_SCHEMA = 'agent-teams-legacy-recovery-checkpoint'
export const LEGACY_TEAM_STATE_NAMESPACE = 'agent-teams.legacy.v042.team-state'
export const LEGACY_RECOVERY_CHECKPOINT_NAMESPACE = 'agent-teams.legacy.v042.recovery-checkpoint'
export const LEGACY_MIGRATIONS_NAMESPACE = 'agent-teams.migrations'

export interface LegacyV042CheckpointDisposition {
  readonly status: 'migrated' | 'absent' | 'skipped_invalid'
  readonly sourceSha256?: string
  readonly generation?: number
  readonly reason?: string
}

export interface LegacyV042TeamStateRecord {
  readonly schema: typeof LEGACY_TEAM_STATE_SCHEMA
  readonly version: 1
  readonly sourceVersion: typeof LEGACY_V042_SOURCE_VERSION
  readonly teamId: string
  readonly sourceFile: 'team.json'
  readonly sourceSha256: string
  readonly importedAt: number
  readonly data: Record<string, unknown>
}

export interface LegacyV042RecoveryCheckpointRecord {
  readonly schema: typeof LEGACY_RECOVERY_CHECKPOINT_SCHEMA
  readonly version: 1
  readonly sourceVersion: typeof LEGACY_V042_SOURCE_VERSION
  readonly teamId: string
  readonly sourceFile: 'recovery-checkpoint.json'
  readonly sourceSha256: string
  readonly importedAt: number
  readonly generation: number
  readonly envelope: Record<string, unknown>
}

export interface LegacyV042MigrationRecord {
  readonly schema: typeof LEGACY_MIGRATION_SCHEMA
  readonly version: 1
  readonly migrationId: string
  readonly kind: typeof LEGACY_V042_MIGRATION_KIND
  readonly teamId: string
  readonly sourceVersion: typeof LEGACY_V042_SOURCE_VERSION
  readonly sourceDigest: string
  readonly teamSha256: string
  readonly checkpoint: LegacyV042CheckpointDisposition
  readonly appliedAt: number
}

export interface LegacyV042MigrationResult {
  /** migrated = committed on this call; already_migrated = exact same source snapshot was committed earlier; conflict = nothing written. */
  readonly status: 'migrated' | 'already_migrated' | 'conflict'
  readonly migrationId: string
  readonly teamId: string
  readonly sourceDigest: string
  readonly teamSha256: string
  readonly checkpoint: LegacyV042CheckpointDisposition
  readonly importedAt: number
  readonly reason?: string
  readonly previousSourceDigest?: string
}

export interface LegacyV042MigrationOptions {
  readonly stateRoot: string
  readonly teamId: string
  readonly now?: number
  readonly actor?: string
  /** Diagnostic fault injection: runs inside the transaction after writes and before commit; throwing or exiting rolls back all durable changes. */
  readonly beforeCommit?: () => void
}

function sha256Bytes(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

function legacyErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 240)
}

function validateTeamId(teamId: unknown): asserts teamId is string {
  if (typeof teamId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(teamId)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'teamId must be 1-128 characters of letters, digits, dot, underscore or dash')
}

function validateLegacyTeamShape(value: unknown, teamId: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json is not a JSON object')
  const team = value as Record<string, unknown>
  if (team.id !== teamId) throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json id does not match requested teamId ' + teamId)
  if (typeof team.name !== 'string' || team.name.length === 0) throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json has no valid name')
  if (typeof team.captainSessionId !== 'string') throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json has no valid captainSessionId')
  if (typeof team.createdAt !== 'number' || !Number.isFinite(team.createdAt)) throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json has no valid createdAt')
  if (!Array.isArray(team.members) || !Array.isArray(team.tasks)) throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json members and tasks must be arrays')
  if (typeof team.taskSeq !== 'number' || !Number.isSafeInteger(team.taskSeq) || team.taskSeq < 0) throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'team.json has no valid taskSeq')
}

function parseLegacyCheckpoint(raw: string, teamId: string): { ok: true; envelope: Record<string, unknown>; generation: number } | { ok: false; reason: string } {
  let parsed: unknown
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) } catch (error) { return { ok: false, reason: 'invalid JSON: ' + legacyErrorMessage(error) } }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'checkpoint envelope is not an object' }
  const envelope = parsed as Record<string, unknown>
  if (envelope.version !== 1 || envelope.algorithm !== 'sha256') return { ok: false, reason: 'unsupported checkpoint envelope version or algorithm' }
  if (typeof envelope.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.checksum)) return { ok: false, reason: 'invalid checkpoint checksum shape' }
  const checkpoint = envelope.checkpoint
  if (typeof checkpoint !== 'object' || checkpoint === null || Array.isArray(checkpoint)) return { ok: false, reason: 'checkpoint is not an object' }
  const cp = checkpoint as Record<string, unknown>
  if (cp.schema !== 'agent-teams-recovery-checkpoint' || cp.version !== 1) return { ok: false, reason: 'unsupported checkpoint schema or version' }
  if (cp.teamId !== teamId) return { ok: false, reason: 'checkpoint teamId does not match requested teamId' }
  if (typeof cp.generation !== 'number' || !Number.isSafeInteger(cp.generation) || cp.generation < 1) return { ok: false, reason: 'checkpoint generation is invalid' }
  if (typeof cp.createdAt !== 'number' || !Number.isFinite(cp.createdAt)) return { ok: false, reason: 'checkpoint createdAt is invalid' }
  if (typeof cp.projectionDigest !== 'string' || !/^[a-f0-9]{64}$/.test(cp.projectionDigest)) return { ok: false, reason: 'checkpoint projectionDigest is invalid' }
  try {
    const computed = sha256Bytes(durableCanonicalJson(cp))
    if (computed !== envelope.checksum) return { ok: false, reason: 'checkpoint checksum mismatch' }
    const projection = { frontier: cp.frontier, members: cp.members, mailboxLedger: cp.mailboxLedger, lastConsumedHostEventCursor: cp.lastConsumedHostEventCursor }
    if (sha256Bytes(durableCanonicalJson(projection)) !== cp.projectionDigest) return { ok: false, reason: 'checkpoint projection digest mismatch' }
  } catch (error) { return { ok: false, reason: 'checkpoint cannot be canonicalized: ' + legacyErrorMessage(error) } }
  return { ok: true, envelope, generation: cp.generation as number }
}

function resultFromRecord(record: LegacyV042MigrationRecord, status: 'already_migrated', reason?: string): LegacyV042MigrationResult {
  return Object.freeze({
    status, migrationId: record.migrationId, teamId: record.teamId, sourceDigest: record.sourceDigest, teamSha256: record.teamSha256,
    checkpoint: record.checkpoint, importedAt: record.appliedAt, ...(reason === undefined ? {} : { reason }),
  })
}

/**
 * Migrate one v0.4.2 team's team.json and optional recovery-checkpoint.json in
 * a single durable transaction. Rerunning with the same source bytes returns
 * already_migrated with the original result and writes nothing. Changed
 * source bytes after a committed migration return conflict and write nothing.
 */
export function migrateLegacyV042TeamState(store: DurableStateStore, options: LegacyV042MigrationOptions): LegacyV042MigrationResult {
  if (typeof options !== 'object' || options === null) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Migration options are required')
  for (const key of Object.keys(options)) if (!['stateRoot', 'teamId', 'now', 'actor', 'beforeCommit'].includes(key)) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Unsupported migration option: ' + key)
  if (typeof options.stateRoot !== 'string' || options.stateRoot.length === 0) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Migration stateRoot must be a non-empty path')
  const teamId = options.teamId
  validateTeamId(teamId)
  const now = options.now ?? Date.now()
  if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Migration now must be a non-negative safe integer')
  if (options.beforeCommit !== undefined && typeof options.beforeCommit !== 'function') throw new DurableStateError('DURABLE_INVALID_ARGUMENT', 'Migration beforeCommit must be a function when provided')
  const actor = options.actor ?? 'agent-teams-migration:v0.4.2'
  const directory = resolve(options.stateRoot, teamId)
  const teamPath = resolve(directory, 'team.json')
  const checkpointPath = resolve(directory, 'recovery-checkpoint.json')
  let teamRaw: Buffer
  try { teamRaw = readFileSync(teamPath) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DurableStateError('DURABLE_MIGRATION_SOURCE_MISSING', 'Legacy team state is missing: ' + teamPath, { cause: error })
    throw new DurableStateError('DURABLE_IO', 'Unable to read legacy team state ' + teamPath + ': ' + legacyErrorMessage(error), { cause: error })
  }
  const teamSha256 = sha256Bytes(teamRaw)
  let teamParsed: unknown
  try { teamParsed = JSON.parse(teamRaw.toString('utf8').replace(/^\uFEFF/, '')) } catch (error) { throw new DurableStateError('DURABLE_MIGRATION_SOURCE_INVALID', 'Legacy team.json is truncated or invalid JSON; nothing was migrated: ' + legacyErrorMessage(error), { cause: error }) }
  validateLegacyTeamShape(teamParsed, teamId)
  const teamData = teamParsed as Record<string, unknown>

  let checkpointRaw: Buffer | undefined
  try { checkpointRaw = readFileSync(checkpointPath) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new DurableStateError('DURABLE_IO', 'Unable to read legacy recovery checkpoint ' + checkpointPath + ': ' + legacyErrorMessage(error), { cause: error })
  }
  const checkpointSha256 = checkpointRaw === undefined ? undefined : sha256Bytes(checkpointRaw)
  const sourceDigest = sha256Bytes('team' + String.fromCharCode(0) + teamSha256 + String.fromCharCode(0) + 'checkpoint' + String.fromCharCode(0) + (checkpointSha256 ?? 'absent'))
  let checkpointResult: LegacyV042CheckpointDisposition
  let checkpointRecord: LegacyV042RecoveryCheckpointRecord | undefined
  if (checkpointRaw === undefined) {
    checkpointResult = Object.freeze({ status: 'absent' })
  } else {
    const parsedCheckpoint = parseLegacyCheckpoint(checkpointRaw.toString('utf8'), teamId)
    if (!parsedCheckpoint.ok) {
      checkpointResult = Object.freeze({ status: 'skipped_invalid', sourceSha256: checkpointSha256, reason: parsedCheckpoint.reason })
    } else {
      checkpointResult = Object.freeze({ status: 'migrated', sourceSha256: checkpointSha256, generation: parsedCheckpoint.generation })
      checkpointRecord = Object.freeze({
        schema: LEGACY_RECOVERY_CHECKPOINT_SCHEMA, version: 1, sourceVersion: LEGACY_V042_SOURCE_VERSION, teamId, sourceFile: 'recovery-checkpoint.json',
        sourceSha256: checkpointSha256 as string, importedAt: now, generation: parsedCheckpoint.generation, envelope: parsedCheckpoint.envelope,
      })
    }
  }
  const migrationId = LEGACY_V042_MIGRATION_KIND + ':' + teamId

  return store.transact(actor, (tx: DurableTransaction): LegacyV042MigrationResult => {
    const existing = tx.get<LegacyV042MigrationRecord>(LEGACY_MIGRATIONS_NAMESPACE, migrationId)
    if (existing !== undefined) {
      const prior = existing.value
      if (prior.schema !== LEGACY_MIGRATION_SCHEMA || prior.version !== 1 || prior.kind !== LEGACY_V042_MIGRATION_KIND || prior.teamId !== teamId || typeof prior.sourceDigest !== 'string') {
        throw new DurableStateError('DURABLE_CORRUPT', 'Existing migration ledger record has an unexpected shape for ' + migrationId)
      }
      if (prior.sourceDigest !== sourceDigest) {
        return Object.freeze({
          status: 'conflict', migrationId, teamId, sourceDigest, teamSha256, checkpoint: checkpointResult, importedAt: prior.appliedAt,
          previousSourceDigest: prior.sourceDigest,
          reason: 'Legacy source bytes differ from the already-migrated snapshot; refusing to overwrite committed durable state.',
        })
      }
      const existingTeam = tx.get<LegacyV042TeamStateRecord>(LEGACY_TEAM_STATE_NAMESPACE, teamId)
      const existingCheckpoint = prior.checkpoint.status === 'migrated' ? tx.get<LegacyV042RecoveryCheckpointRecord>(LEGACY_RECOVERY_CHECKPOINT_NAMESPACE, teamId) : undefined
      if (existingTeam === undefined || existingTeam.value.schema !== LEGACY_TEAM_STATE_SCHEMA || existingTeam.value.sourceSha256 !== teamSha256 || (prior.checkpoint.status === 'migrated' && existingCheckpoint === undefined)) {
        return Object.freeze({
          status: 'conflict', migrationId, teamId, sourceDigest, teamSha256, checkpoint: prior.checkpoint, importedAt: prior.appliedAt,
          previousSourceDigest: prior.sourceDigest,
          reason: 'Migration ledger exists but its destination records are missing or inconsistent; refusing to report already_migrated.',
        })
      }
      return resultFromRecord(prior, 'already_migrated')
    }
    if (tx.get(LEGACY_TEAM_STATE_NAMESPACE, teamId) !== undefined || (checkpointRecord !== undefined && tx.get(LEGACY_RECOVERY_CHECKPOINT_NAMESPACE, teamId) !== undefined)) {
      return Object.freeze({
        status: 'conflict', migrationId, teamId, sourceDigest, teamSha256, checkpoint: checkpointResult, importedAt: now,
        reason: 'A destination record already exists without a migration ledger entry; refusing to overwrite it.',
      })
    }
    const teamRecord: LegacyV042TeamStateRecord = Object.freeze({
      schema: LEGACY_TEAM_STATE_SCHEMA, version: 1, sourceVersion: LEGACY_V042_SOURCE_VERSION, teamId, sourceFile: 'team.json', sourceSha256: teamSha256, importedAt: now, data: teamData,
    })
    tx.create(LEGACY_TEAM_STATE_NAMESPACE, teamId, teamRecord)
    if (checkpointRecord !== undefined) tx.create(LEGACY_RECOVERY_CHECKPOINT_NAMESPACE, teamId, checkpointRecord)
    const ledger: LegacyV042MigrationRecord = Object.freeze({
      schema: LEGACY_MIGRATION_SCHEMA, version: 1, migrationId, kind: LEGACY_V042_MIGRATION_KIND, teamId, sourceVersion: LEGACY_V042_SOURCE_VERSION,
      sourceDigest, teamSha256, checkpoint: checkpointResult, appliedAt: now,
    })
    tx.create(LEGACY_MIGRATIONS_NAMESPACE, migrationId, ledger)
    return Object.freeze({ status: 'migrated' as const, migrationId, teamId, sourceDigest, teamSha256, checkpoint: checkpointResult, importedAt: now })
  }, { now, ...(options.beforeCommit === undefined ? {} : { beforeCommit: options.beforeCommit }) })
}

/** Read the imported v0.4.2 team record, if this store has one. Checksum verified by the store. */
export function readMigratedV042TeamState(store: DurableStateStore, teamId: string): LegacyV042TeamStateRecord | undefined {
  validateTeamId(teamId)
  const record = store.get<LegacyV042TeamStateRecord>(LEGACY_TEAM_STATE_NAMESPACE, teamId)
  if (record === undefined) return undefined
  if (record.value.schema !== LEGACY_TEAM_STATE_SCHEMA || record.value.version !== 1 || record.value.teamId !== teamId) throw new DurableStateError('DURABLE_CORRUPT', 'Migrated legacy team record has an unexpected shape')
  return record.value
}

/** Read the imported recovery checkpoint record, if one was valid and migrated. */
export function readMigratedV042RecoveryCheckpoint(store: DurableStateStore, teamId: string): LegacyV042RecoveryCheckpointRecord | undefined {
  validateTeamId(teamId)
  const record = store.get<LegacyV042RecoveryCheckpointRecord>(LEGACY_RECOVERY_CHECKPOINT_NAMESPACE, teamId)
  if (record === undefined) return undefined
  if (record.value.schema !== LEGACY_RECOVERY_CHECKPOINT_SCHEMA || record.value.version !== 1 || record.value.teamId !== teamId) throw new DurableStateError('DURABLE_CORRUPT', 'Migrated legacy checkpoint record has an unexpected shape')
  return record.value
}

/** Read the persisted migration ledger for a team, if migrated. */
export function readLegacyV042MigrationRecord(store: DurableStateStore, teamId: string): LegacyV042MigrationRecord | undefined {
  validateTeamId(teamId)
  return store.get<LegacyV042MigrationRecord>(LEGACY_MIGRATIONS_NAMESPACE, LEGACY_V042_MIGRATION_KIND + ':' + teamId)?.value
}

export const LEGACY_V042_MIGRATION_LIMITATIONS: readonly string[] = Object.freeze([
  ...DURABLE_STATE_LIMITATIONS,
  'Only team.json and recovery-checkpoint.json are copied. Mailboxes, attempts, audit files and other v0.4.2 sidecars are not migrated by this adapter.',
  'Imported data is a point-in-time copy; legacy files remain untouched and later legacy writes are not followed. A changed source after commit is reported as conflict, never silently overwritten.',
  'A torn or checksum-invalid recovery-checkpoint.json is skipped as non-authoritative metadata; it never supplies a reconstructed TeamState. A torn team.json fails closed.',
])
