/**
 * Detached background execution, stall watchdog and restart-safe resume for
 * AgentTeams v0.5.
 *
 * Design boundaries:
 * - A BackgroundSupervisor is the host-side control plane. It stores approved
 *   run plans, steps, leases, events, alerts and digests in the t6 durable
 *   SQLite store. It starts real detached Node worker processes with stdio
 *   ignored and never kills them when the host object closes.
 * - Each run has a real OS lock (t6 os-lock) held by the executing worker,
 *   plus a durable, monotonically fenced lease. The kernel lock excludes a
 *   second live worker; the durable lease prevents takeover before expiry and
 *   fences every worker write so a revoked/stale worker cannot commit.
 * - Effects are at-most-once by default. A step is durably marked running
 *   BEFORE the executor is invoked. Completion and cursor advance commit in one
 *   transaction AFTER the executor returns. A crash while a step is running is
 *   recovered as `unknown` and blocks the run unless the plan explicitly
 *   declares the step retrySafe or an operator resolves the uncertainty.
 *   Steps already durably completed are never invoked again.
 * - Heartbeats are durable lease renewals. tickWatchdog() detects stale or
 *   expired leases and writes deduplicated durable alerts and periodic digests.
 *   A separate CLI `watchdog` process or startWatchdogDetached() can keep
 *   watching after the UI/host exits. Surviving an OS process-tree/JOB kill
 *   is a host policy outside this module: use the external CLI worker path.
 * - Logs are bounded per run on disk. Events, alerts and digests are durable
 *   records and are not automatically pruned here.
 * @module dsh-agent-teams/background-supervisor
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DurableStateError, durableCanonicalJson, openDurableStateStore } from './durable-state.ts'
import type { DurableStateStore, DurableTransaction } from './durable-state.ts'
import { OsLockError, acquireOsLock, osLockPathFor } from './os-lock.ts'
import type { OsLockHandle } from './os-lock.ts'

export const BACKGROUND_SUPERVISOR_FORMAT = 'agent-teams-background-supervisor@1'
export const BACKGROUND_RUN_SCHEMA = 'agent-teams-background-run'
export const BACKGROUND_STEP_SCHEMA = 'agent-teams-background-step'
export const BACKGROUND_EVENT_SCHEMA = 'agent-teams-background-event'
export const BACKGROUND_ALERT_SCHEMA = 'agent-teams-background-alert'
export const BACKGROUND_DIGEST_SCHEMA = 'agent-teams-background-digest'
export const BACKGROUND_SUPERVISOR_VERSION = 1
export const BACKGROUND_DEFAULT_LEASE_MS = 15_000
export const BACKGROUND_DEFAULT_HEARTBEAT_MS = 2_000
export const BACKGROUND_DEFAULT_STALL_AFTER_MS = 8_000
export const BACKGROUND_DEFAULT_DIGEST_INTERVAL_MS = 60_000
export const BACKGROUND_DEFAULT_MAX_LOG_BYTES = 256 * 1024
export const BACKGROUND_MAX_STEPS = 500
export const BACKGROUND_LOGS_KEPT = 2
export const BACKGROUND_EXECUTOR_FACTORY_EXPORT = 'createBackgroundExecutor'
export const BACKGROUND_EXIT = Object.freeze({ ok: 0, runFailed: 1, leaseRejected: 2, internalError: 3, blocked: 4, fenceLost: 5, invalid: 64 })
export const BACKGROUND_LIMITATIONS: readonly string[] = Object.freeze([
  'Detached means a separate Node process in its own process group with stdio ignored. Closing the host or renderer does not kill it, but an Electron/OS shutdown, Job Object, container teardown or taskkill /T may kill the whole process tree. No OS process survives host shutdown; use the external CLI worker path under a service manager for that case.',
  'The module does not execute agent-team turns itself. A trusted executor adapter module runs each approved step; the backend owns what a step does and must pass approval metadata it actually obtained. The approval record is host attestation, not a cryptographic proof of who clicked approve.',
  'Effects are at-most-once, not exactly-once. A crash after an external effect but before the completion commit leaves the step unknown and blocked. retrySafe must only be set for genuinely idempotent steps. Resuming an explicitly retried unknown step can repeat its effect.',
  'Pause, cancel and graceful stop are observed at step/heartbeat boundaries through the AbortSignal. Cooperative adapters should honor the signal. A forced stop revokes the lease and kills the worker process; code already running inside the worker cannot be rolled back by this module.',
  'Leases and OS locks serialize cooperating workers on one local host/filesystem. They are not a distributed lock for NFS/SMB, containers sharing a path, or non-cooperating processes.',
  'Heartbeat age uses wall-clock time. A blocked event loop, suspended process or clock jump can look like a stall; alerts are notifications, never proof of death, and no live kernel lock is stolen by the watchdog.',
  'Events, alerts and digests grow until an external retention policy prunes them. Only per-run log files are hard-bounded by this module.',
  'A crash while idle between steps resumes at the next pending cursor. A crash during a non-retrySafe step blocks for explicit reconciliation; it is never silently retried.',
])
export const BACKGROUND_LOG_LIMITATIONS = 'Logs are local files capped at maxBytes each with one rotated predecessor; older history is discarded. Log messages are caller-supplied and are not secret-scrubbed.'

const NS_RUNS = 'background-runs'
const NS_STEPS = 'background-steps'
const NS_EVENTS = 'background-events'
const NS_ALERTS = 'background-alerts'
const NS_DIGESTS = 'background-digests'
const NS_META = 'background-meta'
const HOST_ACTOR = 'background-supervisor'
const WORKER_ACTOR = 'background-worker'
const WATCHDOG_ACTOR = 'background-watchdog'
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/
const WORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/
const STEP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const EXPORT_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,79}$/
const TERMINAL_STATUSES: readonly BackgroundRunStatus[] = Object.freeze(['completed', 'cancelled', 'failed'])

export type BackgroundRunStatus = 'queued' | 'running' | 'paused' | 'stopped' | 'cancelling' | 'cancelled' | 'completed' | 'failed' | 'blocked'
export type BackgroundStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled'
export type BackgroundJsonValue = null | boolean | number | string | BackgroundJsonValue[] | { [key: string]: BackgroundJsonValue }
export type BackgroundAlertSeverity = 'warning' | 'critical'
export type BackgroundAlertStatus = 'open' | 'acknowledged'
export type BackgroundAlertKind = 'worker_heartbeat_stale' | 'worker_lease_expired' | 'worker_missing' | 'lease_expired_takeover' | 'effect_outcome_unknown' | 'step_failed' | 'approval_expired' | 'worker_internal_error'
export type BackgroundEventType = 'run_created' | 'worker_spawned' | 'lease_acquired' | 'lease_released' | 'lease_rejected' | 'lease_revoked' | 'run_started' | 'run_pause_requested' | 'run_paused' | 'run_stop_requested' | 'run_stopped' | 'run_cancel_requested' | 'run_cancelled' | 'run_resumed' | 'run_completed' | 'run_failed' | 'run_blocked' | 'run_unblocked' | 'step_started' | 'step_completed' | 'step_failed' | 'step_cancelled' | 'step_unknown' | 'step_reset_retry_safe' | 'step_resolved_completed' | 'step_reset_authorized' | 'alert_raised' | 'alert_acknowledged' | 'digest_created' | 'approval_expired'

export class BackgroundError extends Error {
  override readonly name = 'BackgroundError'
  readonly code: BackgroundErrorCode
  readonly details?: Readonly<Record<string, unknown>>
  constructor(code: BackgroundErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message)
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export type BackgroundErrorCode =
  | 'BACKGROUND_INVALID_ARGUMENT'
  | 'BACKGROUND_APPROVAL_REQUIRED'
  | 'BACKGROUND_APPROVAL_EXPIRED'
  | 'BACKGROUND_RUN_EXISTS'
  | 'BACKGROUND_RUN_NOT_FOUND'
  | 'BACKGROUND_RUN_TERMINAL'
  | 'BACKGROUND_RUN_BLOCKED'
  | 'BACKGROUND_RUN_NOT_STARTABLE'
  | 'BACKGROUND_RUN_NOT_PAUSABLE'
  | 'BACKGROUND_RUN_NOT_CANCELLABLE'
  | 'BACKGROUND_LEASE_HELD'
  | 'BACKGROUND_FENCE_STALE'
  | 'BACKGROUND_STEP_NOT_FOUND'
  | 'BACKGROUND_STEP_NOT_UNKNOWN'
  | 'BACKGROUND_EXECUTOR_INVALID'
  | 'BACKGROUND_SPAWN_FAILED'
  | 'BACKGROUND_ALERT_NOT_FOUND'
  | 'BACKGROUND_LOG_INVALID'
  | 'BACKGROUND_SUPERVISOR_CLOSED'
  | 'BACKGROUND_UNSUPPORTED_SCHEMA'
  | 'BACKGROUND_WORKER_ERROR'

export interface BackgroundRunApproval {
  /** Identifier of the durable approval decision minted by the host. */
  approvalId: string
  /** Human/operator identity the host attributes the approval to. */
  approvedBy: string
  /** Free-form approved scope (for example the run/team plan digest); host attestation only. */
  scope: string
  approvedAt: number
  /** Optional epoch-ms expiry; worker refuses to start further steps after it. */
  expiresAt?: number
}

export interface BackgroundExecutorRef {
  /** Absolute path of a trusted ESM module exporting a BackgroundExecutor factory. */
  modulePath: string
  /** Named export; defaults to createBackgroundExecutor. */
  exportName: string
}

export interface BackgroundRunControl {
  pauseRequested: boolean
  stopRequested: boolean
  cancelRequested: boolean
  pauseRequestedBy?: string
  stopRequestedBy?: string
  cancelRequestedBy?: string
  reason?: string
  requestedAt?: number
}

export interface BackgroundLease {
  /** Random per-acquisition id; every fenced write names it. */
  leaseId: string
  generation: number
  workerId: string
  pid: number
  hostname: string
  acquiredAt: number
  heartbeatAt: number
  expiresAt: number
  active: boolean
  releasedAt?: number
  revokedAt?: number
  releaseReason?: string
}

export interface BackgroundRunFailure {
  stepId?: string
  code: string
  message: string
  at: number
}

export interface BackgroundRun {
  schema: typeof BACKGROUND_RUN_SCHEMA
  version: typeof BACKGROUND_SUPERVISOR_VERSION
  runId: string
  teamId: string
  title?: string
  status: BackgroundRunStatus
  approval: BackgroundRunApproval
  executor: BackgroundExecutorRef
  totalSteps: number
  cursorIndex: number
  completedSteps: number
  /** Timing policy chosen for this run. */
  leaseMs: number
  heartbeatMs: number
  stallAfterMs: number
  maxLogBytes: number
  control: BackgroundRunControl
  /** Monotonic fencing generation; incremented for every lease acquisition. */
  fenceGeneration: number
  lease?: BackgroundLease
  workerStarts: number
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  lastHeartbeatAt?: number
  lastProgressAt?: number
  blockedReason?: string
  failure?: BackgroundRunFailure
  /** Advisory watchdog reservation while a replacement worker is being spawned; cleared when a worker acquires its lease. */
  recoveryPending?: { requestedAt: number; notBefore: number }
}

export interface BackgroundStep {
  schema: typeof BACKGROUND_STEP_SCHEMA
  version: typeof BACKGROUND_SUPERVISOR_VERSION
  runId: string
  index: number
  stepId: string
  title?: string
  payload: BackgroundJsonValue
  retrySafe: boolean
  status: BackgroundStepStatus
  attempts: number
  startedAt?: number
  completedAt?: number
  startedByGeneration?: number
  startedByLeaseId?: string
  result?: BackgroundJsonValue
  error?: string
  unknownAt?: number
  unknownReason?: string
  cancelledAt?: number
  resolution?: { action: 'mark_completed' | 'retry'; resolvedBy: string; resolvedAt: number; note?: string }
}

export interface BackgroundEvent {
  schema: typeof BACKGROUND_EVENT_SCHEMA
  version: typeof BACKGROUND_SUPERVISOR_VERSION
  seq: number
  type: BackgroundEventType
  runId: string
  teamId: string
  at: number
  data: BackgroundJsonValue
}

export interface BackgroundAlert {
  schema: typeof BACKGROUND_ALERT_SCHEMA
  version: typeof BACKGROUND_SUPERVISOR_VERSION
  alertId: string
  runId: string
  teamId: string
  kind: BackgroundAlertKind
  severity: BackgroundAlertSeverity
  status: BackgroundAlertStatus
  fingerprint: string
  message: string
  details: Record<string, BackgroundJsonValue>
  createdAt: number
  lastSeenAt: number
  occurrences: number
  acknowledgedAt?: number
  acknowledgedBy?: string
}

export interface BackgroundDigestRun {
  runId: string
  teamId: string
  status: BackgroundRunStatus
  cursorIndex: number
  totalSteps: number
  completedSteps: number
  leaseGeneration?: number
  lastHeartbeatAt?: number
  stalled: boolean
}

export interface BackgroundDigest {
  schema: typeof BACKGROUND_DIGEST_SCHEMA
  version: typeof BACKGROUND_SUPERVISOR_VERSION
  digestId: string
  createdAt: number
  windowStart: number
  windowEnd: number
  runs: BackgroundDigestRun[]
  totalRuns: number
  countsByStatus: Record<string, number>
  activeWorkers: number
  staleRunIds: string[]
  openAlerts: number
  newAlertIds: string[]
  text: string
}

export type BackgroundLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Loaded inside the detached worker. It runs one plan step; all durable bookkeeping stays in the worker runtime. */
export interface BackgroundExecutor {
  execute(step: BackgroundStepExecution, context: BackgroundStepContext): unknown | Promise<unknown>
  dispose?(): void | Promise<void>
}

export interface BackgroundStepExecution {
  runId: string
  teamId: string
  index: number
  stepId: string
  title?: string
  payload: BackgroundJsonValue
  retrySafe: boolean
  attempt: number
}

