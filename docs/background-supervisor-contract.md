# Background supervisor contract (v0.5.0)

Status: implemented and verified on Windows in task t7. Module: [src/background-supervisor.ts](../src/background-supervisor.ts), compiled to `lib/background-supervisor.js` with declarations `lib/types/background-supervisor.d.ts`. This is a new standalone module: package-root exports, tools, HTTP routes, and the desktop renderer are intentionally not changed here. A backend can import `BackgroundSupervisor` and its helpers from the compiled module path. Design and evidence boundaries are recorded in [the verification notes](background-supervisor-v05-verification/README.md).

## 1. What the module guarantees

- A run is an approved, ordered plan of 1..500 strict-JSON steps. `BackgroundSupervisor.startRun/createRun + startWorker` launches a **real separate Node process** (`detached: true`, `stdio: 'ignore'`, `windowsHide: true`, `child.unref()`). Closing the supervisor or a renderer that owns it does not kill that worker.
- Durable state lives in the existing checksummed SQLite/WAL store from [the durable-state contract](durable-state-contract.md). The module chooses and publishes explicit run, step, event, alert and digest records. Restarting a host reopens the same store and reads them back.
- Every step completion is committed with its cursor advancement in one durable transaction. A worker that crashes after an effect but before that commit cannot be assumed to have completed the effect, and is not silently retried unless the plan author explicitly marked the step `retrySafe`.
- A kernel OS lock (the t6 `acquireOsLock`) serializes worker processes for one run; a durable lease with a monotonic fencing generation serializes logical ownership and blocks stale workers from committing. The watchdog observes durable leases, raises alerts and digests, and can launch one replacement per expired run; it never steals a live kernel lock.
- Pause, resume, graceful stop, forced stop, cancel and operator reconciliation are explicit. There is no hidden retry of a failed step and no automatic retry of an unknown-effect step.

**Detached is not immortal.** Normal parent/process exit leaves the detached worker running. A Windows `taskkill /T /F` on the host process tree also killed the detached worker in real-host evidence. Electron/OS shutdown, Job Objects, container teardown or service stop can do the same. When the host lifetime cannot guarantee detached child survival, run the documented external CLI worker under a service manager/scheduler. The module reports what is durable; it does not claim work continues after its process was killed.

## 2. Files and records

| Path below `<stateRoot>` | Purpose |
| --- | --- |
| `background/supervisor.sqlite` (or explicit `storeFile`) | Durable state. SQLite WAL + anchor witness are owned by `src/durable-state.ts`. |
| `background/locks/` | Per-run kernel OS lock databases and the standalone watchdog lock. Lock files are coordination, not authorization metadata. |
| `background/logs/<runId>.log` | Current bounded JSON-lines log (mode 0600 on open). |
| `background/logs/<runId>.log.1` | At most one rotated predecessor. Older history is discarded. |

Namespaces in the store are `background-runs`, `background-steps`, `background-events`, `background-alerts`, `background-digests`, and `background-meta`. Schemas are version 1 (`agent-teams-background-{run,step,event,alert,digest}`), format string `agent-teams-background-supervisor@1`. Records omit optional fields when absent rather than storing `undefined`.

`BackgroundRun` carries the approval attestation, trusted executor reference, plan totals/cursor, timing policy, control flags, `fenceGeneration`, optional last `lease`, worker-start counter, timestamps and optional block/failure/recovery metadata. A worker lease is `{leaseId, generation, workerId, pid, hostname, acquiredAt, heartbeatAt, expiresAt, active, releasedAt?, revokedAt?, releaseReason?}`. `BackgroundStep` carries its index/id/title, strict-JSON payload, `retrySafe`, status, attempts, optional result/error/unknown/resolution fields. Events have a monotonic `seq` allocated in the same transaction as the change they describe. Alerts have a deterministic id/fingerprint and occurrence counters. Digests are durable periodic summaries. The generated `.d.ts` is the exact type reference.

Run statuses: `queued -> running -> completed | failed | paused | stopped | cancelling -> cancelled | blocked`. `paused`/`stopped` return through `queued` on resume. `completed`, `failed`, `cancelled` are terminal. Step statuses: `pending`, `running`, `completed`, `failed`, `unknown`, `cancelled`. `blocked` and paused/stopped are not terminal.

