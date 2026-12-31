import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import {
  canonicalSideEffectJson,
  classifySideEffect,
  inspectSideEffectJournal,
  listSideEffectClassifications,
  normalizeSideEffectTarget,
  SideEffectJournal,
  SideEffectJournalError,
  sideEffectSha256,
  SIDE_EFFECT_JOURNAL_VERSION,
  SIDE_EFFECT_RECEIPT_ID_PATTERN,
  SIDE_EFFECT_RECOVERY_BOUNDARY,
  type SideEffectClassification,
  type SideEffectFileOperation,
  type SideEffectJournalInspection,
  type SideEffectReceipt,
  type SideEffectRestoreResult,
} from './side-effect-journal.ts'
import { readRecoveryCheckpoint } from './recovery-checkpoints.ts'
import { findTeamByParticipant } from './state.ts'
import { canonicalTeamWorkspace, isLinkedWorktreeCheckout, readWorktreeWorkspaceBinding } from './workspace-identity.ts'

/** Directory (under the team state directory) holding the file pre-image journal. */
export const RECOVERY_JOURNAL_DIR = 'side-effects'
/** Per-worktree journals live below the primary team's recovery directory, never inside a checkout. */
export const RECOVERY_WORKTREE_NAMESPACE = 'worktrees'
/** Exact confirmation phrase required by the rollback API. Never defaulted server-side. */
export const RECOVERY_ROLLBACK_CONFIRMATION = 'ROLLBACK_FILE_EFFECTS'
/** Surfaces whose effects this runtime actually observes and can journal. */
export const RECOVERY_MANAGED_TOOL_NAMES = ['write', 'edit', 'apply_patch'] as const
export const RECOVERY_SNAPSHOT_SCHEMA = 'agent-teams-recovery-snapshot'
export const RECOVERY_ROLLBACK_SCHEMA = 'agent-teams-recovery-rollback-result'
export const RECOVERY_GIT_BOUNDARIES_FILE = 'git-boundaries.json'
export const RECOVERY_GIT_BOUNDARIES_SCHEMA = 'agent-teams-recovery-git-boundaries'
export const RECOVERY_GIT_BOUNDARIES_VERSION = 1
const RECOVERY_MAX_PENDING = 4096
const RECOVERY_MAX_GIT_BOUNDARIES = 64
const TEAM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const GIT_COMMIT_PATTERN = /^[0-9a-f]{7,64}$/i
const WORKTREE_ID_PATTERN = /^wt-[a-z0-9]+-[0-9a-f]{12}$/
const WORKTREE_STATES = ['provisioning', 'ready', 'failed', 'cleanup_pending', 'removed'] as const

export class RecoveryIntegrationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'RecoveryIntegrationError'
    this.code = code
  }
}

export interface RecoveryRuntimeConfig {
  readonly stateDir: string
  readonly maxRetainedBlobs?: number
  readonly maxBlobBytes?: number
  readonly maxPending?: number
  /** Absolute metadata directory passed to the worktree engine as worktrees.stateDir. Omitted means <gitCommonDir>/agent-teams. */
  readonly worktreeStateDir?: string
}

interface RecoveryContextLike {
  readonly logger: { warn(message: string): void }
  on(event: string, listener: (...args: any[]) => any): unknown
}

interface ToolAgentLike {
  readonly id?: unknown
  readonly session?: { readonly header?: { readonly cwd?: unknown } } | null
}
interface ToolExecLike {
  readonly agent?: ToolAgentLike | null
  readonly callId?: unknown
  readonly name?: unknown
  /** Canonical host ToolExecutionInput.arguments (not the legacy test-fixture alias `args`). */
  readonly arguments?: unknown
}
interface ToolVerdictLike { readonly kind?: unknown; readonly reason?: unknown; readonly info?: unknown }
interface ToolResultLike { readonly isError?: unknown }

interface ParticipantTarget { readonly ownerId: string; readonly root: string; readonly workspaceRoot: string; readonly stateRoot: string; readonly teamId: string; readonly baseDir: string; readonly journalDir: string; readonly worktreeId?: string }
interface PlannedTarget { readonly operation: SideEffectFileOperation; readonly target: string }
interface PendingMutation { readonly key: string; readonly receiptId: string; readonly target: ParticipantTarget; readonly extraReceiptIds?: readonly string[] }
interface CachedJournal { readonly target: ParticipantTarget; readonly journal: SideEffectJournal }

/** Summary of a durable team recovery checkpoint. Never includes prompts, outputs or findings. */
export interface RecoveryCheckpointSummary {
  readonly status: 'valid' | 'missing' | 'stale' | 'quarantined' | 'unavailable'
  readonly reason?: string
  readonly generation?: number
  readonly createdAt?: number
  readonly taskCount?: number
  readonly readyTaskCount?: number
  readonly openAttemptTaskCount?: number
  readonly completedTaskCount?: number
  readonly cancelledTaskCount?: number
  readonly memberCount?: number
  readonly mailboxEntryCount?: number
  /** This API never mutates team state: no task is reopened and no attempt is resumed from a checkpoint. */
  readonly teamStateMutated: false
}

export interface RecoveryReceiptView extends Omit<SideEffectReceipt, 'intentDigest'> {
  /** Whether a successful explicit rollback call currently exists for this receipt state. */
  readonly restoreAvailable: boolean
  /** True when rollback must be called with force because the post-image baseline is absent. */
  readonly requiresForce: boolean
}

export interface RecoverySnapshot {
  readonly schema: typeof RECOVERY_SNAPSHOT_SCHEMA
  readonly version: typeof SIDE_EFFECT_JOURNAL_VERSION
  readonly generatedAt: number
  readonly teamId: string
  /** Exact journal namespace this snapshot read. A worktree snapshot never includes primary or sibling-worktree receipts. */
  readonly scope: RecoveryScope
  readonly journal: {
    readonly status: 'empty' | 'valid' | 'corrupt'
    readonly generation: number
    readonly revisionDigest: string | null
    readonly receiptCount: number
    readonly pendingReceiptIds: readonly string[]
    readonly reason?: string
  }
  readonly receipts: readonly RecoveryReceiptView[]
  /** Pending receipts whose effect outcome is unconfirmed until the post-execute hook settles them. */
  readonly unconfirmedReceiptIds: readonly string[]
  readonly checkpoint: RecoveryCheckpointSummary
  /** Durable observations of successful worktree checkpoint calls, newest last. Never part of the file-effect journal. */
  readonly gitCheckpoints: RecoveryGitCheckpointSummary
  readonly classifications: readonly SideEffectClassification[]
  readonly boundary: typeof SIDE_EFFECT_RECOVERY_BOUNDARY
  readonly managedTools: readonly string[]
  readonly hooksInstalled: boolean
  readonly note: string
}

export interface RecoveryGitCheckpointBoundary {
  readonly worktreeId: string
  readonly commit: string
  readonly committed: boolean
  readonly recordedAt: number
}