export interface BackgroundStepContext {
  runId: string
  teamId: string
  stepId: string
  stepIndex: number
  attempt: number
  leaseId: string
  generation: number
  /** Aborted when cancel is requested or the lease fence is lost; pause/graceful stop wait for the current step to return. */
  signal: AbortSignal
  log(level: BackgroundLogLevel, message: string, data?: BackgroundJsonValue): void
  /** Renews the lease immediately. Returns false when the fence is no longer owned by this worker. */
  heartbeat(): boolean
}

export interface BackgroundExecutorFactoryContext {
  run: BackgroundRun
  stateRoot: string
  storeFile: string
  workerId: string
  pid: number
}

export type BackgroundExecutorFactory = (context: BackgroundExecutorFactoryContext) => BackgroundExecutor | Promise<BackgroundExecutor>

export interface BackgroundStepInput {
  stepId: string
  title?: string
  payload?: BackgroundJsonValue
  /** Opt-in to automatic retry after an interrupted attempt. Only for idempotent effects. Default false. */
  retrySafe?: boolean
}

export interface BackgroundRunApprovalInput {
  approvalId: string
  approvedBy: string
  scope: string
  approvedAt: number
  expiresAt?: number
}

export interface CreateBackgroundRunInput {
  runId?: string
  teamId: string
  title?: string
  approval: BackgroundRunApprovalInput
  executor: string | { modulePath: string; exportName?: string }
  steps: BackgroundStepInput[]
  leaseMs?: number
  heartbeatMs?: number
  stallAfterMs?: number
  maxLogBytes?: number
  now?: number
}

export interface BackgroundSupervisorOptions {
  /** State root that also holds the team's durable/other plugin state. */
  stateRoot: string
  /** Override the SQLite store file (default <stateRoot>/background/supervisor.sqlite). */
  storeFile?: string
  /** Bound for SQLite busy waits. Default 10000. */
  busyTimeoutMs?: number
}

export interface StartBackgroundWorkerOptions {
  workerId?: string
  /** How long the spawned worker waits to acquire the run's OS lock. Default 1000 ms. */
  lockWaitMs?: number
  /** Extra environment for the detached process only; never persisted in the durable store. */
  env?: Record<string, string>
  now?: number
}

export interface StartedBackgroundWorker {
  runId: string
  workerId: string
  pid: number
  detached: true
  entry: string
  spawnedAt: number
}

export interface StartBackgroundRunResult {
  run: BackgroundRun
  worker: StartedBackgroundWorker
}

export interface PauseBackgroundRunOptions { by?: string; reason?: string; now?: number }
export interface ResumeBackgroundRunOptions { by?: string; now?: number; launch?: boolean; worker?: StartBackgroundWorkerOptions }
export interface CancelBackgroundRunOptions { by?: string; reason?: string; now?: number }
export interface StopBackgroundRunOptions { by?: string; reason?: string; now?: number; graceMs?: number }

export interface StopBackgroundRunResult {
  run: BackgroundRun
  forced: boolean
  workerPid?: number
  workerTerminated?: boolean
  waitedMs: number
}

export interface ResolveUnknownStepOptions {
  action: 'mark_completed' | 'retry'
  resolvedBy: string
  note?: string
  /** Recorded result when action is mark_completed. */
  result?: BackgroundJsonValue
  now?: number
}

export interface ResolveUnknownStepResult { run: BackgroundRun; step: BackgroundStep }

export interface TickWatchdogOptions {
  now?: number
  /** Override each run's stallAfterMs for this observation. */
  stallAfterMs?: number
  digestIntervalMs?: number
  forceDigest?: boolean
  /** Spawn replacement workers for running runs whose lease has expired. */
  autoRecover?: boolean
}

export interface BackgroundRecoveryReport {
  now: number
  launchRequested: boolean
  launched: StartedBackgroundWorker[]
  finalizedCancelled: string[]
  skipped: Array<{ runId: string; reason: string }>
}

export interface WatchdogTickResult {
  at: number
  staleRunIds: string[]
  alertsCreated: number
  alertsUpdated: number
  digest?: BackgroundDigest
  recovered?: BackgroundRecoveryReport
}

export interface BackgroundWatchdogOptions {
  intervalMs?: number
  digestIntervalMs?: number
  stallAfterMs?: number
  autoRecover?: boolean
  maxTicks?: number
  onTick?: (tick: WatchdogTickResult) => void
  onError?: (error: unknown) => void
}

export interface BackgroundWatchdogHandle { stop(): void }

export interface StartDetachedWatchdogOptions extends BackgroundWatchdogOptions {
  env?: Record<string, string>
  /** Use an explicit durable store file instead of the default under stateRoot. */
  storeFile?: string
}

export interface StartedBackgroundWatchdog {
  pid: number
  detached: true
  entry: string
  spawnedAt: number
}

export interface ListEventsOptions { afterSeq?: number; runId?: string; types?: BackgroundEventType[]; limit?: number }
export interface ListAlertsOptions { runId?: string; status?: BackgroundAlertStatus; limit?: number }
export interface ListDigestsOptions { limit?: number }

export interface AppendBackgroundLogInput { level?: BackgroundLogLevel; message: string; data?: BackgroundJsonValue; maxBytes?: number }
export interface AppendBackgroundLogResult { path: string; bytes: number; lineBytes: number; rotated: boolean; truncated: boolean }
export interface ReadBackgroundLogResult { content: string; bytes: number; truncated: boolean; path: string }

export interface BackgroundSupervisorSnapshot {
  format: typeof BACKGROUND_SUPERVISOR_FORMAT
  version: typeof BACKGROUND_SUPERVISOR_VERSION
  generatedAt: number
  stateRoot: string
  storeFile: string
  runs: BackgroundRun[]
  alerts: BackgroundAlert[]
  digests: BackgroundDigest[]
  events: BackgroundEvent[]
  limitations: readonly string[]
}

// ---------------------------------------------------------------------------
// Validation, bounded logging and general helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function requirePattern(value: unknown, name: string, pattern: RegExp, min = 1, max = 80): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || !pattern.test(value)) {
    throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', name + ' must match ' + String(pattern) + ' and be ' + min + '..' + max + ' characters')
  }
  return value
}

function validateRunId(value: unknown, name = 'runId'): string {
  return requirePattern(value, name, ID_PATTERN)
}

function validateStepId(value: unknown, name = 'stepId'): string {
  return requirePattern(value, name, STEP_ID_PATTERN)
}

function validateWorkerId(value: unknown): string {
  return requirePattern(value, 'workerId', WORKER_ID_PATTERN)
}

function optionalText(value: unknown, name: string, max = 500): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0 || value.length > max || hasControl(value)) {
    throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', name + ' must be a non-empty single-line string of at most ' + max + ' characters')
  }
  return value
}

function requireText(value: unknown, name: string, max = 500): string {
  const text = optionalText(value, name, max)
  if (text === undefined) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', name + ' is required')
  return text
}

function integerInRange(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', name + ' must be an integer from ' + min + ' through ' + max)
  }
  return value
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function errorText(error: unknown, max = 500): string {
  const raw = error instanceof Error ? error.message || error.name : String(error)
  const clean = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return (clean.length === 0 ? 'unknown error' : clean).slice(0, max)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function withOptional<T extends Record<string, unknown>>(base: T, values: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) out[key] = value
    else delete out[key]
  }
  return out as T
}

export function backgroundStateDir(stateRoot: string): string {
  if (typeof stateRoot !== 'string' || stateRoot.length === 0 || stateRoot.includes('\0')) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'stateRoot must be a non-empty path without NUL')
  return join(resolve(stateRoot), 'background')
}

export function backgroundStorePath(stateRoot: string): string {
  return join(backgroundStateDir(stateRoot), 'supervisor.sqlite')
}

export function backgroundLocksDir(stateRoot: string): string {
  return join(backgroundStateDir(stateRoot), 'locks')
}

export function backgroundLogsDir(stateRoot: string): string {
  return join(backgroundStateDir(stateRoot), 'logs')
}

export function backgroundLogPath(stateRoot: string, runId: string): string {
  return join(backgroundLogsDir(stateRoot), validateRunId(runId) + '.log')
}

function validateLogLevel(value: unknown): BackgroundLogLevel {
  if (value === undefined) return 'info'
  if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') return value
  throw new BackgroundError('BACKGROUND_LOG_INVALID', 'log level must be debug, info, warn or error')
}

function boundLogBytes(value: unknown): number {
  const bytes = value === undefined ? BACKGROUND_DEFAULT_MAX_LOG_BYTES : value
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 256 || bytes > 16 * 1024 * 1024) {
    throw new BackgroundError('BACKGROUND_LOG_INVALID', 'maxBytes must be an integer from 256 through 16777216')
  }
  return bytes
}

function truncateUtf8(buffer: Buffer, maxBytes: number): { buffer: Buffer; truncated: boolean } {
  if (buffer.length <= maxBytes) return { buffer, truncated: false }
  return { buffer: buffer.subarray(0, Math.max(0, maxBytes)), truncated: true }
}