## 3. Host API

```ts
import { BackgroundSupervisor } from './lib/background-supervisor.js'
const supervisor = new BackgroundSupervisor({ stateRoot, storeFile?, busyTimeoutMs? })
```

Default `busyTimeoutMs` is 10000. `close()` closes only this handle and does not signal workers; using a closed handle throws `BACKGROUND_SUPERVISOR_CLOSED`.

### 3.1 Creation and launch

`createRun(input)` is synchronous and returns the queued `BackgroundRun`. `startWorker(runId, options?)` spawns one detached worker. `startRun(input)` is create then start and returns `{run, worker}`. `StartedBackgroundWorker` is `{runId, workerId, pid, detached: true, entry, spawnedAt}`.

`CreateBackgroundRunInput`:
- `runId?` (`^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`; generated when omitted), `teamId` (same id shape), `title?` (text up to 200 chars).
- `approval: {approvalId, approvedBy, scope, approvedAt, expiresAt?}`: all identifiers/scope non-empty text without control characters. `approvedAt` is an epoch-ms integer. This is **host attestation**, not proof that a human actually clicked an approval. The backend must supply approval metadata it really obtained. Missing -> `BACKGROUND_APPROVAL_REQUIRED`; already expired -> `BACKGROUND_APPROVAL_EXPIRED`. Expiry is checked again before launch/resume and by the worker before every step.
- `executor: '/absolute/path/adapter.mjs'` or `{modulePath, exportName?}`. `modulePath` must be an absolute existing file and `exportName` defaults to `createBackgroundExecutor` (`^[A-Za-z_$][A-Za-z0-9_$]{0,79}$`). It names a trusted ESM adapter module loaded only inside the worker. Relative or missing modules fail with `BACKGROUND_EXECUTOR_INVALID`.
- `steps: [{stepId, title?, payload?, retrySafe?}]`, 1..500 entries. `stepId` matches `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$` and is unique. `payload` defaults to `null` and must be strict JSON (no `undefined`, functions, cycles, `NaN`, class instances). `retrySafe` defaults to `false`.
- Timings in milliseconds: `leaseMs` default 15000, integer 20..3600000. `heartbeatMs` default `min(2000, max(10, floor(leaseMs/3)))`, integer 10..600000. `stallAfterMs` default `max(2*heartbeatMs, min(8000, floor(leaseMs*0.8)))`, integer 10..3600000. Constraints: `leaseMs >= 2*heartbeatMs` and `2*heartbeatMs <= stallAfterMs <= leaseMs`.
- `maxLogBytes` default 262144 (256 KiB), integer 256..16777216.
- `now?` optional epoch-ms override for tests/deterministic hosts; ordinary callers omit it.

Validation is strict: unknown/extra fields, wrong types, non-finite values and duplicate ids are rejected as `BACKGROUND_INVALID_ARGUMENT` (or the specific code above). `startWorker(runId,{workerId?,lockWaitMs?,env?,now?})` accepts only queued/running non-expired runs, refuses a still-live durable lease with `BACKGROUND_LEASE_HELD`, and refuses terminal/blocked/etc with `BACKGROUND_RUN_TERMINAL`/`BACKGROUND_RUN_NOT_STARTABLE`. `lockWaitMs` defaults 1000 in the launcher. `env` is extra environment for that child only and is never persisted. Each accepted launch increments `workerStarts` and emits `worker_spawned`; it is a request to run, not proof that the worker acquired a lease. Observe `lease_acquired`/status.

### 3.2 Reads and waiting

`getRun(runId)` (`BACKGROUND_RUN_NOT_FOUND`), `listRuns({teamId?,status?,limit?})`, `listSteps(runId)`, `listEvents({afterSeq?,runId?,types?,limit?})`, `listAlerts({runId?,status?,limit?})`, `listDigests({limit?})`, `snapshot(now?)`. Reads return durable records; mutating methods return updated copies. `snapshot` returns `{format,version,generatedAt,stateRoot,storeFile,runs,alerts,digests,events,limitations}` for backend presentation. `digest_created` is a global event with `runId:'*'` and `teamId:'*'`; read it without a run filter or use `listDigests()`.

