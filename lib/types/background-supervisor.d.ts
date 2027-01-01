import type { DurableStateStore } from './durable-state.ts';
export declare const BACKGROUND_SUPERVISOR_FORMAT = "agent-teams-background-supervisor@1";
export declare const BACKGROUND_RUN_SCHEMA = "agent-teams-background-run";
export declare const BACKGROUND_STEP_SCHEMA = "agent-teams-background-step";
export declare const BACKGROUND_EVENT_SCHEMA = "agent-teams-background-event";
export declare const BACKGROUND_ALERT_SCHEMA = "agent-teams-background-alert";
export declare const BACKGROUND_DIGEST_SCHEMA = "agent-teams-background-digest";
export declare const BACKGROUND_SUPERVISOR_VERSION = 1;
export declare const BACKGROUND_DEFAULT_LEASE_MS = 15000;
export declare const BACKGROUND_DEFAULT_HEARTBEAT_MS = 2000;
export declare const BACKGROUND_DEFAULT_STALL_AFTER_MS = 8000;
export declare const BACKGROUND_DEFAULT_DIGEST_INTERVAL_MS = 60000;
export declare const BACKGROUND_DEFAULT_MAX_LOG_BYTES: number;
export declare const BACKGROUND_MAX_STEPS = 500;
export declare const BACKGROUND_LOGS_KEPT = 2;
export declare const BACKGROUND_EXECUTOR_FACTORY_EXPORT = "createBackgroundExecutor";
export declare const BACKGROUND_EXIT: Readonly<{
    ok: 0;
    runFailed: 1;
    leaseRejected: 2;
    internalError: 3;
    blocked: 4;
    fenceLost: 5;
    invalid: 64;
}>;
export declare const BACKGROUND_LIMITATIONS: readonly string[];
export declare const BACKGROUND_LOG_LIMITATIONS = "Logs are local files capped at maxBytes each with one rotated predecessor; older history is discarded. Log messages are caller-supplied and are not secret-scrubbed.";
export type BackgroundRunStatus = 'queued' | 'running' | 'paused' | 'stopped' | 'cancelling' | 'cancelled' | 'completed' | 'failed' | 'blocked';
export type BackgroundStepStatus = 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
export type BackgroundJsonValue = null | boolean | number | string | BackgroundJsonValue[] | {
    [key: string]: BackgroundJsonValue;
};
export type BackgroundAlertSeverity = 'warning' | 'critical';
export type BackgroundAlertStatus = 'open' | 'acknowledged';
export type BackgroundAlertKind = 'worker_heartbeat_stale' | 'worker_lease_expired' | 'worker_missing' | 'lease_expired_takeover' | 'effect_outcome_unknown' | 'step_failed' | 'approval_expired' | 'worker_internal_error';
export type BackgroundEventType = 'run_created' | 'worker_spawned' | 'lease_acquired' | 'lease_released' | 'lease_rejected' | 'lease_revoked' | 'run_started' | 'run_pause_requested' | 'run_paused' | 'run_stop_requested' | 'run_stopped' | 'run_cancel_requested' | 'run_cancelled' | 'run_resumed' | 'run_completed' | 'run_failed' | 'run_blocked' | 'run_unblocked' | 'step_started' | 'step_completed' | 'step_failed' | 'step_cancelled' | 'step_unknown' | 'step_reset_retry_safe' | 'step_resolved_completed' | 'step_reset_authorized' | 'alert_raised' | 'alert_acknowledged' | 'digest_created' | 'approval_expired';
export declare class BackgroundError extends Error {
    readonly name = "BackgroundError";
    readonly code: BackgroundErrorCode;
    readonly details?: Readonly<Record<string, unknown>>;
    constructor(code: BackgroundErrorCode, message: string, details?: Readonly<Record<string, unknown>>);
}
export type BackgroundErrorCode = 'BACKGROUND_INVALID_ARGUMENT' | 'BACKGROUND_APPROVAL_REQUIRED' | 'BACKGROUND_APPROVAL_EXPIRED' | 'BACKGROUND_RUN_EXISTS' | 'BACKGROUND_RUN_NOT_FOUND' | 'BACKGROUND_RUN_TERMINAL' | 'BACKGROUND_RUN_BLOCKED' | 'BACKGROUND_RUN_NOT_STARTABLE' | 'BACKGROUND_RUN_NOT_PAUSABLE' | 'BACKGROUND_RUN_NOT_CANCELLABLE' | 'BACKGROUND_LEASE_HELD' | 'BACKGROUND_FENCE_STALE' | 'BACKGROUND_STEP_NOT_FOUND' | 'BACKGROUND_STEP_NOT_UNKNOWN' | 'BACKGROUND_EXECUTOR_INVALID' | 'BACKGROUND_SPAWN_FAILED' | 'BACKGROUND_ALERT_NOT_FOUND' | 'BACKGROUND_LOG_INVALID' | 'BACKGROUND_SUPERVISOR_CLOSED' | 'BACKGROUND_UNSUPPORTED_SCHEMA' | 'BACKGROUND_WORKER_ERROR';
export interface BackgroundRunApproval {
    /** Identifier of the durable approval decision minted by the host. */
    approvalId: string;
    /** Human/operator identity the host attributes the approval to. */
    approvedBy: string;
    /** Free-form approved scope (for example the run/team plan digest); host attestation only. */
    scope: string;
    approvedAt: number;
    /** Optional epoch-ms expiry; worker refuses to start further steps after it. */
    expiresAt?: number;
}
export interface BackgroundExecutorRef {
    /** Absolute path of a trusted ESM module exporting a BackgroundExecutor factory. */
    modulePath: string;
    /** Named export; defaults to createBackgroundExecutor. */
    exportName: string;
}
export interface BackgroundRunControl {
    pauseRequested: boolean;
    stopRequested: boolean;
    cancelRequested: boolean;
    pauseRequestedBy?: string;
    stopRequestedBy?: string;
    cancelRequestedBy?: string;
    reason?: string;
    requestedAt?: number;
}
export interface BackgroundLease {
    /** Random per-acquisition id; every fenced write names it. */
    leaseId: string;
    generation: number;
    workerId: string;
    pid: number;
    hostname: string;
    acquiredAt: number;
    heartbeatAt: number;
    expiresAt: number;
    active: boolean;
    releasedAt?: number;
    revokedAt?: number;
    releaseReason?: string;
}
export interface BackgroundRunFailure {
    stepId?: string;
    code: string;
    message: string;
    at: number;
}
export interface BackgroundRun {
    schema: typeof BACKGROUND_RUN_SCHEMA;
    version: typeof BACKGROUND_SUPERVISOR_VERSION;
    runId: string;
    teamId: string;
    title?: string;
    status: BackgroundRunStatus;
    approval: BackgroundRunApproval;
    executor: BackgroundExecutorRef;
    totalSteps: number;
    cursorIndex: number;
    completedSteps: number;
    /** Timing policy chosen for this run. */
    leaseMs: number;
    heartbeatMs: number;
    stallAfterMs: number;
    maxLogBytes: number;
    control: BackgroundRunControl;
    /** Monotonic fencing generation; incremented for every lease acquisition. */
    fenceGeneration: number;
    lease?: BackgroundLease;
    workerStarts: number;
    createdAt: number;
    updatedAt: number;
    startedAt?: number;
    finishedAt?: number;
    lastHeartbeatAt?: number;
    lastProgressAt?: number;
    blockedReason?: string;
    failure?: BackgroundRunFailure;
    /** Advisory watchdog reservation while a replacement worker is being spawned; cleared when a worker acquires its lease. */
    recoveryPending?: {
        requestedAt: number;
        notBefore: number;
    };
}
export interface BackgroundStep {
    schema: typeof BACKGROUND_STEP_SCHEMA;
    version: typeof BACKGROUND_SUPERVISOR_VERSION;
    runId: string;
    index: number;
    stepId: string;
    title?: string;
    payload: BackgroundJsonValue;
    retrySafe: boolean;
    status: BackgroundStepStatus;
    attempts: number;
    startedAt?: number;
    completedAt?: number;
    startedByGeneration?: number;
    startedByLeaseId?: string;
    result?: BackgroundJsonValue;
    error?: string;
    unknownAt?: number;
    unknownReason?: string;
    cancelledAt?: number;
    resolution?: {
        action: 'mark_completed' | 'retry';
        resolvedBy: string;
        resolvedAt: number;
        note?: string;
    };
}
export interface BackgroundEvent {
    schema: typeof BACKGROUND_EVENT_SCHEMA;
    version: typeof BACKGROUND_SUPERVISOR_VERSION;
    seq: number;
    type: BackgroundEventType;
    runId: string;
    teamId: string;
    at: number;
    data: BackgroundJsonValue;
}
export interface BackgroundAlert {
    schema: typeof BACKGROUND_ALERT_SCHEMA;
    version: typeof BACKGROUND_SUPERVISOR_VERSION;
    alertId: string;
    runId: string;
    teamId: string;
    kind: BackgroundAlertKind;
    severity: BackgroundAlertSeverity;
    status: BackgroundAlertStatus;
    fingerprint: string;
    message: string;
    details: Record<string, BackgroundJsonValue>;
    createdAt: number;
    lastSeenAt: number;
    occurrences: number;
    acknowledgedAt?: number;
    acknowledgedBy?: string;
}
export interface BackgroundDigestRun {
    runId: string;
    teamId: string;
    status: BackgroundRunStatus;
    cursorIndex: number;
    totalSteps: number;
    completedSteps: number;
    leaseGeneration?: number;
    lastHeartbeatAt?: number;
    stalled: boolean;
}
export interface BackgroundDigest {
    schema: typeof BACKGROUND_DIGEST_SCHEMA;
    version: typeof BACKGROUND_SUPERVISOR_VERSION;
    digestId: string;
    createdAt: number;
    windowStart: number;
    windowEnd: number;
    runs: BackgroundDigestRun[];
    totalRuns: number;
    countsByStatus: Record<string, number>;
    activeWorkers: number;
    staleRunIds: string[];
    openAlerts: number;
    newAlertIds: string[];
    text: string;
}
export type BackgroundLogLevel = 'debug' | 'info' | 'warn' | 'error';
/** Loaded inside the detached worker. It runs one plan step; all durable bookkeeping stays in the worker runtime. */
export interface BackgroundExecutor {
    execute(step: BackgroundStepExecution, context: BackgroundStepContext): unknown | Promise<unknown>;
    dispose?(): void | Promise<void>;
}
export interface BackgroundStepExecution {
    runId: string;
    teamId: string;
    index: number;
    stepId: string;
    title?: string;
    payload: BackgroundJsonValue;
    retrySafe: boolean;
    attempt: number;
}
export interface BackgroundStepContext {
    runId: string;
    teamId: string;
    stepId: string;
    stepIndex: number;
    attempt: number;
    leaseId: string;
    generation: number;
    /** Aborted when cancel is requested or the lease fence is lost; pause/graceful stop wait for the current step to return. */
    signal: AbortSignal;
    log(level: BackgroundLogLevel, message: string, data?: BackgroundJsonValue): void;
    /** Renews the lease immediately. Returns false when the fence is no longer owned by this worker. */
    heartbeat(): boolean;
}
export interface BackgroundExecutorFactoryContext {
    run: BackgroundRun;
    stateRoot: string;
    storeFile: string;
    workerId: string;
    pid: number;
}
export type BackgroundExecutorFactory = (context: BackgroundExecutorFactoryContext) => BackgroundExecutor | Promise<BackgroundExecutor>;
export interface BackgroundStepInput {
    stepId: string;
    title?: string;
    payload?: BackgroundJsonValue;
    /** Opt-in to automatic retry after an interrupted attempt. Only for idempotent effects. Default false. */
    retrySafe?: boolean;
}
export interface BackgroundRunApprovalInput {
    approvalId: string;
    approvedBy: string;
    scope: string;
    approvedAt: number;
    expiresAt?: number;
}
export interface CreateBackgroundRunInput {
    runId?: string;
    teamId: string;
    title?: string;
    approval: BackgroundRunApprovalInput;
    executor: string | {
        modulePath: string;
        exportName?: string;
    };
    steps: BackgroundStepInput[];
    leaseMs?: number;
    heartbeatMs?: number;
    stallAfterMs?: number;
    maxLogBytes?: number;
    now?: number;
}
export interface BackgroundSupervisorOptions {
    /** State root that also holds the team's durable/other plugin state. */
    stateRoot: string;
    /** Override the SQLite store file (default <stateRoot>/background/supervisor.sqlite). */
    storeFile?: string;
    /** Bound for SQLite busy waits. Default 10000. */
    busyTimeoutMs?: number;
}
export interface StartBackgroundWorkerOptions {
    workerId?: string;
    /** How long the spawned worker waits to acquire the run's OS lock. Default 1000 ms. */
    lockWaitMs?: number;
    /** Extra environment for the detached process only; never persisted in the durable store. */
    env?: Record<string, string>;
    now?: number;
}
export interface StartedBackgroundWorker {
    runId: string;
    workerId: string;
    pid: number;
    detached: true;
    entry: string;
    spawnedAt: number;
}
export interface StartBackgroundRunResult {
    run: BackgroundRun;
    worker: StartedBackgroundWorker;
}
export interface PauseBackgroundRunOptions {
    by?: string;
    reason?: string;
    now?: number;
}
export interface ResumeBackgroundRunOptions {
    by?: string;
    now?: number;
    launch?: boolean;
    worker?: StartBackgroundWorkerOptions;
}
export interface CancelBackgroundRunOptions {
    by?: string;
    reason?: string;
    now?: number;
}
export interface StopBackgroundRunOptions {
    by?: string;
    reason?: string;
    now?: number;
    graceMs?: number;
}
export interface StopBackgroundRunResult {
    run: BackgroundRun;
    forced: boolean;
    workerPid?: number;
    workerTerminated?: boolean;
    waitedMs: number;
}
export interface ResolveUnknownStepOptions {
    action: 'mark_completed' | 'retry';
    resolvedBy: string;
    note?: string;
    /** Recorded result when action is mark_completed. */
    result?: BackgroundJsonValue;
    now?: number;
}
export interface ResolveUnknownStepResult {
    run: BackgroundRun;
    step: BackgroundStep;
}
export interface TickWatchdogOptions {
    now?: number;
    /** Override each run's stallAfterMs for this observation. */
    stallAfterMs?: number;
    digestIntervalMs?: number;
    forceDigest?: boolean;
    /** Spawn replacement workers for running runs whose lease has expired. */
    autoRecover?: boolean;
}
export interface BackgroundRecoveryReport {
    now: number;
    launchRequested: boolean;
    launched: StartedBackgroundWorker[];
    finalizedCancelled: string[];
    skipped: Array<{
        runId: string;
        reason: string;
    }>;
}
export interface WatchdogTickResult {
    at: number;
    staleRunIds: string[];
    alertsCreated: number;
    alertsUpdated: number;
    digest?: BackgroundDigest;
    recovered?: BackgroundRecoveryReport;
}
export interface BackgroundWatchdogOptions {
    intervalMs?: number;
    digestIntervalMs?: number;
    stallAfterMs?: number;
    autoRecover?: boolean;
    maxTicks?: number;
    onTick?: (tick: WatchdogTickResult) => void;
    onError?: (error: unknown) => void;
}
export interface BackgroundWatchdogHandle {
    stop(): void;
}
export interface StartDetachedWatchdogOptions extends BackgroundWatchdogOptions {
    env?: Record<string, string>;
    /** Use an explicit durable store file instead of the default under stateRoot. */
    storeFile?: string;
}
export interface StartedBackgroundWatchdog {
    pid: number;
    detached: true;
    entry: string;
    spawnedAt: number;
}
export interface ListEventsOptions {
    afterSeq?: number;
    runId?: string;
    types?: BackgroundEventType[];
    limit?: number;
}
export interface ListAlertsOptions {
    runId?: string;
    status?: BackgroundAlertStatus;
    limit?: number;
}
export interface ListDigestsOptions {
    limit?: number;
}
export interface AppendBackgroundLogInput {
    level?: BackgroundLogLevel;
    message: string;
    data?: BackgroundJsonValue;
    maxBytes?: number;
}
export interface AppendBackgroundLogResult {
    path: string;
    bytes: number;
    lineBytes: number;
    rotated: boolean;
    truncated: boolean;
}
export interface ReadBackgroundLogResult {
    content: string;
    bytes: number;
    truncated: boolean;
    path: string;
}
export interface BackgroundSupervisorSnapshot {
    format: typeof BACKGROUND_SUPERVISOR_FORMAT;
    version: typeof BACKGROUND_SUPERVISOR_VERSION;
    generatedAt: number;
    stateRoot: string;
    storeFile: string;
    runs: BackgroundRun[];
    alerts: BackgroundAlert[];
    digests: BackgroundDigest[];
    events: BackgroundEvent[];
    limitations: readonly string[];
}
export declare function backgroundStateDir(stateRoot: string): string;
export declare function backgroundStorePath(stateRoot: string): string;
export declare function backgroundLocksDir(stateRoot: string): string;
export declare function backgroundLogsDir(stateRoot: string): string;
export declare function backgroundLogPath(stateRoot: string, runId: string): string;
/** Append one JSON line to the bounded per-run log. Exceeding maxBytes rotates the current file to .1 (replacing an older predecessor), so at most two files of maxBytes remain. */
export declare function appendBackgroundLog(stateRoot: string, runId: string, input: AppendBackgroundLogInput): AppendBackgroundLogResult;
/** Read at most maxBytes from the tail of the current run log. */
export declare function readBackgroundLog(stateRoot: string, runId: string, options?: {
    maxBytes?: number;
}): ReadBackgroundLogResult;
export interface ResumeBackgroundRunResult {
    run: BackgroundRun;
    worker?: StartedBackgroundWorker;
}
export declare class BackgroundSupervisor {
    readonly stateRoot: string;
    readonly storeFile: string;
    readonly entry: string;
    private readonly store;
    private closed;
    constructor(options: BackgroundSupervisorOptions);
    private assertOpen;
    /** Closes only this control-plane handle. Detached workers keep running. */
    close(): void;
    createRun(input: CreateBackgroundRunInput): BackgroundRun;
    startWorker(runId: string, options?: StartBackgroundWorkerOptions): StartedBackgroundWorker;
    startRun(input: CreateBackgroundRunInput): StartBackgroundRunResult;
    getRun(runId: string): BackgroundRun;
    listRuns(options?: {
        teamId?: string;
        status?: BackgroundRunStatus;
        limit?: number;
    }): BackgroundRun[];
    listSteps(runId: string): BackgroundStep[];
    listEvents(options?: ListEventsOptions): BackgroundEvent[];
    listAlerts(options?: ListAlertsOptions): BackgroundAlert[];
    ackAlert(alertId: string, options?: {
        by?: string;
        now?: number;
    }): BackgroundAlert;
    listDigests(options?: ListDigestsOptions): BackgroundDigest[];
    snapshot(now?: number): BackgroundSupervisorSnapshot;
    waitForRun(runId: string, options?: {
        status?: BackgroundRunStatus | BackgroundRunStatus[];
        predicate?: (run: BackgroundRun) => boolean;
        timeoutMs?: number;
        pollMs?: number;
    }): Promise<BackgroundRun>;
    pauseRun(runId: string, options?: PauseBackgroundRunOptions): BackgroundRun;
    /** Clears pause/stop requests. A paused/stopped run becomes queued and (unless launch:false) receives one detached worker. A running run with a live lease only has its requests cleared. */
    resumeRun(runId: string, options?: ResumeBackgroundRunOptions): ResumeBackgroundRunResult;
    cancelRun(runId: string, options?: CancelBackgroundRunOptions): BackgroundRun;
    /** Graceful stop waits up to graceMs for the worker to finish its current step and finalize. After that the lease is revoked and the worker pid is killed. A forced stop can leave the running step unresolved; resuming performs the unknown-effect check. */
    stopRun(runId: string, options?: StopBackgroundRunOptions): Promise<StopBackgroundRunResult>;
    /** Operator reconciliation for a step whose effect outcome is unknown after a forced stop/crash. mark_completed records the effect as done without re-executing; retry authorizes one fresh attempt. The run is left paused for an explicit resume. */
    resolveUnknownStep(runId: string, stepId: string, options: ResolveUnknownStepOptions): ResolveUnknownStepResult;
    /** Record one watchdog observation, optionally recovering expired runs with fresh detached workers. */
    tickWatchdog(options?: TickWatchdogOptions): WatchdogTickResult;
    /** Restart-safe reconciliation: finalize abandoned cancellations and relaunch workers for expired running leases. Unknown effects still block and are never retried implicitly. */
    recoverRuns(options?: {
        now?: number;
        launch?: boolean;
        worker?: StartBackgroundWorkerOptions;
    }): BackgroundRecoveryReport;
}
export interface BackgroundWorkerOptions {
    stateRoot: string;
    runId: string;
    workerId?: string;
    /** Bound for waiting on the per-run kernel OS lock. Default 250 ms (the host launcher passes 1000 ms). */
    lockWaitMs?: number;
    /** Explicit durable store file. Defaults to <stateRoot>/background/supervisor.sqlite. */
    storeFile?: string;
}
/**
 * Executes one approved background run in this process. Exported for the CLI and for tests; normal hosts spawn it with BackgroundSupervisor.startWorker/startRun. Returns a BACKGROUND_EXIT code. The kernel OS lock is acquired before the durable lease and released when this process exits or returns. */
export declare function runBackgroundWorker(options: BackgroundWorkerOptions): Promise<number>;
/** One durable observation pass. Roots are not spawned here; BackgroundSupervisor.tickWatchdog adds recovery when requested. */
export declare function observeBackgroundRuns(store: DurableStateStore, options?: TickWatchdogOptions): WatchdogTickResult;
export declare function startWatchdog(supervisor: BackgroundSupervisor, options?: BackgroundWatchdogOptions): BackgroundWatchdogHandle;
/** Spawn a separate detached watchdog process. Its stdout is ignored; use tickWatchdog/store events for observations. */
export declare function startWatchdogDetached(stateRoot: string, options?: StartDetachedWatchdogOptions): StartedBackgroundWatchdog;
/** Supported external CLI path for a worker or a standalone watchdog. Workers survive the host process tree ending only when the OS does not kill the detached process; see docs/background-supervisor-contract.md. */
export declare function runBackgroundCli(argv: string[]): Promise<number>;