/** Append one JSON line to the bounded per-run log. Exceeding maxBytes rotates the current file to .1 (replacing an older predecessor), so at most two files of maxBytes remain. */
export function appendBackgroundLog(stateRoot: string, runId: string, input: AppendBackgroundLogInput): AppendBackgroundLogResult {
  if (!isRecord(input)) throw new BackgroundError('BACKGROUND_LOG_INVALID', 'log entry must be an object')
  for (const key of Object.keys(input)) {
    if (!['level', 'message', 'data', 'maxBytes'].includes(key)) throw new BackgroundError('BACKGROUND_LOG_INVALID', 'unsupported log field: ' + key)
  }
  const level = validateLogLevel(input.level)
  if (typeof input.message !== 'string' || input.message.length === 0 || input.message.length > 8192) throw new BackgroundError('BACKGROUND_LOG_INVALID', 'log message must be 1..8192 characters')
  const maxBytes = boundLogBytes(input.maxBytes)
  const path = backgroundLogPath(stateRoot, runId)
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const at = Date.now()
  const record: Record<string, BackgroundJsonValue> = { at, level, message: input.message }
  if (input.data !== undefined) record.data = input.data
  let line: Buffer<ArrayBufferLike> = Buffer.from(JSON.stringify(record) + '\n', 'utf8')
  let truncated = false
  const bounded = truncateUtf8(line, maxBytes)
  line = bounded.buffer
  truncated = bounded.truncated
  let rotated = false
  let current = 0
  try { current = statSync(path).size } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (current > 0 && current + line.length > maxBytes) {
    const previous = path + '.1'
    try { rmSync(previous, { force: true }) } catch { /* best effort */ }
    try { renameSync(path, previous); rotated = true; current = 0 } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  const fd = openSync(path, 'a', 0o600)
  try { writeSync(fd, line); fsyncSync(fd) } finally { closeSync(fd) }
  return { path, bytes: current + line.length, lineBytes: line.length, rotated, truncated }
}

/** Read at most maxBytes from the tail of the current run log. */
export function readBackgroundLog(stateRoot: string, runId: string, options: { maxBytes?: number } = {}): ReadBackgroundLogResult {
  const maxBytes = boundLogBytes(options.maxBytes)
  const path = backgroundLogPath(stateRoot, runId)
  let data: Buffer
  try { data = readFileSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { content: '', bytes: 0, truncated: false, path }
    throw error
  }
  if (data.length <= maxBytes) return { content: data.toString('utf8'), bytes: data.length, truncated: false, path }
  return { content: data.subarray(data.length - maxBytes).toString('utf8'), bytes: data.length, truncated: true, path }
}

// ---------------------------------------------------------------------------
// Durable store helpers (used by both the host control plane and workers)
// ---------------------------------------------------------------------------

function asRun(value: unknown, expectedRunId: string): BackgroundRun {
  if (!isRecord(value) || value['schema'] !== BACKGROUND_RUN_SCHEMA || value['version'] !== BACKGROUND_SUPERVISOR_VERSION || value['runId'] !== expectedRunId) {
    throw new BackgroundError('BACKGROUND_UNSUPPORTED_SCHEMA', 'Unsupported or misplaced durable background run record ' + expectedRunId)
  }
  return value as unknown as BackgroundRun
}

function readRunTx(tx: DurableTransaction, runId: string): BackgroundRun | undefined {
  const record = tx.get<unknown>(NS_RUNS, runId)
  return record === undefined ? undefined : asRun(record.value, runId)
}

function requireRunTx(tx: DurableTransaction, runId: string): BackgroundRun {
  const run = readRunTx(tx, runId)
  if (run === undefined) throw new BackgroundError('BACKGROUND_RUN_NOT_FOUND', 'Background run not found: ' + runId)
  return run
}

function readRun(store: DurableStateStore, runId: string): BackgroundRun {
  const record = store.get<unknown>(NS_RUNS, runId)
  if (record === undefined) throw new BackgroundError('BACKGROUND_RUN_NOT_FOUND', 'Background run not found: ' + runId)
  return asRun(record.value, runId)
}

function listRunRecords(tx: DurableTransaction): BackgroundRun[] {
  return tx.list<unknown>(NS_RUNS).map(record => asRun(record.value, record.key)).sort((a, b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId))
}

function stepKey(runId: string, index: number): string {
  return runId + '/' + String(index).padStart(6, '0')
}

function readStepsTx(tx: DurableTransaction, runId: string): BackgroundStep[] {
  return tx.list<BackgroundStep>(NS_STEPS, runId + '/').map(record => record.value).sort((a, b) => a.index - b.index)
}

function appendEventTx(tx: DurableTransaction, type: BackgroundEventType, run: Pick<BackgroundRun, 'runId' | 'teamId'>, data: unknown, at: number): BackgroundEvent {
  const counter = tx.get<{ seq: number }>(NS_META, 'event-seq')
  const seq = (counter?.value.seq ?? 0) + 1
  tx.put(NS_META, 'event-seq', { seq })
  const event: BackgroundEvent = {
    schema: BACKGROUND_EVENT_SCHEMA,
    version: BACKGROUND_SUPERVISOR_VERSION,
    seq,
    type,
    runId: run.runId,
    teamId: run.teamId,
    at,
    data: data as BackgroundJsonValue,
  }
  tx.put(NS_EVENTS, String(seq).padStart(16, '0'), event)
  return event
}

function severityRank(value: BackgroundAlertSeverity): number {
  return value === 'critical' ? 1 : 0
}

interface RaiseAlertInput {
  run: Pick<BackgroundRun, 'runId' | 'teamId'>
  kind: BackgroundAlertKind
  severity: BackgroundAlertSeverity
  fingerprint: string
  message: string
  details?: Record<string, BackgroundJsonValue>
  now: number
}

/** Deduplicate by run/kind/fingerprint. An acknowledged alert is not reopened; a new lease/fingerprint is a new episode. */
function raiseAlertTx(tx: DurableTransaction, input: RaiseAlertInput): { alert: BackgroundAlert; created: boolean; updated: boolean } {
  const fingerprint = input.fingerprint.slice(0, 160)
  const alertId = 'al_' + sha256(input.run.runId + '\0' + input.kind + '\0' + fingerprint).slice(0, 32)
  const existingRecord = tx.get<BackgroundAlert>(NS_ALERTS, alertId)
  const now = input.now
  if (existingRecord !== undefined) {
    const existing = existingRecord.value
    if (existing.status === 'acknowledged') return { alert: existing, created: false, updated: false }
    const changed = severityRank(input.severity) > severityRank(existing.severity)
    const updated: BackgroundAlert = {
      ...existing,
      severity: changed ? input.severity : existing.severity,
      message: input.message,
      details: input.details ?? {},
      lastSeenAt: Math.max(existing.lastSeenAt, now),
      occurrences: existing.occurrences + 1,
    }
    tx.put(NS_ALERTS, alertId, updated)
    return { alert: updated, created: false, updated: true }
  }
  const alert: BackgroundAlert = {
    schema: BACKGROUND_ALERT_SCHEMA,
    version: BACKGROUND_SUPERVISOR_VERSION,
    alertId,
    runId: input.run.runId,
    teamId: input.run.teamId,
    kind: input.kind,
    severity: input.severity,
    status: 'open',
    fingerprint,
    message: input.message,
    details: input.details ?? {},
    createdAt: now,
    lastSeenAt: now,
    occurrences: 1,
  }
  tx.put(NS_ALERTS, alertId, alert)
  appendEventTx(tx, 'alert_raised', input.run, { alertId, kind: alert.kind, severity: alert.severity, message: alert.message }, now)
  return { alert, created: true, updated: false }
}

function listAlertRecords(tx: DurableTransaction): BackgroundAlert[] {
  return tx.list<BackgroundAlert>(NS_ALERTS).map(record => record.value).sort((a, b) => a.createdAt - b.createdAt || a.alertId.localeCompare(b.alertId))
}

function listDigestRecords(tx: DurableTransaction): BackgroundDigest[] {
  return tx.list<BackgroundDigest>(NS_DIGESTS).map(record => record.value).sort((a, b) => a.createdAt - b.createdAt || a.digestId.localeCompare(b.digestId))
}

function listEventRecords(tx: DurableTransaction): BackgroundEvent[] {
  return tx.list<BackgroundEvent>(NS_EVENTS).map(record => record.value).sort((a, b) => a.seq - b.seq)
}

function buildDigestTx(tx: DurableTransaction, now: number, windowStart: number, staleRunIds: string[]): BackgroundDigest {
  const runs = listRunRecords(tx)
  const alerts = listAlertRecords(tx)
  const countsByStatus: Record<string, number> = {}
  const digestRuns: BackgroundDigestRun[] = []
  const stale = new Set(staleRunIds)
  let activeWorkers = 0
  for (const run of runs) {
    countsByStatus[run.status] = (countsByStatus[run.status] ?? 0) + 1
    if (run.lease?.active === true && run.lease.expiresAt > now) activeWorkers += 1
    if (digestRuns.length < 100) {
      const entry: BackgroundDigestRun = { runId: run.runId, teamId: run.teamId, status: run.status, cursorIndex: run.cursorIndex, totalSteps: run.totalSteps, completedSteps: run.completedSteps, stalled: stale.has(run.runId) }
      if (run.lease !== undefined) {
        entry.leaseGeneration = run.lease.generation
        entry.lastHeartbeatAt = run.lease.heartbeatAt
      }
      digestRuns.push(entry)
    }
  }
  const openAlerts = alerts.filter(alert => alert.status === 'open').length
  const newAlertIds = alerts.filter(alert => alert.createdAt > windowStart && alert.createdAt <= now).map(alert => alert.alertId)
  const text = 'AgentTeams background digest: activeWorkers=' + String(activeWorkers) + ', running=' + String(countsByStatus['running'] ?? 0) + ', stale=' + String(staleRunIds.length) + ', openAlerts=' + String(openAlerts) + ', newAlerts=' + String(newAlertIds.length) + ', completed=' + String(countsByStatus['completed'] ?? 0) + ', blocked=' + String(countsByStatus['blocked'] ?? 0) + '.'
  const digest: BackgroundDigest = {
    schema: BACKGROUND_DIGEST_SCHEMA,
    version: BACKGROUND_SUPERVISOR_VERSION,
    digestId: 'dg_' + now.toString(36) + '_' + randomBytes(6).toString('hex'),
    createdAt: now,
    windowStart,
    windowEnd: now,
    runs: digestRuns,
    totalRuns: runs.length,
    countsByStatus,
    activeWorkers,
    staleRunIds: [...staleRunIds].sort(),
    openAlerts,
    newAlertIds,
    text,
  }
  tx.put(NS_DIGESTS, digest.digestId, digest)
  appendEventTx(tx, 'digest_created', { runId: '*', teamId: '*' }, { digestId: digest.digestId, text, activeWorkers, openAlerts, newAlertIds }, now)
  return digest
}

function isTerminalStatus(status: BackgroundRunStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

function isLeaseLive(run: BackgroundRun, now: number): boolean {
  return run.lease !== undefined && run.lease.active && run.lease.expiresAt > now
}

export interface ResumeBackgroundRunResult { run: BackgroundRun; worker?: StartedBackgroundWorker }

function validateNow(value: unknown, name = 'now'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 8_640_000_000_000_000) {
    throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', name + ' must be an epoch millisecond integer')
  }
  return value
}

function zeroControl(): BackgroundRunControl {
  return { pauseRequested: false, stopRequested: false, cancelRequested: false }
}

function selfEntry(): string {
  return fileURLToPath(import.meta.url)
}

function resolveExecutor(value: unknown): BackgroundExecutorRef {
  let modulePath: unknown
  let exportName: unknown
  if (typeof value === 'string') { modulePath = value; exportName = BACKGROUND_EXECUTOR_FACTORY_EXPORT }
  else if (isRecord(value)) { modulePath = value['modulePath']; exportName = value['exportName'] ?? BACKGROUND_EXECUTOR_FACTORY_EXPORT }
  else throw new BackgroundError('BACKGROUND_EXECUTOR_INVALID', 'executor must be an absolute adapter module path or { modulePath, exportName? }')
  if (typeof modulePath !== 'string' || modulePath.length === 0 || modulePath.length > 4096 || modulePath.includes('\0') || !isAbsolute(modulePath)) {
    throw new BackgroundError('BACKGROUND_EXECUTOR_INVALID', 'executor.modulePath must be an absolute path')
  }
  if (typeof exportName !== 'string' || !EXPORT_NAME_PATTERN.test(exportName)) {
    throw new BackgroundError('BACKGROUND_EXECUTOR_INVALID', 'executor.exportName must be a valid named export identifier')
  }
  const resolvedPath = resolve(modulePath)
  let validFile = false
  try { validFile = statSync(resolvedPath).isFile() } catch { validFile = false }
  if (!validFile) throw new BackgroundError('BACKGROUND_EXECUTOR_INVALID', 'executor module does not exist or is not a regular file: ' + resolvedPath)
  return { modulePath: resolvedPath, exportName }
}

function validateApproval(value: unknown, now: number): BackgroundRunApproval {
  if (value === undefined || value === null) throw new BackgroundError('BACKGROUND_APPROVAL_REQUIRED', 'A background run requires explicit approval { approvalId, approvedBy, scope, approvedAt, expiresAt? }')
  if (!isRecord(value)) throw new BackgroundError('BACKGROUND_APPROVAL_REQUIRED', 'approval must be an object attesting an approved run')
  const approvalId = requireText(value['approvalId'], 'approval.approvalId', 160)
  const approvedBy = requireText(value['approvedBy'], 'approval.approvedBy', 160)
  const scope = requireText(value['scope'], 'approval.scope', 500)
  const approvedAt = validateNow(value['approvedAt'], 'approval.approvedAt')
  const expiresAt = value['expiresAt'] === undefined ? undefined : validateNow(value['expiresAt'], 'approval.expiresAt')
  if (expiresAt !== undefined && expiresAt <= approvedAt) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'approval.expiresAt must be after approval.approvedAt')
  if (expiresAt !== undefined && now >= expiresAt) throw new BackgroundError('BACKGROUND_APPROVAL_EXPIRED', 'Background run approval expired at ' + String(expiresAt))
  return withOptional({ approvalId, approvedBy, scope, approvedAt }, { expiresAt })
}

function describeStepFailure(error: unknown): string {
  return errorText(error, 1000)
}

export class BackgroundSupervisor {
  readonly stateRoot: string
  readonly storeFile: string
  readonly entry: string
  private readonly store: DurableStateStore
  private closed = false

  constructor(options: BackgroundSupervisorOptions) {
    if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'BackgroundSupervisor options are required')
    this.stateRoot = resolve(requireText(options.stateRoot, 'options.stateRoot', 4096))
    this.storeFile = options.storeFile === undefined ? backgroundStorePath(this.stateRoot) : resolve(requireText(options.storeFile, 'options.storeFile', 4096))
    this.entry = selfEntry()
    mkdirSync(this.stateRoot, { recursive: true })
    mkdirSync(dirname(this.storeFile), { recursive: true })
    const busy = options.busyTimeoutMs === undefined ? 10_000 : integerInRange(options.busyTimeoutMs, 'options.busyTimeoutMs', 1, 120_000)
    try { this.store = openDurableStateStore(this.storeFile, { busyTimeoutMs: busy }) } catch (error) {
      if (error instanceof BackgroundError) throw error
      throw new BackgroundError('BACKGROUND_SPAWN_FAILED', 'Unable to open the durable background store: ' + errorText(error), { cause: errorText(error) })
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new BackgroundError('BACKGROUND_SUPERVISOR_CLOSED', 'BackgroundSupervisor is closed')
  }