`waitForRun(runId,{status?,predicate?,timeoutMs=10000,pollMs=25})` resolves with the run when the status (single or array) or predicate matches, and rejects with `BACKGROUND_WORKER_ERROR` on timeout. It is an observation convenience, not a completion barrier for process exit. A terminal status is committed just before the worker unwinds `executor.dispose()`.

`ackAlert(alertId,{by?,now?})` marks an alert `acknowledged` idempotently and emits `alert_acknowledged`. An acknowledged alert is not reopened by later occurrences of the same fingerprint.

### 3.3 Controls and reconciliation

- `pauseRun(runId,{by?,reason?,now?})`: queued -> paused immediately. Running with a live lease records `pauseRequested` and `run_pause_requested`; the worker may finish the current step, commit its checkpoint, release the lease and become paused. Running with no live lease is paused immediately (revoking an active-but-expired lease if present, with `lease_revoked`). Paused is idempotent; terminal/cancelling rejected.
- `resumeRun(runId,{by?,now?,launch?=true,worker?}) -> {run, worker?}`: clears pause/stop flags. Paused/stopped -> queued with `run_resumed`, then launches one worker unless `launch:false`. Running with a live lease only clears pending requests and does not spawn a duplicate. Blocked -> `BACKGROUND_RUN_BLOCKED`. Terminal -> `BACKGROUND_RUN_TERMINAL`. Expired approval -> `BACKGROUND_APPROVAL_EXPIRED`.
- `cancelRun(runId,{by?,reason?,now?})`: queued/paused/stopped/blocked or a stale running lease cancels immediately; running steps are marked cancelled and one `step_cancelled` event is emitted per affected step. A running run with a live lease records `cancelRequested`, becomes `cancelling` and emits `run_cancel_requested`; the worker aborts its step's `AbortSignal` and finalizes cancellation. A cancelled run is terminal.
- `await stopRun(runId,{by?,reason?,now?,graceMs?=2000}) -> {run,forced,workerPid?,workerTerminated?,waitedMs}`: asks for graceful stop (in-flight step may finish and checkpoint). If not finalized within `graceMs`, atomically revokes the lease (`lease_revoked`), records stopped with `forced:true` (`run_stopped`), sends `SIGKILL` to the recorded worker pid and waits briefly to observe it gone. A forced stop does not roll back code in the worker and leaves an in-flight step `running`; the next worker startup recovery classifies it. Blocked rejects; already terminal/stopped returns existing stopped result semantics.
- `resolveUnknownStep(runId,stepId,{action,resolvedBy,note?,result?,now?}) -> {run,step}`: only for a blocked run's `unknown` step at the cursor. `action:'mark_completed'` records the operator's result without re-executing and advances cursor/completedSteps (`step_resolved_completed`); `action:'retry'` authorizes a fresh attempt (`step_reset_authorized`). Both clear the block and leave the run **paused**; call `resumeRun` explicitly. The operator identity is trusted host input. Resuming a retried unknown step can repeat its external effect.

Invalid control transitions throw `BackgroundError` with a specific `BACKGROUND_*` code; they do not tear the store.

## 4. Worker runtime and executor adapter

A worker is started by the supervisor as:
```
<node executable> <lib/background-supervisor.js> worker --state-root <root> --run-id <id> --worker-id <wid> --lock-wait-ms <ms> --store-file <db>
```
This is also the **supported external path**: a service manager or scheduler can launch the same compiled CLI independently of the desktop/host process. The worker generates a random id if `--worker-id` is omitted; options include `--state-root`, `--run-id`, optional `--worker-id`, `--lock-wait-ms` (default 250), `--store-file` (default under state root).

Startup sequence: acquire the per-run kernel OS lock within the wait budget (timeout emits `lease_rejected` and exits 2); claim a fresh durable lease in one transaction only when the run is startable and no live durable lease exists. An expired active lease may be taken over with a new generation and a `lease_expired_takeover` warning. Before each step it renews heartbeat while executing, checks approval expiry, fence ownership and control flags. Normal exits release the lease in the terminal/pause transaction and call `dispose()` once; a hard-killed worker cannot run `dispose()`.