export interface RecoveryGitCheckpointInput {
  readonly workspace: string
  readonly teamId: string
  readonly worktreeId: string
  readonly commit: string
  readonly committed: boolean
  readonly recordedAt?: number
}

export interface RecoveryGitCheckpointSummary {
  readonly status: 'empty' | 'valid' | 'unavailable'
  readonly reason?: string
  readonly entries: readonly RecoveryGitCheckpointBoundary[]
}

export interface RecoveryRollbackItem {
  readonly receiptId: string
  readonly status: 'restored' | 'already_at_pre_image' | 'already_rolled_back' | 'refused'
  readonly changed: boolean
  readonly receipt?: SideEffectReceipt
  readonly code?: string
  readonly message?: string
}

export interface RecoveryRollbackResult {
  readonly schema: typeof RECOVERY_ROLLBACK_SCHEMA
  readonly version: typeof SIDE_EFFECT_JOURNAL_VERSION
  readonly generatedAt: number
  readonly ok: boolean
  readonly scope: RecoveryScope
  /** 'completed' when every requested receipt is at its recorded pre-image; 'not_found' or 'refused' otherwise. */
  readonly status: 'completed' | 'not_found' | 'refused'
  readonly code?: string
  readonly error?: string
  readonly force: boolean
  readonly results: readonly RecoveryRollbackItem[]
  readonly boundary: typeof SIDE_EFFECT_RECOVERY_BOUNDARY
}

export interface RecoveryScope {
  readonly kind: 'primary' | 'worktree'
  /** Durable worktree id for a worktree scope; null for the primary checkout. */
  readonly worktreeId: string | null
  /** Canonical file-tree root against which this journal's root-relative pre-images are resolved. */
  readonly root: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof SideEffectJournalError || error instanceof RecoveryIntegrationError) return error.code
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return undefined
}

/**
 * Extract the file mutations a managed tool call plans to perform. Only the
 * host's built-in write/edit/apply_patch argument shapes are understood; an
 * unrecognized shape is refused (never silently treated as journaled).
 */
export function planManagedFileMutations(toolName: string, args: unknown, workspaceRoot?: string): PlannedTarget[] {
  if (toolName !== 'write' && toolName !== 'edit' && toolName !== 'apply_patch') {
    throw new RecoveryIntegrationError('unsupported_tool', `tool ${toolName} is not a journal-managed filesystem mutation`)
  }
  if (!isRecord(args)) throw new RecoveryIntegrationError('unsupported_arguments', 'managed tool arguments must be an object')
  if (toolName === 'write' || toolName === 'edit') {
    if (typeof args.file_path !== 'string' || args.file_path.trim() === '') throw new RecoveryIntegrationError('missing_target', `${toolName} requires a file_path`)
    return [{ operation: 'modify', target: journalTargetFromToolPath(args.file_path, workspaceRoot) }]
  }
  if (typeof args.input !== 'string') throw new RecoveryIntegrationError('missing_target', 'apply_patch requires a patch input string')
  const planned: PlannedTarget[] = []
  for (const rawLine of args.input.split(/\r?\n/)) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    let operation: SideEffectFileOperation | undefined
    let rawPath: string | undefined
    if (line.startsWith('*** Add File: ')) { operation = 'create'; rawPath = line.slice('*** Add File: '.length) }
    else if (line.startsWith('*** Update File: ')) { operation = 'modify'; rawPath = line.slice('*** Update File: '.length) }
    else if (line.startsWith('*** Delete File: ')) { operation = 'delete'; rawPath = line.slice('*** Delete File: '.length) }
    else if (line.startsWith('*** Move to: ')) { operation = 'create'; rawPath = line.slice('*** Move to: '.length) }
    if (operation === undefined || rawPath === undefined) continue
    if (rawPath.trim() === '') throw new RecoveryIntegrationError('missing_target', 'apply_patch file header has no path')
    const target = journalTargetFromToolPath(rawPath.trim(), workspaceRoot)
    if (!planned.some(item => item.operation === operation && item.target === target)) planned.push({ operation, target })
  }
  if (planned.length === 0) throw new RecoveryIntegrationError('missing_target', 'apply_patch input contains no Add/Update/Delete/Move file headers')
  if (planned.length > 64) throw new RecoveryIntegrationError('too_many_targets', 'a single patch may journal at most 64 file targets')
  return planned
}

/**
 * Managed host tools accept both workspace-relative and absolute paths. The
 * journal stores only root-relative targets, so an absolute path is resolved
 * against the team workspace and refused when it lands outside it. Relative
 * paths are normalized by the journal (traversal, reserved names, ADS refused).
 */
function journalTargetFromToolPath(rawPath: string, workspaceRoot: string | undefined): string {
  const value = rawPath.trim()
  // 'E:' alone or 'E:relative' is drive-relative, not a location we can verify.
  if (/^[A-Za-z]:(?![\\/])/.test(value)) throw new RecoveryIntegrationError('path_traversal', 'drive-relative managed tool targets are refused: ' + rawPath)
  const driveAbsolute = /^[A-Za-z]:(?:[\\/]|$)/.test(value)
  const absolute = isAbsolute(value) || win32.isAbsolute(value) || driveAbsolute
  if (!absolute) return normalizeSideEffectTarget(value)
  if (workspaceRoot === undefined) return normalizeSideEffectTarget(value)
  const root = resolve(workspaceRoot)
  const candidate = resolve(root, value)
  const rel = relative(root, candidate)
  if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || rel.includes(':')) {
    throw new RecoveryIntegrationError('path_traversal', 'managed tool target is outside the team workspace: ' + rawPath)
  }
  return normalizeSideEffectTarget(rel)
}

function validateTeamId(teamId: unknown): string {
  if (typeof teamId !== 'string' || !TEAM_ID_PATTERN.test(teamId)) throw new RecoveryIntegrationError('invalid_team_id', 'teamId must be a non-empty safe identifier')
  return teamId
}

function recoveryDeny(reason: string, code: string): { kind: 'deny'; reason: string; info: { name: string; code: string } } {
  return { kind: 'deny', reason, info: { name: 'AgentTeamsRecoveryError', code } }
}

async function atomicRecoveryWrite(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'w')
  try { await handle.writeFile(text, 'utf8'); await handle.sync() } finally { await handle.close() }
  try { await rename(temporary, file) } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