  /** Closes only this control-plane handle. Detached workers keep running. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.store.close()
  }

  createRun(input: CreateBackgroundRunInput): BackgroundRun {
    this.assertOpen()
    if (!isRecord(input)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'createRun input must be an object')
    const now = input.now === undefined ? Date.now() : validateNow(input.now)
    const teamId = requirePattern(input.teamId, 'teamId', ID_PATTERN)
    const runId = input.runId === undefined ? 'run_' + randomUUID() : validateRunId(input.runId)
    const title = optionalText(input.title, 'title', 200)
    const approval = validateApproval(input.approval, now)
    const executor = resolveExecutor(input.executor)
    const rawSteps = input.steps
    if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > BACKGROUND_MAX_STEPS) {
      throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'steps must contain 1..' + String(BACKGROUND_MAX_STEPS) + ' approved plan steps')
    }
    const seen = new Set<string>()
    const steps: BackgroundStep[] = rawSteps.map((raw, index) => {
      if (!isRecord(raw)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'steps[' + String(index) + '] must be an object')
      for (const key of Object.keys(raw)) if (!['stepId', 'title', 'payload', 'retrySafe'].includes(key)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'unsupported step field: ' + key)
      const stepId = validateStepId(raw['stepId'], 'steps[' + String(index) + '].stepId')
      if (seen.has(stepId)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'duplicate stepId: ' + stepId)
      seen.add(stepId)
      if (raw['retrySafe'] !== undefined && typeof raw['retrySafe'] !== 'boolean') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'steps[' + String(index) + '].retrySafe must be a boolean')
      const payload = raw['payload'] === undefined ? null : raw['payload']
      try { durableCanonicalJson(payload) } catch (error) { throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'steps[' + String(index) + '].payload is not strict JSON: ' + errorText(error)) }
      return withOptional({
        schema: BACKGROUND_STEP_SCHEMA as typeof BACKGROUND_STEP_SCHEMA, version: BACKGROUND_SUPERVISOR_VERSION as typeof BACKGROUND_SUPERVISOR_VERSION, runId, index, stepId,
        payload: payload as BackgroundJsonValue, retrySafe: raw['retrySafe'] === true, status: 'pending' as BackgroundStepStatus, attempts: 0,
      }, { title: optionalText(raw['title'], 'steps[' + String(index) + '].title', 200) })
    })
    const leaseMs = input.leaseMs === undefined ? BACKGROUND_DEFAULT_LEASE_MS : integerInRange(input.leaseMs, 'leaseMs', 20, 3_600_000)
    const heartbeatMs = input.heartbeatMs === undefined ? Math.min(2000, Math.max(10, Math.floor(leaseMs / 3))) : integerInRange(input.heartbeatMs, 'heartbeatMs', 10, 600_000)
    const stallDefault = Math.max(heartbeatMs * 2, Math.min(8000, Math.floor(leaseMs * 0.8)))
    const stallAfterMs = input.stallAfterMs === undefined ? stallDefault : integerInRange(input.stallAfterMs, 'stallAfterMs', 10, 3_600_000)
    if (leaseMs < heartbeatMs * 2) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'leaseMs must be at least twice heartbeatMs')
    if (stallAfterMs < heartbeatMs * 2 || stallAfterMs > leaseMs) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'stallAfterMs must be at least twice heartbeatMs and at most leaseMs')
    const maxLogBytes = boundLogBytes(input.maxLogBytes)
    const run: BackgroundRun = withOptional({
      schema: BACKGROUND_RUN_SCHEMA as typeof BACKGROUND_RUN_SCHEMA, version: BACKGROUND_SUPERVISOR_VERSION as typeof BACKGROUND_SUPERVISOR_VERSION, runId, teamId,
      status: 'queued' as BackgroundRunStatus, approval, executor, totalSteps: steps.length, cursorIndex: 0, completedSteps: 0,
      leaseMs, heartbeatMs, stallAfterMs, maxLogBytes, control: zeroControl(), fenceGeneration: 0, workerStarts: 0,
      createdAt: now, updatedAt: now,
    }, { title })
    return this.store.transact(HOST_ACTOR, tx => {
      if (tx.get(NS_RUNS, runId) !== undefined) throw new BackgroundError('BACKGROUND_RUN_EXISTS', 'Background run already exists: ' + runId)
      tx.put(NS_RUNS, runId, run)
      for (const step of steps) tx.put(NS_STEPS, stepKey(runId, step.index), step)
      appendEventTx(tx, 'run_created', run, { approvalId: approval.approvalId, approvedBy: approval.approvedBy, scope: approval.scope, totalSteps: steps.length, leaseMs, heartbeatMs, stallAfterMs }, now)
      return run
    }, { now })
  }

  startWorker(runId: string, options: StartBackgroundWorkerOptions = {}): StartedBackgroundWorker {
    this.assertOpen()
    validateRunId(runId)
    if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'startWorker options must be an object')
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    const workerId = options.workerId === undefined ? 'w_' + randomUUID() : validateWorkerId(options.workerId)
    const lockWaitMs = options.lockWaitMs === undefined ? 1000 : integerInRange(options.lockWaitMs, 'lockWaitMs', 0, 30_000)
    const before = readRun(this.store, runId)
    if (isTerminalStatus(before.status)) throw new BackgroundError('BACKGROUND_RUN_TERMINAL', 'Background run is already ' + before.status)
    if (before.status !== 'queued' && before.status !== 'running') throw new BackgroundError('BACKGROUND_RUN_NOT_STARTABLE', 'Background run is ' + before.status + ' and cannot start a worker')
    if (isLeaseLive(before, now)) throw new BackgroundError('BACKGROUND_LEASE_HELD', 'Background run ' + runId + ' already has a live lease held by ' + String(before.lease?.workerId))
    if (before.approval.expiresAt !== undefined && now >= before.approval.expiresAt) throw new BackgroundError('BACKGROUND_APPROVAL_EXPIRED', 'Background run approval has expired')
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (options.env !== undefined) {
      if (!isRecord(options.env)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'options.env must be a string map')
      for (const [key, value] of Object.entries(options.env)) {
        if (typeof value !== 'string' || key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'invalid worker environment entry: ' + key)
        env[key] = value
      }
    }
    let pid: number | undefined
    try {
      const child = spawn(process.execPath, [this.entry, 'worker', '--state-root', this.stateRoot, '--run-id', runId, '--worker-id', workerId, '--lock-wait-ms', String(lockWaitMs), '--store-file', this.storeFile], {
        detached: true, stdio: 'ignore', windowsHide: true, cwd: this.stateRoot, env,
      })
      pid = child.pid
      child.on('error', () => { /* spawn errors are surfaced below or as absent worker/lease by the watchdog */ })
      child.unref()
    } catch (error) { throw new BackgroundError('BACKGROUND_SPAWN_FAILED', 'Failed to spawn detached worker: ' + errorText(error)) }
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) throw new BackgroundError('BACKGROUND_SPAWN_FAILED', 'Detached worker did not receive a pid')
    const worker: StartedBackgroundWorker = { runId, workerId, pid, detached: true, entry: this.entry, spawnedAt: now }
    this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (isTerminalStatus(run.status)) return
      tx.put(NS_RUNS, runId, { ...run, workerStarts: run.workerStarts + 1, updatedAt: Math.max(run.updatedAt, now) })
      appendEventTx(tx, 'worker_spawned', run, { workerId, pid, lockWaitMs }, now)
    }, { now })
    return worker
  }

  startRun(input: CreateBackgroundRunInput): StartBackgroundRunResult {
    const created = this.createRun(input)
    const worker = this.startWorker(created.runId, { now: input.now })
    return { run: this.getRun(created.runId), worker }
  }

  getRun(runId: string): BackgroundRun {
    this.assertOpen()
    return readRun(this.store, validateRunId(runId))
  }

  listRuns(options: { teamId?: string; status?: BackgroundRunStatus; limit?: number } = {}): BackgroundRun[] {
    this.assertOpen()
    const limit = options.limit === undefined ? 1000 : integerInRange(options.limit, 'limit', 1, 10_000)
    return this.store.transact(HOST_ACTOR, tx => listRunRecords(tx).filter(run =>
      (options.teamId === undefined || run.teamId === options.teamId) && (options.status === undefined || run.status === options.status)
    ).slice(0, limit)).map(run => run)
  }

  listSteps(runId: string): BackgroundStep[] {
    this.assertOpen()
    return this.store.transact(HOST_ACTOR, tx => { requireRunTx(tx, runId); return readStepsTx(tx, runId) })
  }

  listEvents(options: ListEventsOptions = {}): BackgroundEvent[] {
    this.assertOpen()
    const afterSeq = options.afterSeq === undefined ? 0 : integerInRange(options.afterSeq, 'afterSeq', 0, Number.MAX_SAFE_INTEGER)
    const limit = options.limit === undefined ? 200 : integerInRange(options.limit, 'limit', 1, 1000)
    const types = options.types === undefined ? undefined : new Set(options.types)
    return this.store.transact(HOST_ACTOR, tx => listEventRecords(tx).filter(event =>
      event.seq > afterSeq && (options.runId === undefined || event.runId === options.runId) && (types === undefined || types.has(event.type))
    ).slice(0, limit))
  }

  listAlerts(options: ListAlertsOptions = {}): BackgroundAlert[] {
    this.assertOpen()
    const limit = options.limit === undefined ? 200 : integerInRange(options.limit, 'limit', 1, 1000)
    const alerts = this.store.transact(HOST_ACTOR, tx => listAlertRecords(tx).filter(alert =>
      (options.runId === undefined || alert.runId === options.runId) && (options.status === undefined || alert.status === options.status)
    ))
    return alerts.slice(-limit)
  }

  ackAlert(alertId: string, options: { by?: string; now?: number } = {}): BackgroundAlert {
    this.assertOpen()
    const id = requirePattern(alertId, 'alertId', ID_PATTERN)
    const by = options.by === undefined ? 'operator' : requireText(options.by, 'by', 160)
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    return this.store.transact(HOST_ACTOR, tx => {
      const record = tx.get<BackgroundAlert>(NS_ALERTS, id)
      if (record === undefined) throw new BackgroundError('BACKGROUND_ALERT_NOT_FOUND', 'Background alert not found: ' + id)
      if (record.value.status === 'acknowledged') return record.value
      const alert: BackgroundAlert = withOptional({ ...record.value, status: 'acknowledged' as BackgroundAlertStatus, acknowledgedAt: now }, { acknowledgedBy: by })
      tx.put(NS_ALERTS, id, alert)
      appendEventTx(tx, 'alert_acknowledged', alert, { alertId: id, by }, now)
      return alert
    }, { now })
  }

  listDigests(options: ListDigestsOptions = {}): BackgroundDigest[] {
    this.assertOpen()
    const limit = options.limit === undefined ? 100 : integerInRange(options.limit, 'limit', 1, 1000)
    return this.store.transact(HOST_ACTOR, tx => listDigestRecords(tx)).slice(-limit)
  }

  snapshot(now = Date.now()): BackgroundSupervisorSnapshot {
    this.assertOpen()
    return this.store.transact(HOST_ACTOR, tx => ({
      format: BACKGROUND_SUPERVISOR_FORMAT, version: BACKGROUND_SUPERVISOR_VERSION, generatedAt: validateNow(now), stateRoot: this.stateRoot, storeFile: this.storeFile,
      runs: listRunRecords(tx), alerts: listAlertRecords(tx), digests: listDigestRecords(tx), events: listEventRecords(tx), limitations: BACKGROUND_LIMITATIONS,
    }))
  }

  async waitForRun(runId: string, options: { status?: BackgroundRunStatus | BackgroundRunStatus[]; predicate?: (run: BackgroundRun) => boolean; timeoutMs?: number; pollMs?: number } = {}): Promise<BackgroundRun> {
    this.assertOpen()
    validateRunId(runId)
    const timeoutMs = options.timeoutMs === undefined ? 10_000 : integerInRange(options.timeoutMs, 'timeoutMs', 1, 300_000)
    const pollMs = options.pollMs === undefined ? 25 : integerInRange(options.pollMs, 'pollMs', 1, 1000)
    const wanted = options.status === undefined ? undefined : new Set(Array.isArray(options.status) ? options.status : [options.status])
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const run = this.getRun(runId)
      if ((wanted === undefined || wanted.has(run.status)) && (options.predicate === undefined || options.predicate(run))) return run
      if (Date.now() >= deadline) throw new BackgroundError('BACKGROUND_WORKER_ERROR', 'Timed out waiting for background run ' + runId + ' (last status ' + run.status + ')')
      await sleep(pollMs)
    }
  }

  pauseRun(runId: string, options: PauseBackgroundRunOptions = {}): BackgroundRun {
    this.assertOpen()
    validateRunId(runId)
    const by = options.by === undefined ? 'operator' : requireText(options.by, 'by', 160)
    const reason = options.reason === undefined ? 'pause requested' : requireText(options.reason, 'reason', 500)
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    return this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (isTerminalStatus(run.status)) throw new BackgroundError('BACKGROUND_RUN_TERMINAL', 'Background run is already ' + run.status)
      if (run.status === 'paused') return run
      if (run.status !== 'queued' && run.status !== 'running') throw new BackgroundError('BACKGROUND_RUN_NOT_PAUSABLE', 'Background run in status ' + run.status + ' cannot be paused')
      const control: BackgroundRunControl = { ...run.control, pauseRequested: true, pauseRequestedBy: by, reason, requestedAt: now }
      if (run.status === 'running' && isLeaseLive(run, now)) {
        const updated: BackgroundRun = { ...run, control, updatedAt: Math.max(run.updatedAt, now) }
        tx.put(NS_RUNS, runId, updated)
        appendEventTx(tx, 'run_pause_requested', run, { by, reason }, now)
        return updated
      }
      let updated: BackgroundRun = { ...run, control, status: 'paused', updatedAt: Math.max(run.updatedAt, now) }
      if (run.lease !== undefined && run.lease.active) {
        const lease: BackgroundLease = { ...run.lease, active: false, revokedAt: now, releaseReason: 'pause_without_live_worker' }
        updated = { ...updated, lease }
        appendEventTx(tx, 'lease_revoked', run, { leaseId: lease.leaseId, generation: lease.generation, reason: lease.releaseReason ?? 'pause_without_live_worker' }, now)
      }
      tx.put(NS_RUNS, runId, updated)
      appendEventTx(tx, 'run_paused', run, { by, reason, previousStatus: run.status }, now)
      return updated
    }, { now })
  }

  /** Clears pause/stop requests. A paused/stopped run becomes queued and (unless launch:false) receives one detached worker. A running run with a live lease only has its requests cleared. */
  resumeRun(runId: string, options: ResumeBackgroundRunOptions = {}): ResumeBackgroundRunResult {
    this.assertOpen()
    validateRunId(runId)
    if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'resumeRun options must be an object')
    const by = options.by === undefined ? 'operator' : requireText(options.by, 'by', 160)
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    if (options.launch !== undefined && typeof options.launch !== 'boolean') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'launch must be a boolean')
    const launch = options.launch !== false
    const prepared = this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (isTerminalStatus(run.status)) throw new BackgroundError('BACKGROUND_RUN_TERMINAL', 'Terminal background run cannot be resumed: ' + run.status)
      if (run.status === 'blocked') throw new BackgroundError('BACKGROUND_RUN_BLOCKED', 'Resolve the unknown step outcome before resuming: ' + String(run.blockedReason))
      if (run.status === 'cancelling') throw new BackgroundError('BACKGROUND_RUN_NOT_STARTABLE', 'A cancelling background run cannot be resumed')
      if (run.approval.expiresAt !== undefined && now >= run.approval.expiresAt) throw new BackgroundError('BACKGROUND_APPROVAL_EXPIRED', 'Background run approval has expired')
      const hadRequest = run.control.pauseRequested || run.control.stopRequested || run.control.cancelRequested
      const control = zeroControl()
      const previousStatus = run.status
      if (run.status === 'paused' || run.status === 'stopped') {
        const updated: BackgroundRun = { ...run, status: 'queued', control, updatedAt: Math.max(run.updatedAt, now) }
        tx.put(NS_RUNS, runId, updated)
        appendEventTx(tx, 'run_resumed', run, { by, previousStatus }, now)
        return { run: updated, shouldLaunch: launch }
      }
      if (hadRequest) {
        const updated: BackgroundRun = { ...run, control, updatedAt: Math.max(run.updatedAt, now) }
        tx.put(NS_RUNS, runId, updated)
        appendEventTx(tx, 'run_resumed', run, { by, previousStatus }, now)
        return { run: updated, shouldLaunch: launch && !isLeaseLive(run, now) }
      }
      return { run, shouldLaunch: launch && !isLeaseLive(run, now) }
    }, { now })
    if (!prepared.shouldLaunch) return { run: prepared.run }
    const workerOptions: StartBackgroundWorkerOptions = { ...(options.worker ?? {}) }
    if (workerOptions.now === undefined) workerOptions.now = now
    const worker = this.startWorker(runId, workerOptions)
    return { run: this.getRun(runId), worker }
  }

  cancelRun(runId: string, options: CancelBackgroundRunOptions = {}): BackgroundRun {
    this.assertOpen()
    validateRunId(runId)
    const by = options.by === undefined ? 'operator' : requireText(options.by, 'by', 160)
    const reason = options.reason === undefined ? 'cancel requested' : requireText(options.reason, 'reason', 500)
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    return this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (isTerminalStatus(run.status)) throw new BackgroundError('BACKGROUND_RUN_TERMINAL', 'Background run is already ' + run.status)
      if (run.status === 'cancelling') return run
      if (run.status === 'running' && isLeaseLive(run, now)) {
        const control: BackgroundRunControl = { ...run.control, cancelRequested: true, cancelRequestedBy: by, reason, requestedAt: now }
        const updated: BackgroundRun = { ...run, control, status: 'cancelling', updatedAt: Math.max(run.updatedAt, now) }
        tx.put(NS_RUNS, runId, updated)
        appendEventTx(tx, 'run_cancel_requested', run, { by, reason }, now)
        return updated
      }
      return cancelImmediatelyTx(tx, run, now, by, reason)
    }, { now })
  }

  /** Graceful stop waits up to graceMs for the worker to finish its current step and finalize. After that the lease is revoked and the worker pid is killed. A forced stop can leave the running step unresolved; resuming performs the unknown-effect check. */
  async stopRun(runId: string, options: StopBackgroundRunOptions = {}): Promise<StopBackgroundRunResult> {
    this.assertOpen()
    validateRunId(runId)
    if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'stopRun options must be an object')
    const by = options.by === undefined ? 'operator' : requireText(options.by, 'by', 160)
    const reason = options.reason === undefined ? 'stop requested' : requireText(options.reason, 'reason', 500)
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    const graceMs = options.graceMs === undefined ? 2000 : integerInRange(options.graceMs, 'graceMs', 0, 300_000)
    const started = Date.now()
    const initial = this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (isTerminalStatus(run.status)) return { done: true as const, run, forced: false }
      if (run.status === 'stopped') return { done: true as const, run, forced: false }
      if (run.status === 'blocked') throw new BackgroundError('BACKGROUND_RUN_BLOCKED', 'A blocked run must be reconciled before it can stop: ' + String(run.blockedReason))
      if (run.status === 'cancelling') throw new BackgroundError('BACKGROUND_RUN_NOT_STARTABLE', 'A cancelling run cannot be stopped; wait for cancellation to finish')
      if (run.status === 'running' && isLeaseLive(run, now)) {
        const control: BackgroundRunControl = { ...run.control, stopRequested: true, pauseRequested: true, stopRequestedBy: by, pauseRequestedBy: by, reason, requestedAt: now }
        const updated: BackgroundRun = { ...run, control, updatedAt: Math.max(run.updatedAt, now) }
        tx.put(NS_RUNS, runId, updated)
        appendEventTx(tx, 'run_stop_requested', run, { by, reason }, now)
        return { done: false as const, run: updated, forced: false }
      }
      const stopped = finalizeStoppedTx(tx, run, now, by, reason, run.lease?.active === true)
      return { done: true as const, run: stopped.run, forced: stopped.forced }
    }, { now })
    if (initial.done) return { run: initial.run, forced: initial.forced, waitedMs: Date.now() - started }
    const deadline = Date.now() + graceMs
    for (;;) {
      const run = this.getRun(runId)
      if (run.status !== 'running') return { run, forced: false, waitedMs: Date.now() - started }
      if (Date.now() >= deadline) break
      await sleep(Math.min(20, Math.max(1, deadline - Date.now())))
    }
    const workerPid = this.getRun(runId).lease?.pid
    const forcedResult = this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (run.status !== 'running') return { run, forced: false }
      if (run.lease !== undefined && run.lease.active && run.lease.expiresAt > now) {
        const lease: BackgroundLease = { ...run.lease, active: false, revokedAt: now, releaseReason: 'forced_stop' }
        const control: BackgroundRunControl = { ...run.control, stopRequested: true, pauseRequested: true, stopRequestedBy: by, pauseRequestedBy: by, reason, requestedAt: run.control.requestedAt ?? now }
        const updated: BackgroundRun = { ...run, lease, status: 'stopped', control, updatedAt: Math.max(run.updatedAt, now), finishedAt: now }
        tx.put(NS_RUNS, runId, updated)
        appendEventTx(tx, 'lease_revoked', run, { leaseId: lease.leaseId, generation: lease.generation, reason: lease.releaseReason ?? 'forced_stop' }, now)
        appendEventTx(tx, 'run_stopped', run, { by, reason, forced: true }, now)
        return { run: updated, forced: true }
      }
      return { run: finalizeStoppedTx(tx, run, now, by, reason, false).run, forced: false }
    }, { now })
    if (!forcedResult.forced) return { run: forcedResult.run, forced: false, waitedMs: Date.now() - started }
    if (workerPid !== undefined && workerPid > 0 && isProcessAlive(workerPid)) {
      try { process.kill(workerPid, 'SIGKILL') } catch { /* the worker may have exited between the liveness check and the kill */ }
      const killDeadline = Date.now() + 1000
      while (Date.now() < killDeadline && isProcessAlive(workerPid)) await sleep(20)
    }
    return { run: forcedResult.run, forced: true, workerPid, workerTerminated: workerPid !== undefined && !isProcessAlive(workerPid), waitedMs: Date.now() - started }
  }

  /** Operator reconciliation for a step whose effect outcome is unknown after a forced stop/crash. mark_completed records the effect as done without re-executing; retry authorizes one fresh attempt. The run is left paused for an explicit resume. */
  resolveUnknownStep(runId: string, stepId: string, options: ResolveUnknownStepOptions): ResolveUnknownStepResult {
    this.assertOpen()
    validateRunId(runId)
    validateStepId(stepId)
    if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'resolveUnknownStep options must be an object')
    if (options.action !== 'mark_completed' && options.action !== 'retry') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'action must be mark_completed or retry')
    const resolvedBy = requireText(options.resolvedBy, 'resolvedBy', 160)
    const note = optionalText(options.note, 'note', 500)
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    if (options.result !== undefined) { try { durableCanonicalJson(options.result) } catch (error) { throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'result is not strict JSON: ' + errorText(error)) } }
    return this.store.transact(HOST_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      if (run.status !== 'blocked') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'Only a blocked run has an unknown step to resolve; current status is ' + run.status)
      const steps = readStepsTx(tx, runId)
      const step = steps.find(candidate => candidate.stepId === stepId)
      if (step === undefined) throw new BackgroundError('BACKGROUND_STEP_NOT_FOUND', 'Background step not found: ' + stepId)
      if (step.status !== 'unknown') throw new BackgroundError('BACKGROUND_STEP_NOT_UNKNOWN', 'Step ' + stepId + ' is ' + step.status + ', not unknown')
      const resolution = withOptional({ action: options.action, resolvedBy, resolvedAt: now }, { note })
      let next: BackgroundStep
      if (options.action === 'mark_completed') {
        next = withOptional({ ...step, status: 'completed' as BackgroundStepStatus, completedAt: now, resolution }, { error: undefined, unknownAt: undefined, unknownReason: undefined, result: options.result })
      } else {
        next = withOptional({ ...step, status: 'pending' as BackgroundStepStatus, resolution }, { startedAt: undefined, completedAt: undefined, startedByGeneration: undefined, startedByLeaseId: undefined, result: undefined, error: undefined, unknownAt: undefined, unknownReason: undefined, cancelledAt: undefined })
      }
      tx.put(NS_STEPS, stepKey(runId, step.index), next)
      let updatedRun: BackgroundRun
      if (options.action === 'mark_completed' && step.index === run.cursorIndex) {
        updatedRun = withOptional({ ...run, status: 'paused' as BackgroundRunStatus, cursorIndex: run.cursorIndex + 1, completedSteps: run.completedSteps + 1, lastProgressAt: now, updatedAt: now }, { blockedReason: undefined })
      } else {
        updatedRun = withOptional({ ...run, status: 'paused' as BackgroundRunStatus, updatedAt: now }, { blockedReason: undefined })
      }
      tx.put(NS_RUNS, runId, updatedRun)
      appendEventTx(tx, options.action === 'mark_completed' ? 'step_resolved_completed' : 'step_reset_authorized', run, withOptional({ stepId, index: step.index, resolvedBy }, { note }), now)
      appendEventTx(tx, 'run_unblocked', run, { by: resolvedBy, action: options.action, stepId }, now)
      return { run: updatedRun, step: next }
    }, { now })
  }

  /** Record one watchdog observation, optionally recovering expired runs with fresh detached workers. */
  tickWatchdog(options: TickWatchdogOptions = {}): WatchdogTickResult {
    this.assertOpen()
    const result = observeBackgroundRuns(this.store, options)
    if (options.autoRecover === true) result.recovered = this.recoverRuns({ now: result.at, launch: true })
    return result
  }

  /** Restart-safe reconciliation: finalize abandoned cancellations and relaunch workers for expired running leases. Unknown effects still block and are never retried implicitly. */
  recoverRuns(options: { now?: number; launch?: boolean; worker?: StartBackgroundWorkerOptions } = {}): BackgroundRecoveryReport {
    this.assertOpen()
    if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'recoverRuns options must be an object')
    const now = options.now === undefined ? Date.now() : validateNow(options.now)
    if (options.launch !== undefined && typeof options.launch !== 'boolean') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'launch must be a boolean')
    if (options.worker !== undefined && (typeof options.worker !== 'object' || options.worker === null || Array.isArray(options.worker))) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'worker options must be an object')
    const launch = options.launch !== false
    const report: BackgroundRecoveryReport = { now, launchRequested: launch, launched: [], finalizedCancelled: [], skipped: [] }
    for (const candidate of this.listRuns()) {
      if (candidate.status === 'cancelling') {
        if (isLeaseLive(candidate, now)) { report.skipped.push({ runId: candidate.runId, reason: 'lease_live' }); continue }
        const finalized = this.store.transact(WATCHDOG_ACTOR, tx => {
          const current = readRunTx(tx, candidate.runId)
          if (current === undefined || current.status !== 'cancelling' || isLeaseLive(current, now)) return false
          cancelImmediatelyTx(tx, current, now, current.control.cancelRequestedBy ?? 'recovery', current.control.reason ?? 'cancel requested')
          return true
        }, { now })
        if (finalized) report.finalizedCancelled.push(candidate.runId)
        else report.skipped.push({ runId: candidate.runId, reason: 'lease_live' })
        continue
      }
      if (candidate.status !== 'running') continue
      if (isLeaseLive(candidate, now)) { report.skipped.push({ runId: candidate.runId, reason: 'lease_live' }); continue }
      if (candidate.approval.expiresAt !== undefined && now >= candidate.approval.expiresAt && candidate.lease?.active === true && holdsFence(candidate, candidate.lease.leaseId, candidate.lease.generation)) {
        const leaseId = candidate.lease.leaseId
        const generation = candidate.lease.generation
        const failed = this.store.transact(WORKER_ACTOR, tx => failWorkerRunTx(tx, candidate.runId, leaseId, generation, 'BACKGROUND_APPROVAL_EXPIRED', 'Approval expired before a replacement worker could start', now) !== undefined, { now })
        if (failed) { report.skipped.push({ runId: candidate.runId, reason: 'approval_expired' }); continue }
      }
      if (!launch) { report.skipped.push({ runId: candidate.runId, reason: 'launch_disabled' }); continue }
      const spawnNow = options.worker?.now ?? now
      const lockWaitMs = options.worker?.lockWaitMs ?? 1000
      const retryGraceMs = Math.max(1000, lockWaitMs + 1000, candidate.heartbeatMs * 3)
      // Reserve one recovery spawn per grace window so a fast watchdog cannot stampede replacements before the first child acquires its lease.
      const reservation = this.store.transact(WATCHDOG_ACTOR, tx => {
        const current = readRunTx(tx, candidate.runId)
        if (current === undefined || current.status !== 'running') return { ok: false as const, reason: 'status_changed' }
        if (isLeaseLive(current, now)) return { ok: false as const, reason: 'lease_live' }
        if (current.recoveryPending !== undefined && now < current.recoveryPending.notBefore) return { ok: false as const, reason: 'recovery_pending' }
        const reserved: BackgroundRun = { ...current, recoveryPending: { requestedAt: spawnNow, notBefore: now + retryGraceMs }, updatedAt: Math.max(current.updatedAt, now) }
        tx.put(NS_RUNS, current.runId, reserved)
        return { ok: true as const }
      }, { now })
      if (!reservation.ok) { report.skipped.push({ runId: candidate.runId, reason: reservation.reason }); continue }
      try {
        const workerOptions: StartBackgroundWorkerOptions = { ...(options.worker ?? {}), now: spawnNow }
        report.launched.push(this.startWorker(candidate.runId, workerOptions))
      } catch (error) {
        // Spawn failed before any worker existed: release the reservation so the next tick can retry immediately.
        this.store.transact(WATCHDOG_ACTOR, tx => {
          const current = readRunTx(tx, candidate.runId)
          if (current === undefined || current.recoveryPending?.requestedAt !== spawnNow || current.recoveryPending.notBefore !== now + retryGraceMs) return
          const cleared: BackgroundRun = { ...current, updatedAt: Math.max(current.updatedAt, now) }
          delete cleared.recoveryPending
          tx.put(NS_RUNS, current.runId, cleared)
        }, { now })
        report.skipped.push({ runId: candidate.runId, reason: error instanceof BackgroundError ? error.code : errorText(error) })
      }
    }
    return report
  }
}