The executor module must export `createBackgroundExecutor(context)` (or the configured named export), sync or async, returning `{execute(step, context), dispose?()}`. `context` at factory is `{run,stateRoot,storeFile,workerId,pid}`. `execute` receives `step = {runId,teamId,index,stepId,title?,payload,retrySafe,attempt}` (attempt is 1-based) and `context = {runId,teamId,stepId,stepIndex,attempt,leaseId,generation,signal,log(level,message,data?),heartbeat()}`. `ctx.heartbeat()` renews immediately and returns false if the fence is no longer owned. `ctx.log` writes the bounded log; a log failure never crashes a worker. `dispose` is optional, awaited if present and runs at most once per normally exiting worker. The adapter and payload are trusted application code selected by the host; this module does not sandbox the adapter.

`runBackgroundWorker({stateRoot,runId,workerId?,lockWaitMs?,storeFile?})` is exported for embedding/tests and returns the exit code. Exit codes (`BACKGROUND_EXIT`): 0 ok/completed, 1 run failed, 2 lease rejected (including OS lock timeout or BACKGROUND_LEASE_HELD), 3 internal/infrastructure error, 4 blocked on unknown effect, 5 fence lost, 64 invalid CLI/options. A worker never writes a completion after losing its fence.

### 4.1 Effect semantics

- Normal entry: a completed step's result, `completed` status, cursor, counters and `step_completed` event commit together. Next step is started in a later transaction.
- Handler throws/rejects: if the fence is still held, the step is `failed`, the run is `failed` (terminal), the lease is released with reason `step_failed`, a critical `step_failed` alert is raised, and `run_failed` is recorded. If cancel was requested the step/run are cancelled instead. Failure is not retried automatically.
- Worker dies/SIGKILL/crashes between steps: durable cursor already points at the next pending step; a replacement continues there without repeating committed effects.
- Worker dies during a step: the durable step remains `running`. Replacement startup sees it. If `retrySafe:false` (default): step -> `unknown`, run -> `blocked` with `blockedReason:'effect_outcome_unknown'`, critical alert raised, lease released and exit 4. No automatic execution. If `retrySafe:true`: step is reset to `pending` (`step_reset_retry_safe`, attempts retained) and the replacement may execute it again. `retrySafe` is an explicit statement that repeating the effect is safe; it does not make an unknown effect exactly-once.
- Approval expires during execution: at the next boundary the run fails with `BACKGROUND_APPROVAL_EXPIRED`, critical `approval_expired` alert/event, and lease released. Current step is allowed to finish its checkpoint; expiry is not preemption.
- Pause/graceful stop are cooperative at step boundaries: current execute may complete and checkpoint, then no further step starts. Cancel aborts `signal`; a handler that still resolves is recorded, then the run finalizes cancelled at the boundary. A handler that ignores abort and never returns is handled only by forced stop/kill.
- Completion/finalization always release the lease and emit `lease_released`; forced revocation emits `lease_revoked` instead.

## 5. Watchdog, alerts, digests and restart recovery

`supervisor.tickWatchdog({now?,stallAfterMs?,digestIntervalMs?,forceDigest?,autoRecover?}) -> {at,staleRunIds,alertsCreated,alertsUpdated,digest?,recovered?}` performs one durable observation. `observeBackgroundRuns(store,options)` is the store-level variant without recovery. The watchdog reads only durable state; it does not probe worker pids.

Alerts (deduplicated by run + kind + lease/fingerprint; open repeats increment `occurrences`/`lastSeenAt`, critical escalates severity): `worker_heartbeat_stale` when a live lease's heartbeat age exceeds run threshold (warning while unexpired, critical once expired); `worker_lease_expired` critical at/after expiry; `worker_missing` warning for a running run without an active lease; `lease_expired_takeover` warning on replacement takeover; `effect_outcome_unknown` critical when blocked; `step_failed` critical; `approval_expired` critical; `worker_internal_error` critical for infrastructure failure. Acknowledging suppresses reopening of that fingerprint, so operators must still inspect the run.

A digest is emitted when `forceDigest:true` or at least `digestIntervalMs` elapsed since the durable last digest (default interval 60000 ms). It summarizes window, runs by status, active workers, stale run ids, open alerts and new alert ids, with a human-readable `text`. `digest_created` is emitted durably. Digests and events are not pruned here.