function parseGitBoundaries(raw: string, teamId: string): RecoveryGitCheckpointBoundary[] {
  const corrupt = (reason: string): never => { throw new RecoveryIntegrationError('git_boundaries_corrupt', reason) }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return corrupt('Git checkpoint boundary file is not valid JSON') }
  if (!isRecord(parsed) || parsed['schema'] !== RECOVERY_GIT_BOUNDARIES_SCHEMA || parsed['version'] !== RECOVERY_GIT_BOUNDARIES_VERSION) return corrupt('Git checkpoint boundary file has an unsupported schema or version')
  if (parsed['teamId'] !== teamId || typeof parsed['updatedAt'] !== 'number' || !Number.isFinite(parsed['updatedAt'])) return corrupt('Git checkpoint boundary file team or timestamp is invalid')
  if (!Array.isArray(parsed['entries']) || parsed['entries'].length > RECOVERY_MAX_GIT_BOUNDARIES) return corrupt('Git checkpoint boundary entries are invalid')
  const entries: RecoveryGitCheckpointBoundary[] = []
  for (const entry of parsed['entries']) {
    if (!isRecord(entry) || typeof entry['worktreeId'] !== 'string' || entry['worktreeId'].length === 0 || entry['worktreeId'].length > 256 || /[\u0000-\u001f\u007f]/.test(entry['worktreeId']) || typeof entry['commit'] !== 'string' || !GIT_COMMIT_PATTERN.test(entry['commit']) || typeof entry['committed'] !== 'boolean' || typeof entry['recordedAt'] !== 'number' || !Number.isFinite(entry['recordedAt'])) return corrupt('Git checkpoint boundary entry is invalid')
    entries.push({ worktreeId: entry['worktreeId'], commit: entry['commit'], committed: entry['committed'], recordedAt: entry['recordedAt'] })
  }
  const expected = sideEffectSha256({ schema: RECOVERY_GIT_BOUNDARIES_SCHEMA, version: RECOVERY_GIT_BOUNDARIES_VERSION, teamId, updatedAt: parsed['updatedAt'], entries })
  if (parsed['digest'] !== expected) return corrupt('Git checkpoint boundary checksum mismatch')
  return entries
}

interface DurableRecoveryWorktreeRecord {
  readonly version: number
  readonly id: string
  readonly memberId: string
  readonly repositoryRoot: string
  readonly gitCommonDir: string
  readonly path: string
  readonly state: string
  readonly createdAt: string
  readonly updatedAt: string
}

function parseRecoveryWorktreeRecord(id: string, raw: string): DurableRecoveryWorktreeRecord {
  const invalid = (): never => { throw new RecoveryIntegrationError('worktree_record_invalid', `durable worktree record ${id} is invalid`) }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return invalid() }
  if (!isRecord(parsed) || parsed['version'] !== 1 || parsed['id'] !== id) return invalid()
  for (const key of ['memberId', 'repositoryRoot', 'gitCommonDir', 'path', 'state', 'createdAt', 'updatedAt'] as const) {
    if (typeof parsed[key] !== 'string' || (parsed[key] as string).trim() === '') return invalid()
  }
  if (!isAbsolute(parsed['path'] as string) || !isAbsolute(parsed['repositoryRoot'] as string) || !isAbsolute(parsed['gitCommonDir'] as string)) return invalid()
  if (!(WORKTREE_STATES as readonly string[]).includes(parsed['state'] as string)) return invalid()
  return {
    version: 1, id, memberId: parsed['memberId'] as string, repositoryRoot: parsed['repositoryRoot'] as string,
    gitCommonDir: parsed['gitCommonDir'] as string, path: parsed['path'] as string, state: parsed['state'] as string,
    createdAt: parsed['createdAt'] as string, updatedAt: parsed['updatedAt'] as string,
  }
}

function worktreeRecordOwner(record: DurableRecoveryWorktreeRecord): { teamId: string; memberName: string } {
  try {
    const value: unknown = JSON.parse(record.memberId)
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && value[0] !== '' && typeof value[1] === 'string' && value[1] !== '') return { teamId: value[0], memberName: value[1] }
  } catch { /* reported below */ }
  throw new RecoveryIntegrationError('worktree_record_invalid', `durable worktree record ${record.id} has no valid team/member owner`)
}

function existingCanonicalRecoveryPath(value: string): string {
  return realpathSync.native(resolve(value))
}

/**
 * Runtime integration for explicit file pre-image journaling.
 *
 * It hooks only the host's managed `write`, `edit` and `apply_patch` tools for
 * agents that are current participants of a team. Before such a call executes,
 * the target's current bytes are durably journaled as a pending receipt. After
 * the call, a non-error result commits the receipt and any error/missing result
 * marks it `unknown` (never silently restored). Shell, network and MCP effects
 * are not observed and cannot be restored by this runtime.
 */
export class RecoveryRuntime {
  readonly stateDir: string
  readonly maxRetainedBlobs?: number
  readonly maxBlobBytes?: number
  readonly maxPending: number
  /** Resolved worktree metadata root supplied by the worktree engine; undefined selects <gitCommonDir>/agent-teams. */
  readonly worktreeStateDir?: string
  hooksInstalled = false
  private readonly journals = new Map<string, Promise<CachedJournal>>()
  private readonly pending = new Map<string, PendingMutation>()
  private readonly gitBoundaryWrites = new Map<string, Promise<void>>()
  private closed = false

  constructor(private readonly ctx: RecoveryContextLike, config: RecoveryRuntimeConfig) {
    if (typeof config.stateDir !== 'string' || config.stateDir.trim() === '') throw new RecoveryIntegrationError('invalid_config', 'stateDir is required')
    this.stateDir = config.stateDir
    if (config.worktreeStateDir !== undefined) {
      if (typeof config.worktreeStateDir !== 'string' || config.worktreeStateDir.trim() === '' || !isAbsolute(config.worktreeStateDir)) throw new RecoveryIntegrationError('invalid_config', 'worktreeStateDir must be an absolute path when provided')
      this.worktreeStateDir = resolve(config.worktreeStateDir)
    }
    this.maxRetainedBlobs = config.maxRetainedBlobs
    this.maxBlobBytes = config.maxBlobBytes
    this.maxPending = typeof config.maxPending === 'number' && Number.isSafeInteger(config.maxPending) && config.maxPending > 0 ? config.maxPending : RECOVERY_MAX_PENDING
  }

  private warn(message: string): void {
    try { this.ctx.logger.warn(message) } catch { /* logging must never break tool execution */ }
  }