function cancelImmediatelyTx(tx: DurableTransaction, run: BackgroundRun, now: number, by: string, reason: string): BackgroundRun {
  const steps = readStepsTx(tx, run.runId)
  for (const step of steps) {
    if (step.status !== 'running') continue
    const cancelled: BackgroundStep = { ...step, status: 'cancelled', cancelledAt: now }
    tx.put(NS_STEPS, stepKey(run.runId, step.index), cancelled)
    appendEventTx(tx, 'step_cancelled', run, { stepId: step.stepId, index: step.index, attempts: step.attempts, by, reason, immediate: true }, now)
  }
  let lease: BackgroundLease | undefined = run.lease
  let released = false
  if (lease !== undefined && lease.active) {
    lease = { ...lease, active: false, revokedAt: now, releaseReason: 'run_cancelled' }
    released = true
  }
  const control: BackgroundRunControl = { ...run.control, cancelRequested: true, cancelRequestedBy: by, reason, requestedAt: run.control.requestedAt ?? now }
  const updated: BackgroundRun = withOptional({ ...run, ...(lease === undefined ? {} : { lease }), status: 'cancelled' as BackgroundRunStatus, control, updatedAt: Math.max(run.updatedAt, now), finishedAt: now }, { failure: undefined, recoveryPending: undefined })
  tx.put(NS_RUNS, run.runId, updated)
  if (released && lease !== undefined) appendEventTx(tx, 'lease_released', run, { leaseId: lease.leaseId, generation: lease.generation, reason: lease.releaseReason ?? 'run_cancelled' }, now)
  appendEventTx(tx, 'run_cancelled', run, { by, reason, immediate: true, cancelledSteps: steps.filter(step => step.status === 'running').map(step => step.stepId) }, now)
  return updated
}