`recoverRuns({now?,launch?=true,worker?}) -> {now,launchRequested,launched,finalizedCancelled,skipped}` is restart-safe reconciliation. It finalizes abandoned `cancelling` runs whose lease is gone (immediate cancellation, no spawn). For `running` runs whose durable lease is absent/expired and approval is valid it reserves recovery in the durable run (`recoveryPending:{requestedAt,notBefore}`) before spawning **one** replacement. Repeated ticks/recovery callers skip that reservation with reason `recovery_pending`, preventing a spawn stampede. The reservation clears when a worker claims the lease or when spawning fails; a replacement that cannot get the kernel OS lock exits lease-rejected and the run can be retried on a later tick. `workerStarts` counts spawn requests, including a spawn whose worker later exits without acquiring the lease. `autoRecover:true` on a tick invokes this after observation. It never resets an unknown step.

`startWatchdog(supervisor,{intervalMs?=1000,digestIntervalMs?,stallAfterMs?,autoRecover?,maxTicks?,onTick?,onError?}) -> {stop()}` is an in-process unref'd timer for a live backend; first tick occurs after the interval, callback errors are contained. The CLI test/ops path is:
```
node lib/background-supervisor.js watchdog --state-root <root> [--store-file <db>] [--interval-ms 1000] [--digest-interval-ms 60000] [--stall-after-ms n] [--max-ticks n] [--auto-recover] [--force-digest]
```
The standalone watchdog acquires the `watchdog` kernel OS lock under the state root (exit 2 if another standalone watchdog holds it), writes one JSON tick summary per line to stdout, stops on SIGINT/SIGTERM or `--max-ticks`, closes the store and releases its lock. `startWatchdogDetached(stateRoot,options)` spawns that CLI detached with stdio ignored; its observations must be read from durable records. A process-local `startWatchdog` dies with its host; use the CLI/detached watchdog independently when host lifetime is not guaranteed.

## 6. Bounded logs

`appendBackgroundLog(stateRoot,runId,{level?='info',message,data?,maxBytes?}) -> {path,bytes,lineBytes,rotated,truncated}` and `readBackgroundLog(stateRoot,runId,{maxBytes?}) -> {content,bytes,truncated,path}`. Messages are 1..8192 characters; levels are debug/info/warn/error; data if present must be JSON-serializable. Each JSON line is truncated to the per-call `maxBytes` (default 256 KiB, valid 256..16 MiB) before append; if the current file has content and would exceed the cap it is rotated to `.log.1`, replacing an older predecessor, then the new line is fsynced to a fresh current file. At most two files exist for a run. Truncation is raw UTF-8 bytes, so a cut line may end inside a multibyte character and is not guaranteed to remain valid JSON. Reading returns at most `maxBytes` from the tail and sets `truncated`. Logs are caller-supplied content and are **not secret-scrubbed** by this module; do not log secrets. Worker `ctx.log` uses the run's `maxLogBytes`.

## 7. Residual limits

The exported `BACKGROUND_LIMITATIONS` and `BACKGROUND_LOG_LIMITATIONS` are the in-code source of truth:
- Detached child survival depends on OS/job-object/tree-kill behavior; use the external CLI under a service manager when host shutdown may kill the tree.
- The module does not run agent-team model turns; the trusted adapter defines effects and the host owns truthful approval capture.
- Effects are at-most-once, not exactly-once; uncertain effects block unless explicitly marked `retrySafe` or reconciled by an operator.
- Cooperative adapters must honor AbortSignal; forced stop kills but cannot unwind external side effects already performed.
- OS locks and leases coordinate cooperating workers on one local host/filesystem only, not NFS/SMB, shared containers or non-cooperating processes.
- Heartbeat age is wall-clock based; a blocked event loop, suspended process or clock jump can look like a stall. Alerts are notifications, not proof of death.
- Events, alerts and digests grow until external retention prunes them; only per-run log files are hard-bounded here.
- An idle-between-steps crash resumes at the pending cursor; a during-step non-retrySafe crash blocks for reconciliation and is never silently retried.

Additional evidence boundaries: real-host verification is Windows x64 only. POSIX/macOS detachment, systemd/launchd/scheduled-task operation under a service manager, Electron/DSH Desktop actual shutdown behavior, NFS/SMB/container sharing, power loss, and untrusted/malicious adapters are not tested. The Windows tree-kill scenario proves the limit rather than hiding it. SQLite integrity/crash guarantees are those documented by the durable-state contract; this module atomically couples its own records through that store and does not add a distributed consensus protocol.