  /** Locate the primary checkout's Git top level and common directory without running Git or trusting a model-supplied path. */
  private async gitLayout(primary: string): Promise<{ top: string; commonDir: string } | undefined> {
    let current = primary
    while (true) {
      const dot = join(current, '.git')
      try {
        const info = await stat(dot)
        if (info.isDirectory()) return { top: existingCanonicalRecoveryPath(current), commonDir: existingCanonicalRecoveryPath(dot) }
        if (info.isFile()) {
          const match = /^gitdir:\s*(.+?)\s*$/im.exec(await readFile(dot, 'utf8'))
          if (match !== null) {
            const rawAdmin = match[1] as string
            const admin = existingCanonicalRecoveryPath(isAbsolute(rawAdmin) ? rawAdmin : resolve(current, rawAdmin))
            let commonDir = admin
            try { commonDir = existingCanonicalRecoveryPath(resolve(admin, (await readFile(join(admin, 'commondir'), 'utf8')).trim())) } catch (error) {
              if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
            }
            return { top: existingCanonicalRecoveryPath(current), commonDir }
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      }
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
  }

  private async worktreeRecordsContext(primary: string, required: boolean): Promise<{ dir: string; layout: { top: string; commonDir: string } } | undefined> {
    const layout = await this.gitLayout(primary)
    if (layout === undefined) {
      if (required) throw new RecoveryIntegrationError('worktree_record_unavailable', 'The primary workspace is not a Git checkout, so bound worktree records cannot be verified')
      return undefined
    }
    const stateDir = this.worktreeStateDir ?? join(layout.commonDir, 'agent-teams')
    return { dir: join(stateDir, 'records'), layout }
  }

  private async readRecoveryWorktreeRecord(primary: string, id: string): Promise<DurableRecoveryWorktreeRecord> {
    const context = await this.worktreeRecordsContext(primary, true) as { dir: string; layout: { top: string; commonDir: string } }
    let raw: string
    try { raw = await readFile(join(context.dir, `${id}.json`), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') throw new RecoveryIntegrationError('worktree_not_found', `durable worktree record ${id} was not found`)
      throw new RecoveryIntegrationError('worktree_record_unavailable', `durable worktree record ${id} could not be read: ${errorMessage(error)}`)
    }
    return parseRecoveryWorktreeRecord(id, raw)
  }

  private async listRecoveryWorktreeRecords(recordsDir: string): Promise<DurableRecoveryWorktreeRecord[]> {
    let names: string[]
    try { names = (await readdir(recordsDir, { withFileTypes: true })).filter(entry => entry.isFile() && WORKTREE_ID_PATTERN.test(entry.name.replace(/\.json$/, '')) && entry.name.endsWith('.json')).map(entry => entry.name) } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return []
      throw new RecoveryIntegrationError('worktree_record_unavailable', `durable worktree records could not be listed: ${errorMessage(error)}`)
    }
    const records: DurableRecoveryWorktreeRecord[] = []
    for (const name of names.sort()) {
      const id = name.slice(0, -'.json'.length)
      let raw: string
      try { raw = await readFile(join(recordsDir, name), 'utf8') } catch (error) { throw new RecoveryIntegrationError('worktree_record_unavailable', `durable worktree record ${id} could not be read: ${errorMessage(error)}`) }
      records.push(parseRecoveryWorktreeRecord(id, raw))
    }
    return records
  }

  /** Validate that a durable, ready engine record still owns the exact repository/checkout boundary we are about to use. */
  private async verifyRecoveryWorktreeRecord(primary: string, record: DurableRecoveryWorktreeRecord, expected: { teamId: string; memberName?: string; root?: string }): Promise<{ teamId: string; memberName: string }> {
    const context = await this.worktreeRecordsContext(primary, true) as { dir: string; layout: { top: string; commonDir: string } }
    const owner = worktreeRecordOwner(record)
    if (owner.teamId !== expected.teamId || (expected.memberName !== undefined && owner.memberName !== expected.memberName)) throw new RecoveryIntegrationError('worktree_boundary_violation', `worktree ${record.id} is not bound to this team member`)
    if (record.state !== 'ready') throw new RecoveryIntegrationError('worktree_not_active', `worktree ${record.id} is ${record.state}, not an active ready worktree`)
    let repositoryRoot: string
    let gitCommonDir: string
    let checkout: string
    try { repositoryRoot = existingCanonicalRecoveryPath(record.repositoryRoot); gitCommonDir = existingCanonicalRecoveryPath(record.gitCommonDir); checkout = existingCanonicalRecoveryPath(record.path) } catch (error) {
      throw new RecoveryIntegrationError('worktree_checkout_unavailable', `worktree ${record.id} is no longer available on disk: ${errorMessage(error)}`)
    }
    if (repositoryRoot !== context.layout.top || gitCommonDir !== context.layout.commonDir) throw new RecoveryIntegrationError('worktree_boundary_violation', `worktree ${record.id} belongs to a different repository`)
    if (expected.root !== undefined && checkout !== expected.root) throw new RecoveryIntegrationError('worktree_boundary_violation', `worktree ${record.id} checkout does not match the admitted member workspace`)
    return owner
  }

  /** A member with a ready bound worktree must not silently write through the primary checkout instead. */
  private async assertPrimaryNotSubstituted(primary: string, teamId: string, ownerId: string, team: Awaited<ReturnType<typeof findTeamByParticipant>>): Promise<void> {
    const member = team?.members.find(candidate => candidate.id === ownerId && candidate.status !== 'removed')
    if (member === undefined) return
    const context = await this.worktreeRecordsContext(primary, false)
    if (context === undefined) return
    for (const record of await this.listRecoveryWorktreeRecords(context.dir)) {
      if (record.state !== 'ready') continue
      const owner = worktreeRecordOwner(record)
      if (owner.teamId === teamId && owner.memberName === member.name) throw new RecoveryIntegrationError('worktree_cwd_mismatch', 'This team member is bound to a ready linked worktree; managed file tools must run in that bound checkout, not the primary workspace')
    }
  }

  /** Register tools/pre-execute and tools/post-execute hooks. Never throws for a missing hook. */
  install(): void {
    const pre = async (exec: ToolExecLike, next: () => Promise<ToolVerdictLike>): Promise<ToolVerdictLike> => {
      const verdict = await next()
      if (!isRecord(verdict) || verdict.kind !== 'allow') return verdict
      if (typeof exec.name !== 'string' || !(RECOVERY_MANAGED_TOOL_NAMES as readonly string[]).includes(exec.name)) return verdict
      if (this.closed) return recoveryDeny('AgentTeams recovery runtime is closed; journaled tool execution is unavailable', 'recovery_closed')
      let participant: ParticipantTarget | undefined
      try { participant = await this.resolveParticipant(exec) } catch (error) {
        this.warn(`agent-teams: recovery participant lookup failed: ${errorMessage(error)}`)
        // A bound worktree is journaled only after its exact binding, active
        // membership and durable ready record agree. Any mismatch fails closed.
        if (error instanceof RecoveryIntegrationError) return recoveryDeny(error.message, error.code)
        return recoveryDeny('Could not verify team participation for file-effect journaling', 'recovery_participant_unavailable')
      }
      if (participant === undefined) return verdict
      try {
        await this.prepareMutation(participant, exec)
        return verdict
      } catch (error) {
        this.warn(`agent-teams: file-effect pre-image journaling refused the tool call: ${errorMessage(error)}`)
        return recoveryDeny(`File-effect journaling could not record the pre-image: ${errorMessage(error)}`, errorCode(error) ?? 'recovery_prepare_failed')
      }
    }
    const post = async (exec: ToolExecLike, result: ToolResultLike, next: () => Promise<unknown>): Promise<unknown> => {
      let decision: unknown
      try {
        decision = await next()
      } catch (error) {
        await this.settlePending(exec, 'unknown', 'tool_post_hook_threw')
        throw error
      }
      const outcome = isRecord(result) && result.isError === false ? 'commit' : 'unknown'
      await this.settlePending(exec, outcome, outcome === 'unknown' ? 'tool_failed_or_result_unconfirmed' : 'tool_succeeded')
      return decision
    }
    try {
      if (typeof this.ctx.on !== 'function') { this.warn('agent-teams: recovery hooks unavailable: host ctx.on is not a function; file effects will not be journaled'); return }
      const hostEvents = this.ctx as unknown as { on: (event: string, listener: unknown) => unknown }
      hostEvents.on('tools/pre-execute', pre)
      hostEvents.on('tools/post-execute', post)
      this.hooksInstalled = true
    } catch (error) {
      this.hooksInstalled = false
      this.warn(`agent-teams: recovery hooks could not be installed; file effects will not be journaled: ${errorMessage(error)}`)
    }
  }

  private async resolveParticipant(exec: ToolExecLike): Promise<ParticipantTarget | undefined> {
    const ownerId = exec.agent?.id
    if (typeof ownerId !== 'string' || ownerId === '') return undefined
    const rawCwd = exec.agent?.session?.header?.cwd
    const cwdInput = typeof rawCwd === 'string' && rawCwd.trim() !== '' ? rawCwd : process.cwd()
    let root: string
    try { root = realpathSync.native(resolve(cwdInput)) } catch { return undefined }
    const canonical = canonicalTeamWorkspace(root)
    // The host-admitted cwd is canonicalized above. For a linked checkout we do
    // not trust a cached primary mapping or any model-provided path: a fresh
    // durable binding and engine record must agree on the exact checkout.
    if (canonical !== root || isLinkedWorktreeCheckout(root)) {
      const binding = readWorktreeWorkspaceBinding(root)
      if (binding === undefined) throw new RecoveryIntegrationError('worktree_binding_invalid', 'This linked checkout has no valid durable team worktree binding; managed file tools are refused')
      if (binding.path !== root || binding.primaryWorkspace === root || canonical !== binding.primaryWorkspace) throw new RecoveryIntegrationError('worktree_binding_invalid', 'The linked checkout binding does not resolve to its own primary workspace; managed file tools are refused')
      if (binding.memberId === undefined) throw new RecoveryIntegrationError('worktree_binding_incomplete', 'The bound worktree is not yet attached to a member session id; managed file tools are refused')
      if (binding.memberId !== ownerId) throw new RecoveryIntegrationError('worktree_binding_mismatch', 'This member session is not the child bound to this linked worktree')
      const primary = binding.primaryWorkspace
      const stateRoot = join(primary, this.stateDir)
      const team = await findTeamByParticipant(stateRoot, ownerId)
      if (team === undefined) return undefined
      const teamId = validateTeamId(team.id)
      if (teamId !== binding.teamId) throw new RecoveryIntegrationError('worktree_binding_mismatch', 'The worktree binding names a different team than the participating member')
      const member = team.members.find(candidate => candidate.id === ownerId && candidate.status !== 'removed')
      if (member === undefined || member.name !== binding.memberName) throw new RecoveryIntegrationError('worktree_binding_mismatch', 'The worktree binding names a different team member than the active child session')
      if (!WORKTREE_ID_PATTERN.test(binding.worktreeId)) throw new RecoveryIntegrationError('worktree_binding_invalid', 'The worktree binding has an invalid worktree id')
      const record = await this.readRecoveryWorktreeRecord(primary, binding.worktreeId)
      await this.verifyRecoveryWorktreeRecord(primary, record, { teamId, memberName: binding.memberName, root })
      const baseDir = join(stateRoot, teamId, RECOVERY_JOURNAL_DIR, RECOVERY_WORKTREE_NAMESPACE, binding.worktreeId)
      return { ownerId, root, workspaceRoot: root, stateRoot, teamId, baseDir, journalDir: join(baseDir, 'journal'), worktreeId: binding.worktreeId }
    }
    const stateRoot = join(canonical, this.stateDir)
    const team = await findTeamByParticipant(stateRoot, ownerId)
    if (team === undefined) return undefined
    const teamId = validateTeamId(team.id)
    await this.assertPrimaryNotSubstituted(canonical, teamId, ownerId, team)
    const baseDir = join(stateRoot, teamId, RECOVERY_JOURNAL_DIR)
    return { ownerId, root: canonical, workspaceRoot: canonical, stateRoot, teamId, baseDir, journalDir: join(baseDir, 'journal') }
  }

  private async openJournal(target: ParticipantTarget): Promise<CachedJournal> {
    const journal = await SideEffectJournal.open({
      dir: target.journalDir,
      root: target.workspaceRoot,
      ...(this.maxRetainedBlobs === undefined ? {} : { maxRetainedBlobs: this.maxRetainedBlobs }),
      ...(this.maxBlobBytes === undefined ? {} : { maxBlobBytes: this.maxBlobBytes }),
    })
    // A fresh owner session means any still-pending receipt belongs to an
    // earlier process (or handle) whose post-execute outcome was never observed.
    try {
      if (journal.unconfirmedReceipts().length > 0) {
        await journal.recoverUnconfirmedReceipts({ reason: 'process_reopened_without_receipt_settlement' })
      }
    } catch (error) {
      await journal.close().catch(() => undefined)
      throw error
    }
    return { target, journal }
  }

  private getJournal(target: ParticipantTarget): Promise<CachedJournal> {
    const existing = this.journals.get(target.journalDir)
    if (existing !== undefined) return existing
    const opening = this.openJournal(target)
    this.journals.set(target.journalDir, opening)
    opening.catch(() => { if (this.journals.get(target.journalDir) === opening) this.journals.delete(target.journalDir) })
    return opening
  }

  private async refreshJournal(cached: CachedJournal): Promise<CachedJournal> {
    const dir = cached.target.journalDir
    const current = this.journals.get(dir)
    if (current !== undefined) {
      const resolved = await current.catch(() => undefined)
      if (resolved !== undefined && resolved !== cached) return resolved
    }
    this.journals.delete(dir)
    await cached.journal.close().catch(() => undefined)
    return this.getJournal(cached.target)
  }

  private async markUnknownWithRefresh(cached: CachedJournal, receiptId: string, reason: string): Promise<SideEffectReceipt> {
    try { return await cached.journal.markSideEffectUnknown(receiptId, reason) } catch (error) {
      if (errorCode(error) !== 'journal_stale') throw error
      const fresh = await this.refreshJournal(cached)
      return fresh.journal.markSideEffectUnknown(receiptId, reason)
    }
  }

  private async prepareMutation(participant: ParticipantTarget, exec: ToolExecLike): Promise<void> {
    const callId = typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined
    if (callId === undefined) throw new RecoveryIntegrationError('missing_call_id', 'managed tool call has no callId for receipt correlation')
    const key = `${participant.ownerId}|${callId}`
    if (this.pending.has(key)) throw new RecoveryIntegrationError('duplicate_call', 'a journaled execution for this call is already pending')
    const toolName = exec.name as string
    // The real DSH tool pipeline passes ToolExecutionInput.arguments to both
    // tools/pre-execute and tools/post-execute. Never read a different alias:
    // silently losing the argument object denies every real managed edit.
    const planned = planManagedFileMutations(toolName, exec.arguments, participant.workspaceRoot)
    const cached = await this.getJournal(participant)
    const prepared: string[] = []
    try {
      for (const item of planned) {
        const operation = item.operation
        const receiptId = randomUUID()
        if (toolName === 'write') {
          // A write may create a new file or overwrite an existing one. The
          // journal refuses modify for an absent target with pre_image_state_mismatch
          // (nothing is persisted in that case), so retry the same receipt id as create.
          try {
            await cached.journal.prepareFileEffect({ id: receiptId, operation: 'modify', target: item.target, intent: `agent-teams:${toolName}:modify`, note: `tool:${toolName}` })
          } catch (error) {
            if (errorCode(error) === 'pre_image_state_mismatch') {
              await cached.journal.prepareFileEffect({ id: receiptId, operation: 'create', target: item.target, intent: `agent-teams:${toolName}:create`, note: `tool:${toolName}` })
            } else throw error
          }
          prepared.push(receiptId)
          continue
        }
        await cached.journal.prepareFileEffect({ id: receiptId, operation, target: item.target, intent: `agent-teams:${toolName}:${operation}`, note: `tool:${toolName}` })
        prepared.push(receiptId)
      }
    } catch (error) {
      for (const receiptId of prepared) {
        await cached.journal.markSideEffectUnknown(receiptId, 'prepare_failed_before_execution').catch(() => undefined)
      }
      throw error
    }
    const receiptId = prepared[0] as string
    const entry: PendingMutation = { key, receiptId, target: participant, ...(prepared.length > 1 ? { extraReceiptIds: prepared.slice(1) } : {}) }
    this.pending.set(key, entry)
    while (this.pending.size > this.maxPending) {
      const oldestKey = this.pending.keys().next().value as string | undefined
      if (oldestKey === undefined) break
      const evicted = this.pending.get(oldestKey)
      this.pending.delete(oldestKey)
      if (evicted !== undefined) {
        const receiptIds = [evicted.receiptId, ...(evicted.extraReceiptIds ?? [])]
        this.warn(`agent-teams: recovery pending table overflow; receipts ${receiptIds.join(', ')} marked unknown`)
        void (async () => {
          try {
            const cachedJournal = await this.getJournal(evicted.target)
            for (const receiptId of receiptIds) await this.markUnknownWithRefresh(cachedJournal, receiptId, 'pending_table_evicted')
          } catch (error) { this.warn(`agent-teams: could not mark evicted receipt unknown: ${errorMessage(error)}`) }
        })()
      }
    }
  }

  private async settlePending(exec: ToolExecLike, outcome: 'commit' | 'unknown', reason: string): Promise<void> {
    const ownerId = exec.agent?.id
    const callId = exec.callId
    if (typeof ownerId !== 'string' || typeof callId !== 'string') return
    const key = `${ownerId}|${callId}`
    const entry = this.pending.get(key)
    if (entry === undefined) return
    this.pending.delete(key)
    const extras = entry.extraReceiptIds ?? []
    let cached: CachedJournal
    try { cached = await this.getJournal(entry.target) } catch (error) {
      this.warn(`agent-teams: recovery settlement failed to open journal for receipt ${entry.receiptId}: ${errorMessage(error)}`)
      return
    }
    for (const receiptId of [entry.receiptId, ...extras]) {
      try {
        if (outcome === 'commit') {
          try { await cached.journal.commitSideEffect(receiptId) } catch (error) {
            if (errorCode(error) !== 'journal_stale') throw error
            cached = await this.refreshJournal(cached)
            try { await cached.journal.commitSideEffect(receiptId) } catch (retryError) {
              if (errorCode(retryError) !== 'receipt_terminal') throw retryError
            }
          }
        } else {
          try { await cached.journal.markSideEffectUnknown(receiptId, reason) } catch (error) {
            if (errorCode(error) !== 'journal_stale') throw error
            cached = await this.refreshJournal(cached)
            await cached.journal.markSideEffectUnknown(receiptId, reason)
          }
        }
      } catch (error) {
        this.warn(`agent-teams: recovery settlement failed for receipt ${receiptId}: ${errorMessage(error)}`)
        if (outcome === 'commit') {
          try { await this.markUnknownWithRefresh(cached, receiptId, 'post_commit_settlement_failed') } catch (markError) { this.warn(`agent-teams: could not mark receipt ${receiptId} unknown: ${errorMessage(markError)}`) }
        }
      }
    }
  }

  private async checkpointSummary(stateRoot: string, teamId: string): Promise<RecoveryCheckpointSummary> {
    try {
      const inspection = await readRecoveryCheckpoint(stateRoot, teamId)
      const checkpoint = inspection.checkpoint
      if (checkpoint === undefined) return { status: inspection.status, ...(inspection.reason === undefined ? {} : { reason: inspection.reason }), teamStateMutated: false }
      return {
        status: inspection.status,
        ...(inspection.reason === undefined ? {} : { reason: inspection.reason }),
        generation: checkpoint.generation,
        createdAt: checkpoint.createdAt,
        taskCount: checkpoint.frontier.tasks.length,
        readyTaskCount: checkpoint.frontier.readyTaskIds.length,
        openAttemptTaskCount: checkpoint.frontier.openAttemptTaskIds.length,
        completedTaskCount: checkpoint.frontier.completedTaskIds.length,
        cancelledTaskCount: checkpoint.frontier.cancelledTaskIds.length,
        memberCount: checkpoint.members.length,
        mailboxEntryCount: checkpoint.mailboxLedger.length,
        teamStateMutated: false,
      }
    } catch (error) {
      return { status: 'unavailable', reason: errorMessage(error), teamStateMutated: false }
    }
  }

  private receiptView(receipt: SideEffectReceipt): RecoveryReceiptView {
    const { intentDigest: _intentDigest, ...rest } = receipt
    const requiresForce = receipt.status === 'unknown' && receipt.postImage === undefined && receipt.expectedPostImage === undefined
    const restoreAvailable = receipt.status === 'committed' || receipt.status === 'unknown'
    return { ...rest, restoreAvailable, requiresForce }
  }

  private async readGitBoundaryEntries(baseDir: string, teamId: string): Promise<RecoveryGitCheckpointBoundary[]> {
    let raw: string
    try { raw = await readFile(join(baseDir, RECOVERY_GIT_BOUNDARIES_FILE), 'utf8') } catch (error) {
      if (errorCode(error) === 'ENOENT') return []
      throw error
    }
    return parseGitBoundaries(raw, teamId)
  }

  /**
   * Record an observation of a successful worktree checkpoint. This is a
   * durable audit annotation beside the journal, not a rollback instruction:
   * file rollback never rewrites Git history or moves a branch.
   */
  async recordGitCheckpointBoundary(input: RecoveryGitCheckpointInput): Promise<RecoveryGitCheckpointBoundary> {
    const teamId = validateTeamId(input.teamId)
    const invalid = (reason: string): never => { throw new RecoveryIntegrationError('invalid_request', reason) }
    if (typeof input.worktreeId !== 'string' || input.worktreeId.length === 0 || input.worktreeId.length > 256 || /[\u0000-\u001f\u007f]/.test(input.worktreeId)) invalid('worktreeId must be a nonempty bounded identifier without control characters')
    if (typeof input.commit !== 'string' || !GIT_COMMIT_PATTERN.test(input.commit)) invalid('commit must be a hexadecimal Git object id')
    if (typeof input.committed !== 'boolean') invalid('committed must be a boolean')
    if (input.recordedAt !== undefined && (typeof input.recordedAt !== 'number' || !Number.isFinite(input.recordedAt) || input.recordedAt < 0)) invalid('recordedAt must be a non-negative finite timestamp')
    const workspace = canonicalTeamWorkspace(input.workspace)
    const baseDir = join(workspace, this.stateDir, teamId, RECOVERY_JOURNAL_DIR)
    let entry: RecoveryGitCheckpointBoundary | undefined
    const previous = this.gitBoundaryWrites.get(baseDir) ?? Promise.resolve()
    const write = previous.catch(() => undefined).then(async () => {
      await mkdir(baseDir, { recursive: true })
      const existing = await this.readGitBoundaryEntries(baseDir, teamId)
      const recorded: RecoveryGitCheckpointBoundary = { worktreeId: input.worktreeId, commit: input.commit, committed: input.committed, recordedAt: input.recordedAt ?? Date.now() }
      const entries = [...existing, recorded].slice(-RECOVERY_MAX_GIT_BOUNDARIES)
      const updatedAt = Date.now()
      const body = { schema: RECOVERY_GIT_BOUNDARIES_SCHEMA, version: RECOVERY_GIT_BOUNDARIES_VERSION, teamId, updatedAt, entries }
      const digest = sideEffectSha256(body)
      await atomicRecoveryWrite(join(baseDir, RECOVERY_GIT_BOUNDARIES_FILE), canonicalSideEffectJson({ ...body, digest }) + '\n')
      entry = recorded
    })
    this.gitBoundaryWrites.set(baseDir, write)
    try { await write } finally { if (this.gitBoundaryWrites.get(baseDir) === write) this.gitBoundaryWrites.delete(baseDir) }
    return entry as RecoveryGitCheckpointBoundary
  }

  private async gitBoundarySummary(stateRoot: string, teamId: string): Promise<RecoveryGitCheckpointSummary> {
    const baseDir = join(stateRoot, teamId, RECOVERY_JOURNAL_DIR)
    try {
      const entries = await this.readGitBoundaryEntries(baseDir, teamId)
      return entries.length === 0 ? { status: 'empty', entries: [] } : { status: 'valid', entries }
    } catch (error) {
      return { status: 'unavailable', reason: `${errorCode(error) ?? 'git_boundaries_unavailable'}: ${errorMessage(error)}`, entries: [] }
    }
  }

  private recoveryScopeView(target: ParticipantTarget): RecoveryScope {
    return { kind: target.worktreeId === undefined ? 'primary' : 'worktree', worktreeId: target.worktreeId ?? null, root: target.workspaceRoot }
  }

  /** Resolve one exact journal namespace. A worktree scope must be a durable ready record owned by this team in this repository. */
  private async resolveRecoveryScope(input: { stateRoot: string; workspace: string; teamId: string; worktreeId?: unknown }): Promise<ParticipantTarget> {
    const teamId = validateTeamId(input.teamId)
    const primary = canonicalTeamWorkspace(input.workspace)
    const stateRoot = resolve(input.stateRoot)
    if (input.worktreeId === undefined) {
      return { ownerId: 'recovery-scope', root: primary, workspaceRoot: primary, stateRoot, teamId, baseDir: join(stateRoot, teamId, RECOVERY_JOURNAL_DIR), journalDir: join(stateRoot, teamId, RECOVERY_JOURNAL_DIR, 'journal') }
    }
    if (typeof input.worktreeId !== 'string' || !WORKTREE_ID_PATTERN.test(input.worktreeId)) throw new RecoveryIntegrationError('invalid_request', 'worktreeId must be an exact durable worktree id')
    const worktreeId = input.worktreeId
    const record = await this.readRecoveryWorktreeRecord(primary, worktreeId)
    let root: string
    try { root = existingCanonicalRecoveryPath(record.path) } catch (error) { throw new RecoveryIntegrationError('worktree_checkout_unavailable', `worktree ${worktreeId} is no longer available on disk: ${errorMessage(error)}`) }
    await this.verifyRecoveryWorktreeRecord(primary, record, { teamId, root })
    if (root === primary) throw new RecoveryIntegrationError('worktree_boundary_violation', 'A worktree journal scope cannot point at the primary checkout')
    const baseDir = join(stateRoot, teamId, RECOVERY_JOURNAL_DIR, RECOVERY_WORKTREE_NAMESPACE, worktreeId)
    return { ownerId: 'recovery-scope', root, workspaceRoot: root, stateRoot, teamId, baseDir, journalDir: join(baseDir, 'journal'), worktreeId }
  }

  /** Read-only snapshot of file-effect receipts, the recovery checkpoint summary and the explicit non-reversible boundary. */
  async recoverySnapshot(input: { stateRoot: string; workspace: string; teamId: string; worktreeId?: string }): Promise<RecoverySnapshot> {
    const teamId = validateTeamId(input.teamId)
    const stateRoot = resolve(input.stateRoot)
    const target = await this.resolveRecoveryScope({ stateRoot, workspace: input.workspace, teamId, ...(input.worktreeId === undefined ? {} : { worktreeId: input.worktreeId }) })
    const journalDir = target.journalDir
    let inspection: SideEffectJournalInspection
    try { inspection = await inspectSideEffectJournal(journalDir) } catch (error) {
      inspection = { status: 'corrupt', dir: journalDir, generation: 0, revisionDigest: null, receiptCount: 0, pendingReceiptIds: [], reason: errorMessage(error) }
    }
    const receipts = (inspection.receipts ?? []).map(receipt => this.receiptView(receipt))
    const checkpoint = await this.checkpointSummary(stateRoot, teamId)
    const gitCheckpoints = await this.gitBoundarySummary(stateRoot, teamId)
    return {
      schema: RECOVERY_SNAPSHOT_SCHEMA,
      version: SIDE_EFFECT_JOURNAL_VERSION,
      generatedAt: Date.now(),
      teamId,
      scope: this.recoveryScopeView(target),
      journal: {
        status: inspection.status,
        generation: inspection.generation,
        revisionDigest: inspection.revisionDigest,
        receiptCount: inspection.receiptCount,
        pendingReceiptIds: [...inspection.pendingReceiptIds],
        ...(inspection.reason === undefined ? {} : { reason: inspection.reason }),
      },
      receipts,
      unconfirmedReceiptIds: [...inspection.pendingReceiptIds],
      checkpoint,
      gitCheckpoints,
      classifications: listSideEffectClassifications(),
      boundary: SIDE_EFFECT_RECOVERY_BOUNDARY,
      managedTools: [...RECOVERY_MANAGED_TOOL_NAMES],
      hooksInstalled: this.hooksInstalled,
      note: 'Only explicitly prepared regular-file targets are journaled and restorable. Pending receipts are in flight and cannot be rolled back. Shell, network and MCP effects are untracked and cannot be restored. Checkpoint data is summarized read-only; team tasks and attempts are never reopened here. Git checkpoint entries are durable observations only; file rollback never rewrites Git history. This snapshot covers exactly the reported journal scope: no primary or sibling-worktree receipts are combined.',
    }
  }

  /**
   * Explicit rollback of committed/unknown receipts. Never called implicitly.
   * Requires force to overwrite a target whose post-image baseline is unknown.
   */
  async rollback(input: { stateRoot: string; workspace: string; teamId: string; receiptIds: readonly string[]; force?: boolean; worktreeId?: string }): Promise<RecoveryRollbackResult> {
    const teamId = validateTeamId(input.teamId)
    if (!Array.isArray(input.receiptIds) || input.receiptIds.length === 0 || input.receiptIds.length > 64) throw new RecoveryIntegrationError('invalid_request', 'receiptIds must contain between 1 and 64 receipt ids')
    if (new Set(input.receiptIds).size !== input.receiptIds.length) throw new RecoveryIntegrationError('invalid_request', 'receiptIds must not contain duplicates')
    for (const id of input.receiptIds) if (typeof id !== 'string' || !SIDE_EFFECT_RECEIPT_ID_PATTERN.test(id)) throw new RecoveryIntegrationError('invalid_request', 'receiptIds contains an invalid id')
    if (input.force !== undefined && typeof input.force !== 'boolean') throw new RecoveryIntegrationError('invalid_request', 'force must be a boolean')
    // Receipts store root-relative targets, so the journal must be reopened
    // against the same canonical root and per-worktree namespace that the hooks journaled under.
    const target = await this.resolveRecoveryScope({ stateRoot: input.stateRoot, workspace: input.workspace, teamId, ...(input.worktreeId === undefined ? {} : { worktreeId: input.worktreeId }) })
    const generatedAt = Date.now()
    const base = { schema: RECOVERY_ROLLBACK_SCHEMA, version: SIDE_EFFECT_JOURNAL_VERSION, scope: this.recoveryScopeView(target), force: input.force === true, boundary: SIDE_EFFECT_RECOVERY_BOUNDARY } as const
    let cached: CachedJournal
    try { cached = await this.getJournal(target) } catch (error) {
      return { ...base, generatedAt, ok: false, status: 'refused', code: errorCode(error) ?? 'journal_unavailable', error: errorMessage(error), results: [] }
    }
    const missing = input.receiptIds.filter(id => cached.journal.getReceipt(id) === undefined)
    if (missing.length > 0) {
      return { ...base, generatedAt, ok: false, status: 'not_found', code: 'receipt_not_found', error: 'One or more receipts were not found in the selected journal scope; nothing was restored.', results: missing.map(receiptId => ({ receiptId, status: 'refused' as const, changed: false, code: 'receipt_not_found', message: 'receipt does not exist in the selected team journal scope' })) }
    }
    // Move/create-like operations roll back newest first; ids break ties deterministically.
    const ordered = [...input.receiptIds].sort((a, b) => {
      const ra = cached.journal.getReceipt(a) as SideEffectReceipt
      const rb = cached.journal.getReceipt(b) as SideEffectReceipt
      return rb.preparedAt - ra.preparedAt || (a > b ? -1 : a < b ? 1 : 0)
    })
    const results: RecoveryRollbackItem[] = []
    let firstFailure: { code: string; message: string } | undefined
    for (const receiptId of ordered) {
      const receipt = cached.journal.getReceipt(receiptId) as SideEffectReceipt
      if (receipt.status === 'pending') {
        const inFlight = [...this.pending.values()].some(entry => entry.receiptId === receiptId || (entry.extraReceiptIds?.includes(receiptId) ?? false))
        const code = inFlight ? 'receipt_in_flight' : 'receipt_pending_unconfirmed'
        const message = inFlight ? 'The tool call is still running; wait for its post-execute outcome before rolling back.' : 'The receipt is still pending and was not settled; explicit rollback does not race an unsettled effect.'
        results.push({ receiptId, status: 'refused', changed: false, code, message })
        firstFailure ??= { code, message }
        continue
      }
      try {
        let restored: SideEffectRestoreResult | undefined
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try { restored = await cached.journal.restoreSideEffect(receiptId, { force: input.force === true }); break } catch (error) {
            if (errorCode(error) === 'journal_stale' && attempt === 0) { cached = await this.refreshJournal(cached); continue }
            throw error
          }
        }
        if (restored === undefined) throw new RecoveryIntegrationError('restore_unavailable', 'restore did not complete')
        results.push({ receiptId, status: restored.outcome, changed: restored.changed, receipt: restored.receipt })
      } catch (error) {
        const code = errorCode(error) ?? 'restore_failed'
        const message = errorMessage(error)
        results.push({ receiptId, status: 'refused', changed: false, code, message })
        firstFailure ??= { code, message }
      }
    }
    const ok = firstFailure === undefined && results.every(item => item.status !== 'refused')
    return { ...base, generatedAt, ok, status: ok ? 'completed' : 'refused', ...(firstFailure === undefined ? {} : { code: firstFailure.code, error: firstFailure.message }), results }
  }

  /** Close journals after marking any still-pending in-process receipts unknown. Never restores implicitly. */
  async close(): Promise<void> {
    this.closed = true
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) {
      const receiptIds = [entry.receiptId, ...(entry.extraReceiptIds ?? [])]
      try {
        const cached = await this.getJournal(entry.target)
        for (const receiptId of receiptIds) {
          try { await this.markUnknownWithRefresh(cached, receiptId, 'runtime_closed_before_receipt_settlement') } catch (error) { this.warn(`agent-teams: could not mark pending receipt ${receiptId} unknown on close: ${errorMessage(error)}`) }
        }
      } catch (error) { this.warn(`agent-teams: could not mark ${receiptIds.length} pending receipts unknown on close: ${errorMessage(error)}`) }
    }
    await Promise.allSettled([...this.gitBoundaryWrites.values()])
    const openings = [...this.journals.values()]
    this.journals.clear()
    for (const opening of openings) {
      try { const cached = await opening; await cached.journal.close() } catch { /* failed opens have nothing to close */ }
    }
  }
}

/** Create the recovery runtime and install its hooks. Hook installation never throws. */
export function installRecoveryRuntime(ctx: Context, config: RecoveryRuntimeConfig): RecoveryRuntime {
  const runtime = new RecoveryRuntime(ctx as unknown as RecoveryContextLike, config)
  runtime.install()
  return runtime
}

// Re-export the classification helper for routes that need to reject non-file surfaces with an explicit explanation.
export { classifySideEffect }