function finalizeStoppedTx(tx: DurableTransaction, run: BackgroundRun, now: number, by: string, reason: string, forced: boolean): { run: BackgroundRun; forced: boolean } {
  let lease: BackgroundLease | undefined = run.lease
  let revoked = false
  if (lease !== undefined && lease.active) {
    lease = { ...lease, active: false, revokedAt: now, releaseReason: forced ? 'forced_stop' : 'run_stopped' }
    revoked = true
  }
  const control: BackgroundRunControl = { ...run.control, stopRequested: true, pauseRequested: true, stopRequestedBy: by, pauseRequestedBy: by, reason, requestedAt: run.control.requestedAt ?? now }
  const updated: BackgroundRun = withOptional({ ...run, ...(lease === undefined ? {} : { lease }), status: 'stopped' as BackgroundRunStatus, control, updatedAt: Math.max(run.updatedAt, now), finishedAt: now }, { failure: undefined })
  tx.put(NS_RUNS, run.runId, updated)
  if (revoked && lease !== undefined) appendEventTx(tx, 'lease_revoked', run, { leaseId: lease.leaseId, generation: lease.generation, reason: lease.releaseReason ?? 'run_stopped' }, now)
  appendEventTx(tx, 'run_stopped', run, { by, reason, forced }, now)
  return { run: updated, forced }
}

function holdsFence(run: BackgroundRun, leaseId: string, generation: number): boolean {
  return run.lease !== undefined && run.lease.active && run.lease.leaseId === leaseId && run.lease.generation === generation && (run.status === 'running' || run.status === 'cancelling')
}

function finalizePausedTx(tx: DurableTransaction, run: BackgroundRun, now: number, by: string, reason: string): BackgroundRun {
  let lease = run.lease
  if (lease !== undefined && lease.active) {
    lease = { ...lease, active: false, releasedAt: now, releaseReason: 'paused' }
    appendEventTx(tx, 'lease_released', run, { leaseId: lease.leaseId, generation: lease.generation, reason: 'paused' }, now)
  }
  const updated: BackgroundRun = { ...run, ...(lease === undefined ? {} : { lease }), status: 'paused', updatedAt: Math.max(run.updatedAt, now) }
  tx.put(NS_RUNS, run.runId, updated)
  appendEventTx(tx, 'run_paused', run, { by, reason, previousStatus: run.status, worker: true }, now)
  return updated
}

function finalizeCompletedTx(tx: DurableTransaction, run: BackgroundRun, now: number): BackgroundRun {
  let lease = run.lease
  if (lease !== undefined && lease.active) {
    lease = { ...lease, active: false, releasedAt: now, releaseReason: 'completed' }
    appendEventTx(tx, 'lease_released', run, { leaseId: lease.leaseId, generation: lease.generation, reason: 'completed' }, now)
  }
  const updated: BackgroundRun = { ...run, ...(lease === undefined ? {} : { lease }), status: 'completed', updatedAt: Math.max(run.updatedAt, now), finishedAt: now }
  tx.put(NS_RUNS, run.runId, updated)
  appendEventTx(tx, 'run_completed', run, { completedSteps: run.completedSteps, totalSteps: run.totalSteps }, now)
  return updated
}

/** Marks a worker-owned run failed for a non-step reason (approval expiry, adapter failure, internal error) only while this worker still holds the fence. */
function failWorkerRunTx(tx: DurableTransaction, runId: string, leaseId: string, generation: number, code: string, message: string, now: number): BackgroundRun | undefined {
  const run = readRunTx(tx, runId)
  if (run === undefined || !holdsFence(run, leaseId, generation) || run.lease === undefined) return undefined
  const lease: BackgroundLease = { ...run.lease, active: false, releasedAt: now, releaseReason: code.toLowerCase() }
  const failure: BackgroundRunFailure = { code, message, at: now }
  const updated: BackgroundRun = { ...run, lease, status: 'failed', failure, updatedAt: Math.max(run.updatedAt, now), finishedAt: now }
  tx.put(NS_RUNS, runId, updated)
  appendEventTx(tx, 'lease_released', run, { leaseId, generation, reason: lease.releaseReason ?? code }, now)
  const kind: BackgroundAlertKind = code === 'BACKGROUND_APPROVAL_EXPIRED' ? 'approval_expired' : 'worker_internal_error'
  raiseAlertTx(tx, { run, kind, severity: 'critical', fingerprint: leaseId, message: code + ': ' + message, details: { code, leaseId, generation }, now })
  if (code === 'BACKGROUND_APPROVAL_EXPIRED') appendEventTx(tx, 'approval_expired', run, { approvalId: run.approval.approvalId, expiresAt: run.approval.expiresAt ?? null }, now)
  appendEventTx(tx, 'run_failed', run, { failure }, now)
  return updated
}

export interface BackgroundWorkerOptions {
  stateRoot: string
  runId: string
  workerId?: string
  /** Bound for waiting on the per-run kernel OS lock. Default 250 ms (the host launcher passes 1000 ms). */
  lockWaitMs?: number
  /** Explicit durable store file. Defaults to <stateRoot>/background/supervisor.sqlite. */
  storeFile?: string
}

function validExecutor(value: unknown): value is BackgroundExecutor {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { execute?: unknown; dispose?: unknown }
  return typeof candidate.execute === 'function' && (candidate.dispose === undefined || typeof candidate.dispose === 'function')
}

function validateWorkerEnvString(value: unknown, name: string, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', name + ' must be a non-empty string without NUL')
  return value
}

/**
 * Executes one approved background run in this process. Exported for the CLI and for tests; normal hosts spawn it with BackgroundSupervisor.startWorker/startRun. Returns a BACKGROUND_EXIT code. The kernel OS lock is acquired before the durable lease and released when this process exits or returns. */
export async function runBackgroundWorker(options: BackgroundWorkerOptions): Promise<number> {
  if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'Worker options are required')
  const stateRoot = resolve(validateWorkerEnvString(options.stateRoot, 'stateRoot'))
  const runId = validateRunId(options.runId)
  const workerId = options.workerId === undefined ? 'w_' + randomUUID() : validateWorkerId(options.workerId)
  const lockWaitMs = options.lockWaitMs === undefined ? 250 : integerInRange(options.lockWaitMs, 'lockWaitMs', 0, 30_000)
  const storeFile = options.storeFile === undefined ? backgroundStorePath(stateRoot) : resolve(validateWorkerEnvString(options.storeFile, 'storeFile'))
  const store = openDurableStateStore(storeFile, { busyTimeoutMs: 5000 })
  let lock: OsLockHandle | undefined
  let executor: BackgroundExecutor | undefined
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  try {
    readRun(store, runId)
    try {
      lock = await acquireOsLock(osLockPathFor(backgroundLocksDir(stateRoot), 'run-' + runId), { acquireTimeoutMs: lockWaitMs })
    } catch (error) {
      if (error instanceof OsLockError && error.code === 'OS_LOCK_TIMEOUT') {
        try {
          const rejectedAt = Date.now()
          store.transact(WORKER_ACTOR, tx => {
            const run = readRunTx(tx, runId)
            if (run !== undefined) appendEventTx(tx, 'lease_rejected', run, { workerId, pid: process.pid, reason: 'os_lock_held_by_live_worker' }, rejectedAt)
          }, { now: rejectedAt })
        } catch { /* rejection is best-effort; the exit code still reports it */ }
        return BACKGROUND_EXIT.leaseRejected
      }
      throw error
    }
    const claimAt = Date.now()
    const claim = store.transact(WORKER_ACTOR, tx => {
      const run = requireRunTx(tx, runId)
      const reject = (reason: string) => {
        appendEventTx(tx, 'lease_rejected', run, { workerId, pid: process.pid, reason, status: run.status }, claimAt)
        return { kind: 'rejected' as const, reason }
      }
      if (isTerminalStatus(run.status)) return reject('run_terminal_' + run.status)
      if (run.status !== 'queued' && run.status !== 'running') return reject('run_not_startable_' + run.status)
      if (run.control.cancelRequested || run.control.stopRequested || run.control.pauseRequested) return reject('control_requested')
      if (run.lease !== undefined && run.lease.active && run.lease.expiresAt > claimAt) return reject('lease_held_by_' + run.lease.workerId)
      const expiredPrevious = run.lease !== undefined && run.lease.active && run.lease.expiresAt <= claimAt ? run.lease : undefined
      const generation = run.fenceGeneration + 1
      const lease: BackgroundLease = {
        leaseId: randomUUID(), generation, workerId, pid: process.pid, hostname: hostname(),
        acquiredAt: claimAt, heartbeatAt: claimAt, expiresAt: claimAt + run.leaseMs, active: true,
      }
      const firstStart = run.status === 'queued' || run.startedAt === undefined
      const updated: BackgroundRun = withOptional({
        ...run, status: 'running' as BackgroundRunStatus, fenceGeneration: generation, lease,
        startedAt: run.startedAt ?? claimAt, lastHeartbeatAt: claimAt, updatedAt: Math.max(run.updatedAt, claimAt),
      }, { failure: undefined, recoveryPending: undefined })
      tx.put(NS_RUNS, runId, updated)
      appendEventTx(tx, 'lease_acquired', run, { leaseId: lease.leaseId, generation, workerId, pid: process.pid, previousLeaseId: expiredPrevious?.leaseId ?? null }, claimAt)
      if (expiredPrevious !== undefined) {
        raiseAlertTx(tx, {
          run, kind: 'lease_expired_takeover', severity: 'warning', fingerprint: expiredPrevious.leaseId,
          message: 'Lease ' + expiredPrevious.leaseId + ' expired and was taken over by ' + workerId + ' at generation ' + String(generation),
          details: { expiredLeaseId: expiredPrevious.leaseId, expiredGeneration: expiredPrevious.generation, newLeaseId: lease.leaseId, newGeneration: generation }, now: claimAt,
        })
      }
      if (firstStart) appendEventTx(tx, 'run_started', run, { workerId, pid: process.pid, leaseId: lease.leaseId, generation }, claimAt)
      return { kind: 'acquired' as const, run: updated, lease }
    }, { now: claimAt })
    if (claim.kind === 'rejected') return BACKGROUND_EXIT.leaseRejected
    const leaseId = claim.lease.leaseId
    const generation = claim.lease.generation
    const initialRun = claim.run
    const failWithoutExecutor = (code: string, message: string): number => {
      const at = Date.now()
      try {
        const failed = store.transact(WORKER_ACTOR, tx => failWorkerRunTx(tx, runId, leaseId, generation, code, message, at) !== undefined, { now: at })
        return failed ? BACKGROUND_EXIT.internalError : BACKGROUND_EXIT.fenceLost
      } catch { return BACKGROUND_EXIT.internalError }
    }
    if (initialRun.approval.expiresAt !== undefined && claimAt >= initialRun.approval.expiresAt) {
      return failWithoutExecutor('BACKGROUND_APPROVAL_EXPIRED', 'Approval expired at ' + String(initialRun.approval.expiresAt) + ' before the worker could start')
    }
    try {
      const loaded = await import(pathToFileURL(initialRun.executor.modulePath).href) as unknown as Record<string, unknown>
      const factory = loaded[initialRun.executor.exportName]
      if (typeof factory !== 'function') throw new Error('module has no exported function ' + initialRun.executor.exportName)
      const made: unknown = await (factory as BackgroundExecutorFactory)({ run: initialRun, stateRoot, storeFile: store.file, workerId, pid: process.pid })
      if (!validExecutor(made)) throw new Error('factory did not return { execute(step, ctx), dispose?() }')
      executor = made
    } catch (error) {
      return failWithoutExecutor('BACKGROUND_EXECUTOR_INVALID', 'Executor adapter failed to load: ' + errorText(error))
    }
    const controller = new AbortController()
    let fenceLost = false
    let heartbeatError: unknown
    const heartbeat = (): boolean => {
      if (fenceLost) return false
      const at = Date.now()
      try {
        const beat = store.transact(WORKER_ACTOR, tx => {
          const current = readRunTx(tx, runId)
          if (current === undefined || current.lease === undefined || !holdsFence(current, leaseId, generation)) return { ok: false as const }
          const renewed: BackgroundLease = { ...current.lease, heartbeatAt: at, expiresAt: at + current.leaseMs }
          tx.put(NS_RUNS, runId, { ...current, lease: renewed, lastHeartbeatAt: at, updatedAt: Math.max(current.updatedAt, at) })
          return { ok: true as const, control: current.control, status: current.status }
        }, { now: at })
        if (!beat.ok) {
          fenceLost = true
          if (!controller.signal.aborted) controller.abort(new Error('Background worker lease fence lost'))
          return false
        }
        if ((beat.control.cancelRequested || beat.status === 'cancelling') && !controller.signal.aborted) controller.abort(new Error('Background run cancellation requested'))
        return true
      } catch (error) { heartbeatError = error; return false }
    }
    heartbeatTimer = setInterval(heartbeat, initialRun.heartbeatMs)
    let exitCode: number = BACKGROUND_EXIT.ok
    try {
      const recoveredAt = Date.now()
      const recovery = store.transact(WORKER_ACTOR, tx => {
        const current = readRunTx(tx, runId)
        if (current === undefined || current.lease === undefined || !holdsFence(current, leaseId, generation)) return { kind: 'fence' as const }
        let blocked = false
        for (const step of readStepsTx(tx, runId)) {
          if (step.status !== 'running') continue
          if (step.retrySafe) {
            const reset: BackgroundStep = withOptional({ ...step, status: 'pending' as BackgroundStepStatus }, { startedAt: undefined, completedAt: undefined, startedByGeneration: undefined, startedByLeaseId: undefined, result: undefined, error: undefined, unknownAt: undefined, unknownReason: undefined, cancelledAt: undefined })
            tx.put(NS_STEPS, stepKey(runId, step.index), reset)
            appendEventTx(tx, 'step_reset_retry_safe', current, { stepId: step.stepId, index: step.index, attempts: step.attempts, previousLeaseId: step.startedByLeaseId ?? null }, recoveredAt)
          } else {
            const unknown: BackgroundStep = withOptional({ ...step, status: 'unknown' as BackgroundStepStatus, unknownAt: recoveredAt, unknownReason: 'Worker stopped after starting this step but before its completion checkpoint committed' }, { error: undefined })
            tx.put(NS_STEPS, stepKey(runId, step.index), unknown)
            appendEventTx(tx, 'step_unknown', current, { stepId: step.stepId, index: step.index, attempts: step.attempts, startedByGeneration: step.startedByGeneration ?? null, startedByLeaseId: step.startedByLeaseId ?? null }, recoveredAt)
            raiseAlertTx(tx, { run: current, kind: 'effect_outcome_unknown', severity: 'critical', fingerprint: leaseId + ':' + step.stepId, message: 'Step ' + step.stepId + ' was interrupted while running; its external effect outcome is unknown and must be reconciled', details: { stepId: step.stepId, index: step.index, attempts: step.attempts, leaseId, generation }, now: recoveredAt })
            blocked = true
          }
        }
        if (!blocked) return { kind: 'continue' as const }
        const lease: BackgroundLease = { ...current.lease, active: false, releasedAt: recoveredAt, releaseReason: 'effect_outcome_unknown' }
        const next: BackgroundRun = { ...current, lease, status: 'blocked', blockedReason: 'effect_outcome_unknown', updatedAt: recoveredAt }
        tx.put(NS_RUNS, runId, next)
        appendEventTx(tx, 'lease_released', current, { leaseId, generation, reason: lease.releaseReason ?? 'effect_outcome_unknown' }, recoveredAt)
        appendEventTx(tx, 'run_blocked', current, { reason: 'effect_outcome_unknown', leaseId, generation }, recoveredAt)
        return { kind: 'blocked' as const }
      }, { now: recoveredAt })
      if (recovery.kind === 'fence') return BACKGROUND_EXIT.fenceLost
      if (recovery.kind === 'blocked') return BACKGROUND_EXIT.blocked
      for (;;) {
        if (!heartbeat()) {
          if (fenceLost) { exitCode = BACKGROUND_EXIT.fenceLost; break }
          throw heartbeatError ?? new Error('Background heartbeat failed')
        }
        const boundaryAt = Date.now()
        const boundary = store.transact(WORKER_ACTOR, tx => {
          const current = readRunTx(tx, runId)
          if (current === undefined || !holdsFence(current, leaseId, generation)) return { kind: 'fence' as const }
          if (current.control.cancelRequested || current.status === 'cancelling') {
            cancelImmediatelyTx(tx, current, boundaryAt, current.control.cancelRequestedBy ?? 'operator', current.control.reason ?? 'cancel requested')
            return { kind: 'cancelled' as const }
          }
          if (current.approval.expiresAt !== undefined && boundaryAt >= current.approval.expiresAt) {
            const failed = failWorkerRunTx(tx, runId, leaseId, generation, 'BACKGROUND_APPROVAL_EXPIRED', 'Approval expired at ' + String(current.approval.expiresAt), boundaryAt)
            return failed === undefined ? { kind: 'fence' as const } : { kind: 'failed' as const }
          }
          if (current.control.stopRequested) {
            finalizeStoppedTx(tx, current, boundaryAt, current.control.stopRequestedBy ?? 'operator', current.control.reason ?? 'stop requested', false)
            return { kind: 'stopped' as const }
          }
          if (current.control.pauseRequested) {
            finalizePausedTx(tx, current, boundaryAt, current.control.pauseRequestedBy ?? 'operator', current.control.reason ?? 'pause requested')
            return { kind: 'paused' as const }
          }
          if (current.cursorIndex >= current.totalSteps) {
            finalizeCompletedTx(tx, current, boundaryAt)
            return { kind: 'completed' as const }
          }
          return { kind: 'continue' as const }
        }, { now: boundaryAt })
        if (boundary.kind === 'fence') { exitCode = BACKGROUND_EXIT.fenceLost; break }
        if (boundary.kind === 'failed') { exitCode = BACKGROUND_EXIT.runFailed; break }
        if (boundary.kind !== 'continue') { exitCode = BACKGROUND_EXIT.ok; break }
        const startAt = Date.now()
        const started = store.transact(WORKER_ACTOR, tx => {
          const current = readRunTx(tx, runId)
          if (current === undefined || !holdsFence(current, leaseId, generation)) return { kind: 'fence' as const }
          if (current.control.cancelRequested || current.status === 'cancelling') {
            cancelImmediatelyTx(tx, current, startAt, current.control.cancelRequestedBy ?? 'operator', current.control.reason ?? 'cancel requested')
            return { kind: 'cancelled' as const }
          }
          if (current.control.stopRequested) {
            finalizeStoppedTx(tx, current, startAt, current.control.stopRequestedBy ?? 'operator', current.control.reason ?? 'stop requested', false)
            return { kind: 'stopped' as const }
          }
          if (current.control.pauseRequested) {
            finalizePausedTx(tx, current, startAt, current.control.pauseRequestedBy ?? 'operator', current.control.reason ?? 'pause requested')
            return { kind: 'paused' as const }
          }
          const record = tx.get<BackgroundStep>(NS_STEPS, stepKey(runId, current.cursorIndex))
          if (record === undefined) throw new BackgroundError('BACKGROUND_STEP_NOT_FOUND', 'Plan step missing at cursor ' + String(current.cursorIndex))
          if (record.value.status !== 'pending') throw new BackgroundError('BACKGROUND_WORKER_ERROR', 'Plan step ' + record.value.stepId + ' is ' + record.value.status + ' at the execution cursor')
          const step: BackgroundStep = withOptional({ ...record.value, status: 'running' as BackgroundStepStatus, attempts: record.value.attempts + 1, startedAt: startAt, startedByGeneration: generation, startedByLeaseId: leaseId }, { result: undefined, error: undefined, unknownAt: undefined, unknownReason: undefined, cancelledAt: undefined })
          tx.put(NS_STEPS, stepKey(runId, step.index), step)
          const nextRun: BackgroundRun = { ...current, updatedAt: Math.max(current.updatedAt, startAt) }
          tx.put(NS_RUNS, runId, nextRun)
          appendEventTx(tx, 'step_started', current, { stepId: step.stepId, index: step.index, attempt: step.attempts, leaseId, generation }, startAt)
          return { kind: 'step' as const, run: nextRun, step }
        }, { now: startAt })
        if (started.kind === 'fence') { exitCode = BACKGROUND_EXIT.fenceLost; break }
        if (started.kind !== 'step') { exitCode = BACKGROUND_EXIT.ok; break }
        const step = started.step
        const execution: BackgroundStepExecution = withOptional({ runId, teamId: started.run.teamId, index: step.index, stepId: step.stepId, payload: step.payload, retrySafe: step.retrySafe, attempt: step.attempts }, { title: step.title })
        const context: BackgroundStepContext = {
          runId, teamId: started.run.teamId, stepId: step.stepId, stepIndex: step.index, attempt: step.attempts, leaseId, generation,
          signal: controller.signal,
          log(level, message, data) {
            try { appendBackgroundLog(stateRoot, runId, data === undefined ? { level, message, maxBytes: started.run.maxLogBytes } : { level, message, data, maxBytes: started.run.maxLogBytes }) } catch { /* logging must never crash execution */ }
          },
          heartbeat,
        }
        let resultValue: unknown
        try {
          resultValue = await executor.execute(execution, context)
          if (resultValue === undefined) resultValue = null
          durableCanonicalJson(resultValue)
        } catch (error) {
          if (fenceLost) { exitCode = BACKGROUND_EXIT.fenceLost; break }
          const message = describeStepFailure(error)
          const failedAt = Date.now()
          const failed = store.transact(WORKER_ACTOR, tx => {
            const current = readRunTx(tx, runId)
            if (current === undefined || current.lease === undefined || !holdsFence(current, leaseId, generation)) return { kind: 'fence' as const }
            if (current.control.cancelRequested || current.status === 'cancelling') {
              cancelImmediatelyTx(tx, current, failedAt, current.control.cancelRequestedBy ?? 'operator', current.control.reason ?? 'cancel requested')
              return { kind: 'cancelled' as const }
            }
            const record = tx.get<BackgroundStep>(NS_STEPS, stepKey(runId, step.index))
            if (record === undefined || record.value.status !== 'running' || record.value.startedByLeaseId !== leaseId || record.value.startedByGeneration !== generation) throw new BackgroundError('BACKGROUND_FENCE_STALE', 'Step ownership changed before failure could be recorded')
            const failedStep: BackgroundStep = { ...record.value, status: 'failed', error: message }
            tx.put(NS_STEPS, stepKey(runId, step.index), failedStep)
            const lease: BackgroundLease = { ...current.lease, active: false, releasedAt: failedAt, releaseReason: 'step_failed' }
            const failure: BackgroundRunFailure = { stepId: step.stepId, code: 'BACKGROUND_STEP_FAILED', message, at: failedAt }
            const next: BackgroundRun = { ...current, lease, status: 'failed', failure, updatedAt: Math.max(current.updatedAt, failedAt), finishedAt: failedAt }
            tx.put(NS_RUNS, runId, next)
            appendEventTx(tx, 'step_failed', current, { stepId: step.stepId, index: step.index, attempt: step.attempts, error: message }, failedAt)
            appendEventTx(tx, 'lease_released', current, { leaseId, generation, reason: 'step_failed' }, failedAt)
            raiseAlertTx(tx, { run: current, kind: 'step_failed', severity: 'critical', fingerprint: leaseId + ':' + step.stepId + ':' + String(step.attempts), message: 'Background step ' + step.stepId + ' failed: ' + message, details: { stepId: step.stepId, index: step.index, attempt: step.attempts, code: 'BACKGROUND_STEP_FAILED' }, now: failedAt })
            appendEventTx(tx, 'run_failed', current, { failure }, failedAt)
            return { kind: 'failed' as const }
          }, { now: failedAt })
          if (failed.kind === 'fence') exitCode = BACKGROUND_EXIT.fenceLost
          else if (failed.kind === 'cancelled') exitCode = BACKGROUND_EXIT.ok
          else exitCode = BACKGROUND_EXIT.runFailed
          break
        }
        const completedAt = Date.now()
        const completed = store.transact(WORKER_ACTOR, tx => {
          const current = readRunTx(tx, runId)
          if (current === undefined || !holdsFence(current, leaseId, generation)) return false
          const record = tx.get<BackgroundStep>(NS_STEPS, stepKey(runId, step.index))
          if (record === undefined || record.value.status !== 'running' || record.value.startedByLeaseId !== leaseId || record.value.startedByGeneration !== generation) return false
          const done: BackgroundStep = withOptional({ ...record.value, status: 'completed' as BackgroundStepStatus, completedAt, result: resultValue as BackgroundJsonValue }, { error: undefined, unknownAt: undefined, unknownReason: undefined })
          tx.put(NS_STEPS, stepKey(runId, step.index), done)
          const nextRun: BackgroundRun = { ...current, cursorIndex: step.index + 1, completedSteps: current.completedSteps + 1, lastProgressAt: completedAt, updatedAt: Math.max(current.updatedAt, completedAt) }
          tx.put(NS_RUNS, runId, nextRun)
          appendEventTx(tx, 'step_completed', current, { stepId: step.stepId, index: step.index, attempt: step.attempts, nextCursorIndex: step.index + 1 }, completedAt)
          return true
        }, { now: completedAt })
        if (!completed) { exitCode = BACKGROUND_EXIT.fenceLost; break }
        await sleep(0)
      }
    } catch (error) {
      const failedAt = Date.now()
      try { store.transact(WORKER_ACTOR, tx => failWorkerRunTx(tx, runId, leaseId, generation, 'BACKGROUND_WORKER_ERROR', errorText(error), failedAt), { now: failedAt }) } catch { /* best effort; lease expiry/watchdog remains authoritative */ }
      exitCode = BACKGROUND_EXIT.internalError
    } finally {
      if (heartbeatTimer !== undefined) { clearInterval(heartbeatTimer); heartbeatTimer = undefined }
      if (executor !== undefined) { const owned = executor; executor = undefined; if (owned.dispose !== undefined) { try { await owned.dispose() } catch { /* disposal errors do not change the durable outcome */ } } }
    }
    return exitCode
  } finally {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
    if (executor !== undefined) { const owned = executor; executor = undefined; if (owned.dispose !== undefined) { try { await owned.dispose() } catch { /* best effort on exceptional exit */ } } }
    if (lock !== undefined) { try { lock.releaseSync() } catch { /* the kernel releases the OS lock on process exit */ } }
    store.close()
  }
}

/** One durable observation pass. Roots are not spawned here; BackgroundSupervisor.tickWatchdog adds recovery when requested. */
export function observeBackgroundRuns(store: DurableStateStore, options: TickWatchdogOptions = {}): WatchdogTickResult {
  if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'watchdog options must be an object')
  const at = options.now === undefined ? Date.now() : validateNow(options.now)
  const stallOverride = options.stallAfterMs === undefined ? undefined : integerInRange(options.stallAfterMs, 'stallAfterMs', 1, 3_600_000)
  const digestIntervalMs = options.digestIntervalMs === undefined ? BACKGROUND_DEFAULT_DIGEST_INTERVAL_MS : integerInRange(options.digestIntervalMs, 'digestIntervalMs', 0, 365 * 86_400_000)
  if (options.forceDigest !== undefined && typeof options.forceDigest !== 'boolean') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'forceDigest must be a boolean')
  if (options.autoRecover !== undefined && typeof options.autoRecover !== 'boolean') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'autoRecover must be a boolean')
  return store.transact(WATCHDOG_ACTOR, tx => {
    const runs = listRunRecords(tx)
    const meta = tx.get<{ lastTickAt: number; lastDigestAt: number }>(NS_META, 'watchdog')
    let alertsCreated = 0
    let alertsUpdated = 0
    const stale = new Set<string>()
    const noteAlert = (outcome: { created: boolean; updated: boolean }): void => {
      if (outcome.created) alertsCreated += 1
      if (outcome.updated) alertsUpdated += 1
    }
    for (const run of runs) {
      if (run.status !== 'running' && run.status !== 'cancelling') continue
      if (run.lease === undefined || !run.lease.active) {
        if (run.status === 'running') {
          noteAlert(raiseAlertTx(tx, { run, kind: 'worker_missing', severity: 'warning', fingerprint: 'no-active-lease', message: 'Run ' + run.runId + ' is running without an active worker lease', details: { cursorIndex: run.cursorIndex, totalSteps: run.totalSteps }, now: at }))
        }
        continue
      }
      const lease = run.lease
      const threshold = stallOverride ?? run.stallAfterMs
      const age = at - lease.heartbeatAt
      if (age > threshold) {
        stale.add(run.runId)
        const critical = at >= lease.expiresAt
        noteAlert(raiseAlertTx(tx, {
          run, kind: 'worker_heartbeat_stale', severity: critical ? 'critical' : 'warning', fingerprint: lease.leaseId,
          message: 'Worker ' + lease.workerId + ' (pid ' + String(lease.pid) + ') has not renewed its lease for ' + String(age) + ' ms (threshold ' + String(threshold) + ' ms)',
          details: { leaseId: lease.leaseId, generation: lease.generation, workerId: lease.workerId, pid: lease.pid, heartbeatAt: lease.heartbeatAt, heartbeatAgeMs: age, stallAfterMs: threshold }, now: at,
        }))
      }
      if (at >= lease.expiresAt) {
        stale.add(run.runId)
        noteAlert(raiseAlertTx(tx, {
          run, kind: 'worker_lease_expired', severity: 'critical', fingerprint: lease.leaseId,
          message: 'Worker lease ' + lease.leaseId + ' for run ' + run.runId + ' expired at ' + String(lease.expiresAt) + ' (generation ' + String(lease.generation) + ')',
          details: { leaseId: lease.leaseId, generation: lease.generation, workerId: lease.workerId, pid: lease.pid, expiresAt: lease.expiresAt, overdueMs: at - lease.expiresAt }, now: at,
        }))
      }
    }
    const staleRunIds = [...stale].sort()
    const previousDigestAt = meta?.value.lastDigestAt ?? 0
    let digest: BackgroundDigest | undefined
    if (options.forceDigest === true || at - previousDigestAt >= digestIntervalMs) {
      digest = buildDigestTx(tx, at, previousDigestAt, staleRunIds)
    }
    tx.put(NS_META, 'watchdog', { lastTickAt: at, lastDigestAt: digest === undefined ? previousDigestAt : at })
    return digest === undefined ? { at, staleRunIds, alertsCreated, alertsUpdated } : { at, staleRunIds, alertsCreated, alertsUpdated, digest }
  }, { now: at })
}

export function startWatchdog(supervisor: BackgroundSupervisor, options: BackgroundWatchdogOptions = {}): BackgroundWatchdogHandle {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'watchdog options must be an object')
  const intervalMs = options.intervalMs === undefined ? 1000 : integerInRange(options.intervalMs, 'intervalMs', 10, 3_600_000)
  const maxTicks = options.maxTicks === undefined ? undefined : integerInRange(options.maxTicks, 'maxTicks', 1, 1_000_000_000)
  if (options.onTick !== undefined && typeof options.onTick !== 'function') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'onTick must be a function')
  if (options.onError !== undefined && typeof options.onError !== 'function') throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'onError must be a function')
  const tickOptions: TickWatchdogOptions = {}
  if (options.digestIntervalMs !== undefined) tickOptions.digestIntervalMs = options.digestIntervalMs
  if (options.stallAfterMs !== undefined) tickOptions.stallAfterMs = options.stallAfterMs
  if (options.autoRecover !== undefined) tickOptions.autoRecover = options.autoRecover
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let ticks = 0
  const stop = (): void => { stopped = true; if (timer !== undefined) { clearTimeout(timer); timer = undefined } }
  const schedule = (): void => { if (!stopped) { timer = setTimeout(fire, intervalMs); timer.unref() } }
  const fire = (): void => {
    timer = undefined
    if (stopped) return
    ticks += 1
    try { options.onTick?.(supervisor.tickWatchdog(tickOptions)) } catch (error) { try { options.onError?.(error) } catch { /* observer errors are contained */ } }
    if (maxTicks !== undefined && ticks >= maxTicks) { stop(); return }
    schedule()
  }
  schedule()
  return { stop }
}

function watchdogCliArgs(options: StartDetachedWatchdogOptions): string[] {
  if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'watchdog options must be an object')
  const args = ['watchdog']
  if (options.intervalMs !== undefined) args.push('--interval-ms', String(integerInRange(options.intervalMs, 'intervalMs', 10, 3_600_000)))
  if (options.digestIntervalMs !== undefined) args.push('--digest-interval-ms', String(integerInRange(options.digestIntervalMs, 'digestIntervalMs', 0, 365 * 86_400_000)))
  if (options.stallAfterMs !== undefined) args.push('--stall-after-ms', String(integerInRange(options.stallAfterMs, 'stallAfterMs', 1, 3_600_000)))
  if (options.autoRecover === true) args.push('--auto-recover')
  if (options.maxTicks !== undefined) args.push('--max-ticks', String(integerInRange(options.maxTicks, 'maxTicks', 1, 1_000_000_000)))
  return args
}

/** Spawn a separate detached watchdog process. Its stdout is ignored; use tickWatchdog/store events for observations. */
export function startWatchdogDetached(stateRoot: string, options: StartDetachedWatchdogOptions = {}): StartedBackgroundWatchdog {
  if (!isRecord(options)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'watchdog options must be an object')
  const root = resolve(validateWorkerEnvString(stateRoot, 'stateRoot'))
  if (options.env !== undefined && !isRecord(options.env)) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'env must be a string map')
  mkdirSync(root, { recursive: true })
  const args = [selfEntry(), '--state-root', root, ...watchdogCliArgs(options)]
  if (options.storeFile !== undefined) args.push('--store-file', resolve(requireText(options.storeFile, 'storeFile', 4096)))
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (options.env !== undefined) for (const [key, value] of Object.entries(options.env)) { if (typeof value !== 'string' || key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) throw new BackgroundError('BACKGROUND_INVALID_ARGUMENT', 'invalid watchdog environment entry: ' + key); env[key] = value }
  let pid: number | undefined
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: root, env })
    pid = child.pid
    child.on('error', () => { /* an absent watchdog surfaces as missing digest updates */ })
    child.unref()
  } catch (error) { throw new BackgroundError('BACKGROUND_SPAWN_FAILED', 'Failed to spawn detached watchdog: ' + errorText(error)) }
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) throw new BackgroundError('BACKGROUND_SPAWN_FAILED', 'Detached watchdog did not receive a pid')
  return { pid, detached: true, entry: selfEntry(), spawnedAt: Date.now() }
}

class CliUsageError extends Error {}

function parseCliFlags(args: string[], valueFlags: readonly string[], booleanFlags: readonly string[]): Map<string, string | true> {
  const parsed = new Map<string, string | true>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string
    if (!arg.startsWith('--')) throw new CliUsageError('unexpected positional argument: ' + arg)
    if (parsed.has(arg)) throw new CliUsageError('duplicate option: ' + arg)
    if (valueFlags.includes(arg)) {
      const value = args[index + 1]
      if (value === undefined || value.startsWith('--')) throw new CliUsageError('missing value for ' + arg)
      parsed.set(arg, value)
      index += 1
    } else if (booleanFlags.includes(arg)) {
      parsed.set(arg, true)
    } else {
      throw new CliUsageError('unknown option: ' + arg)
    }
  }
  return parsed
}

function cliText(flags: Map<string, string | true>, name: string, required: boolean): string | undefined {
  const value = flags.get(name)
  if (value === undefined) { if (required) throw new CliUsageError('missing required option ' + name); return undefined }
  if (value === true || value.length === 0 || value.includes('\0')) throw new CliUsageError(name + ' requires a non-empty value')
  return value
}

function cliInteger(flags: Map<string, string | true>, name: string, min: number, max: number): number | undefined {
  const raw = cliText(flags, name, false)
  if (raw === undefined) return undefined
  if (!/^[0-9]+$/.test(raw)) throw new CliUsageError(name + ' must be an integer')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new CliUsageError(name + ' must be between ' + String(min) + ' and ' + String(max))
  return value
}

const BACKGROUND_CLI_USAGE = 'usage: background-supervisor.js worker --state-root DIR --run-id ID [--worker-id ID] [--lock-wait-ms MS] [--store-file FILE] | watchdog --state-root DIR [--interval-ms MS] [--digest-interval-ms MS] [--stall-after-ms MS] [--auto-recover] [--force-digest] [--max-ticks N] [--store-file FILE]'

/** Supported external CLI path for a worker or a standalone watchdog. Workers survive the host process tree ending only when the OS does not kill the detached process; see docs/background-supervisor-contract.md. */
export async function runBackgroundCli(argv: string[]): Promise<number> {
  const command = argv[0]
  const args = argv.slice(1)
  try {
    if (command === 'worker') {
      const flags = parseCliFlags(args, ['--state-root', '--run-id', '--worker-id', '--lock-wait-ms', '--store-file'], [])
      const options: BackgroundWorkerOptions = { stateRoot: cliText(flags, '--state-root', true) as string, runId: cliText(flags, '--run-id', true) as string }
      const workerId = cliText(flags, '--worker-id', false); if (workerId !== undefined) options.workerId = workerId
      const lockWaitMs = cliInteger(flags, '--lock-wait-ms', 0, 30_000); if (lockWaitMs !== undefined) options.lockWaitMs = lockWaitMs
      const storeFile = cliText(flags, '--store-file', false); if (storeFile !== undefined) options.storeFile = storeFile
      return await runBackgroundWorker(options)
    }
    if (command === 'watchdog') {
      const flags = parseCliFlags(args, ['--state-root', '--interval-ms', '--digest-interval-ms', '--stall-after-ms', '--max-ticks', '--store-file'], ['--auto-recover', '--force-digest'])
      const stateRoot = resolve(cliText(flags, '--state-root', true) as string)
      const intervalMs = cliInteger(flags, '--interval-ms', 10, 3_600_000) ?? 1000
      const digestIntervalMs = cliInteger(flags, '--digest-interval-ms', 0, 365 * 86_400_000)
      const stallAfterMs = cliInteger(flags, '--stall-after-ms', 1, 3_600_000)
      const maxTicks = cliInteger(flags, '--max-ticks', 1, 1_000_000_000)
      const storeFile = cliText(flags, '--store-file', false)
      mkdirSync(stateRoot, { recursive: true })
      const tickOptions: TickWatchdogOptions = {}
      if (digestIntervalMs !== undefined) tickOptions.digestIntervalMs = digestIntervalMs
      if (stallAfterMs !== undefined) tickOptions.stallAfterMs = stallAfterMs
      if (flags.has('--auto-recover')) tickOptions.autoRecover = true
      if (flags.has('--force-digest')) tickOptions.forceDigest = true
      const lock = await acquireOsLock(osLockPathFor(backgroundLocksDir(stateRoot), 'watchdog'), { acquireTimeoutMs: 0 })
      let supervisor: BackgroundSupervisor | undefined
      let stopping = false
      const onStop = (): void => { stopping = true }
      process.once('SIGINT', onStop)
      process.once('SIGTERM', onStop)
      try {
        supervisor = new BackgroundSupervisor(storeFile === undefined ? { stateRoot } : { stateRoot, storeFile: resolve(storeFile) })
        let ticks = 0
        for (;;) {
          const result = supervisor.tickWatchdog(tickOptions)
          process.stdout.write(JSON.stringify(result) + '\n')
          ticks += 1
          if (stopping || (maxTicks !== undefined && ticks >= maxTicks)) break
          await sleep(intervalMs)
        }
        return 0
      } finally {
        process.removeListener('SIGINT', onStop)
        process.removeListener('SIGTERM', onStop)
        if (supervisor !== undefined) supervisor.close()
        try { lock.releaseSync() } catch { /* the kernel releases it on exit */ }
      }
    }
    throw new CliUsageError('unknown command')
  } catch (error) {
    if (error instanceof CliUsageError) { process.stderr.write('background-supervisor: ' + error.message + '\n' + BACKGROUND_CLI_USAGE + '\n'); return BACKGROUND_EXIT.invalid }
    if (error instanceof OsLockError && error.code === 'OS_LOCK_TIMEOUT') { process.stderr.write('background-supervisor: another watchdog already owns the OS lock\n'); return BACKGROUND_EXIT.leaseRejected }
    if (error instanceof BackgroundError && (error.code === 'BACKGROUND_RUN_NOT_FOUND' || error.code === 'BACKGROUND_INVALID_ARGUMENT')) { process.stderr.write('background-supervisor: ' + error.message + '\n'); return BACKGROUND_EXIT.invalid }
    process.stderr.write('background-supervisor: ' + errorText(error) + '\n')
    return BACKGROUND_EXIT.internalError
  }
}

function invokedAsMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try { return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url)) } catch { return resolve(entry) === resolve(fileURLToPath(import.meta.url)) }
}

if (invokedAsMainModule()) {
  void runBackgroundCli(process.argv.slice(2)).then(code => { process.exitCode = code }, error => { process.stderr.write('background-supervisor: ' + errorText(error) + '\n'); process.exitCode = BACKGROUND_EXIT.internalError })
}
