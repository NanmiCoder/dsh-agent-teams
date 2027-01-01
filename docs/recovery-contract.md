# AgentTeams v0.3.0 — durable recovery checkpoints and explicit resume contract

This document is the backend contract for operators, reviewers and frontend authors. It covers the on-disk recovery projection, the existing explicit-resume route, task fencing in the model-facing write tools, and the limits of the guarantees. It does not introduce a second source of truth for teams.

## Authority and files

- **Authoritative state is still `<stateRoot>/<teamId>/team.json`**, written atomically by the existing state layer. Checkpoints never drive authorization, dispatch, completion, or UI snapshot responses.
- **Derived sidecar:** `<stateRoot>/<teamId>/recovery-checkpoint.json`. One deterministic compact canonical JSON envelope ending in a newline. `stateRoot` follows the existing team state directory configuration (typically `<workspace>/.agent-teams` or the configured state root).
- The file is a bounded **projection** of durable recovery metadata, not a copy of the team. Prompts, execution instructions, member output, findings, verdicts, evidence, changed paths, artifacts, credentials, runtime resume state, idempotency response bodies and fencing tokens are never put in it. Tests use marker strings for all of these and inspect the raw bytes.
- `team.json` remains readable without a sidecar. Existing teams without one are legacy input, not corrupt teams.

## Envelope and projection (version 1)

```ts
interface RecoveryCheckpointEnvelope {
  version: 1
  algorithm: 'sha256'
  checksum: string                 // sha256 over canonical checkpoint
  checkpoint: TeamRecoveryCheckpoint
}
interface TeamRecoveryCheckpoint {
  schema: 'agent-teams-recovery-checkpoint'
  version: 1
  teamId: string
  generation: number               // starts at 1, increments from a valid predecessor
  createdAt: number
  projectionDigest: string         // sha256 of the projection below
  frontier: {
    tasks: RecoveryTaskProjection[]
    readyTaskIds: string[]
    openAttemptTaskIds: string[]
    completedTaskIds: string[]
    cancelledTaskIds: string[]
  }
  members: RecoveryMemberProjection[]
  mailboxLedger: RecoveryMailboxEntry[]
  lastConsumedHostEventCursor: TeamHostEventCursor | null
}
```

`canonicalCheckpointJson` recursively sorts object keys and drops `undefined`; checksums are lowercase hex SHA-256 over UTF-8. `projectionDigest` is verifiable independently of the envelope checksum. Both are checked when reading.

### Task frontier

Each task projection contains only: `taskId`, `status`, `dependencies` (sorted), `attempt`, and optional `assignee`, `attemptId`, `handoffId`, `retryCount`, `retryAfter`, `reviewedTaskId`, `sourceTaskId`; `retrying` is `retryAfter !== undefined`, `reassigning` is the durable flag.

- `readyTaskIds`: pending, not reassigning, and **every** dependency is `completed`. This is a recovery hint; the scheduler still performs its quality/review gates.
- `openAttemptTaskIds`: claimed or in-progress tasks with an `attemptId`. These are exactly the tasks recovery consults before re-arming an attempt.
- `completedTaskIds` / `cancelledTaskIds`: terminal work that must never be re-opened by recovery.
- `attempt` and `attemptId` are audit/fence linkage, not a new task assignment. Pending, failed and other statuses retain their task metadata only through the fixed projection.
- Retry backoff is durable on the task (`retryAfter`, `retryCount`, `retrying`), so the scheduler uses the absolute due time after restart and never resets backoff or replays an older timer. Timers remain unrefed and process-local; a recovered past-due task is simply eligible for a normal kick. This work adds no second timer registry and does not trigger kicks while reading/reconciling a checkpoint.

### Members and continuation handles

Members project as `{ name, status, sessionId, continuationHandle, hasRuntimeSetup, stopping }`. The session id is copied only as the handle (`id` itself); a nonempty id maps to `continuationHandle: 'session:<id>'`, and a staged/empty id maps to `null`. `hasRuntimeSetup` is a boolean. No runtime prompt, profile, model route, error body, or member id history is copied.

### Mailbox ledger

`readRecoveryMailboxLedger` scans `<stateRoot>/<teamId>/inbox/*.jsonl` and projects only valid message metadata. Message `content` is explicitly discarded and never included. Malformed lines are skipped; missing inbox is an empty ledger. Entries are sorted by `mailbox` then `messageId`.

Each entry: `messageId`, `mailbox`, `to`, `state` (`discarded | read | delivered | claimed | queued`, in that precedence), plus optional `taskId`, `attemptId`, `sourceTaskId`, `sourceAttemptId`, `sourceTaskStatus`. A `claimed` entry with a numeric `deliveryClaimedAt` also records `leaseUntil = deliveryClaimedAt + RECOVERY_MAILBOX_LEASE_MS (60000)`. This is a diagnostic projection, not a lease authority: the mailbox file remains authoritative for claiming/delivering/reading.

### Host event cursor

`lastConsumedHostEventCursor` is the last applied host `agent/status` edge: `{ type: 'agent/status', memberId, status, sequence, consumedAt }`. It is duplicated from durable team state and is `null` for legacy teams. `sequence` is the scheduler's monotonically increasing ingestion ordinal. The scheduler now writes state for an already-observed status edge as well, so the cursor advances on every consumed edge rather than only when `member.status` changes. Restart uses durable status/attempt records; it does not replay a cursor or claim exactly-once host event delivery.

## Write path, crash windows, reconciliation

1. `createTeamDir` writes `team.json`, then persists the checkpoint.
2. `writeTeam` atomically installs `team.json`. Only after a non-aborted commit does it attempt `persistRecoveryCheckpoint`. A canceled guarded write does not synthesize a checkpoint. Sidecar failure is swallowed: it must not make a committed team update look failed. A later successful write or explicit resume reconciles it.
3. `persistRecoveryCheckpoint` computes generation `previous.generation + 1` only for a valid predecessor; a corrupt/unsupported predecessor is quarantined and the fresh projection starts at generation 1. It builds the projection, then writes a unique `.tmp` file, fsyncs it, closes it and renames it over the sidecar. It only prunes its own `.tmp` on rename failure. Crash leftovers are ignored by readers (only the exact sidecar path is read).
4. `readTeam` remains strict validation of authoritative state and never creates a checkpoint.
5. `reconcileRecoveryCheckpoint(stateRoot, team)` validates and compares the sidecar's bound `teamId` and `projectionDigest` with a fresh projection of the supplied authoritative team plus current ledger. A valid matching sidecar is returned unchanged. Missing/legacy, damaged, old-version, mismatched or stale sidecars are quarantined/replaced as applicable from authoritative state. It writes only the sidecar.
6. **Crash after team.json rename, before sidecar rename:** team state is newer than the valid sidecar. Inspection is read-only and reports the old valid checkpoint; reconciliation reports `stale`, advances the generation and rebuilds from team state. A crash before team.json replacement leaves the prior authoritative team and matching or stale sidecar, both handled by the same rules. There is no attempt to roll team.json backward to a checkpoint.

### Inspection result

`readRecoveryCheckpoint(stateRoot, teamId)` and `reconcileRecoveryCheckpoint(stateRoot, team)` return `{ status, path, checkpoint?, quarantinePath?, reason? }` where status is `valid | missing | stale | quarantined`. Reconcile always returns a valid rebuilt/observed checkpoint on success. Inspection, despite its legacy comment saying “no quarantine”, uses the same validated file inspector: a corrupt or unsupported sidecar at the exact path is moved aside rather than returned as valid. It never edits `team.json`.

### Corrupt/unsupported quarantine

- Malformed JSON, invalid envelope/checksum/projection digest, wrong schema, unsupported envelope version or checksum algorithm are never trusted as recovery metadata.
- The exact damaged file is renamed to `<checkpoint>.json.<corrupt|unsupported|mismatch>-<timestamp>-<uuid>` beside it. Original bytes are retained for diagnosis. The team stays intact and readable.
- At most `RECOVERY_CHECKPOINTS_KEPT = 2` quarantine artifacts are retained (best-effort pruning of oldest names; never touches `team.json`, inbox, or `.tmp`). Quarantine failure is reported in `reason`, and a checkpoint rebuild is still attempted; it never deletes authoritative team state.
- A valid checksum on tampered metadata only succeeds if both envelope checksum and projection digest were recomputed. Checkpoints are integrity metadata, not an adversarial signature or access control; local filesystem write access already implies control of `team.json`.

## Explicit resume and fencing

Use the existing authenticated explicit-resume control route (see [agent-controls-contract.md](./agent-controls-contract.md) and the index route registrations). No automatic resume is introduced. Only an explicit resume reconciles the checkpoint and re-arms interrupted work.

Inside the existing resume lock, after reading an existing non-staged team and before any wake/kick/steer, `resumeTeamWorkOnce` calls `reconcileRecoveryCheckpoint`. Quarantine/stale outcomes are logged via the plugin logger; a sidecar write failure there is not allowed to manufacture work or mutate team.json. It then reads `effectiveRuntimeControl` and existing idempotency receipts.

- Completed and cancelled tasks/attempts are untouched (output, attemptId, audit fields retained). Pending tasks remain pending for the normal scheduler; recovery does not assign them.
- Raw `running`/`paused` state left by a dead runtime owner is handled by the existing `ownerRestarted` logic. Explicit resume sets the new owner/epoch and re-arms each eligible open member attempt once using its preserved attempt id and saved session handle. Dispatch is queued recovery delivery, not a cancellation of a resident member observed alive in this process.
- A durable `resuming` record owned by a dead process is treated as an interrupted resume. Its earlier `startedMemberNames` are not live and are not carried. Recovery re-arms each eligible open attempt once with a fresh epoch/revision state and fresh fencing capability; member task attempts are not incremented or restarted. Dispatch only for open attempts actually eligible/admitted.
- The resumed prompt includes the task id, preserved `attempt_id`, `fencing_token=<opaque>`, and warns that an earlier in-flight tool effect may already have been applied, so the member should inspect before repeating at a safe boundary.
- An identical resume request while already running, and a different new request while it is already running, return the existing terminal `already_running` result without extra dispatch, kick or captain steer. Interrupted `resuming` is the exception that must recover.

### Capability lifecycle

`TeamTaskFence = { attemptId, token }` is stored only in authoritative `TeamRuntimeResumeState.taskFencingTokens[taskId]` (inside `team.json.runtimeControl.resume`). Token is 24 random bytes base64url (32 chars), unguessable, never placed in checkpoints, events, logs or normal task output.

- On the first explicit recovery, each open member attempt not already carried by a live partial resume gets a token bound to its preserved `attemptId`. Tokens for carried started members on a legitimate partial retry are kept. A dead-process `resuming` recovery discards prior token bindings and issues fresh ones for the revived attempts.
- If a fence exists for the task's current `attemptId`, the member's `agent_teams_update_task` must present a nonblank matching `fencing_token`. Missing/forged tokens fail with `missing fencing_token...`; a superseded token fails with `stale fencing_token...`. Validation is under the team lock, before terminal-task supplemental evidence is appended.
- If a member's `agent_teams_send_message` has a source task whose current attempt has a fence, it must present the same token. A wrong/stale token is rejected before mailbox append. Duplicate detection still applies after fence validation.
- Captain writes, reads, agent-controls inspection, and members on ordinary (not revived) attempts remain compatible and do not require a token. The fence is scoped to the exact preserved attempt: once a task is retried with a new attempt id, an old fence no longer matches that new attempt and ordinary stale-attempt checks apply. Completing a revived task preserves the attempt handle and token binding for audit; later reports from that same attempt still need it.

### Duplicate reports

For `agent_teams_send_message`, identical repeated reports from the same member (same content, current owned task/attempt or explicit source task/attempt/status) are matched against existing current mail under the lock. A replay returns the original `message_id` with `delivered: 'duplicate'` and appends no second mailbox entry and sends no new steer. This dedupes the post-crash retry after fence validation; it is not a general exactly-once transport for arbitrarily different messages. `update_task` on a completed/cancelled task is still the existing append-only evidence path and never reopens or re-dispatches the task.

## Model-facing contract changes

No new tool names are required for recovery. Existing schemas gain optional `fencing_token: string` on `agent_teams_update_task` and `agent_teams_send_message`; the description says to copy it from the `[AgentTeams resumed]` prompt. Ordinary callers omit it. Real ToolRuntime integration covers missing/forged/stale rejection, correct update completion, correct report delivery, one appended mail for a repeated report, and second-recovery token rotation.

Internal checkpoint APIs are exported from `recovery-checkpoints.ts`: constants, projection types, `canonicalCheckpointJson`, `checkpointSha256`, `readRecoveryMailboxLedger`, `projectRecoveryTeam`, `checkpointPath`, `parseRecoveryEnvelope`, `readRecoveryCheckpoint`, `persistRecoveryCheckpoint`, `reconcileRecoveryCheckpoint`, `recoveryFileExists`. `atomicWriteText` is exported from state for reuse; no new HTTP checkpoint endpoint is added.

## Guarantees, limits and operational notes

- These are crash-safe integrity projections and at-least-once explicit recovery hooks, not distributed transactions or exactly-once tool effects. A tool side effect may have occurred before the crash; the prompt requires inspection at a safe boundary. The plugin cannot undo external effects and does not checkpoint arbitrary tool payloads.
- `team.json` replacement and sidecar rename are two separate atomic files. The bounded crash window is reconciled from authoritative team state on the next successful write or explicit resume; no team state is reconstructed from checkpoint contents.
- Sidecar persistence is best-effort after authoritative commit by design. A read-only/full disk sidecar failure does not block team operation; its absence/staleness is detected on resume. Quarantine retention is best-effort.
- Checkpoints cover team ledger metadata only. Host session transcript/continuation is referenced by session handle (`session:<memberId>`); durable host history, member runtime setup and actual tool-effect deduplication are outside this module's guarantees. `lastConsumedHostEventCursor` is diagnostic metadata, not a host-wide event log or exactly-once cursor.
- Mailbox ledger parsing is diagnostic metadata over append-only JSONL; malformed lines are ignored, it does not rewrite/correct inbox files, and it does not release or re-claim leases. The authoritative mailbox delivery flags/leases still decide delivery.
- The owner identity is process-local constant detection plus durable ownership/epoch; this is not multi-process leader election. Existing state locks serialize writers in a process; explicit resume's existing control lock remains the coordination boundary. Tokens protect member write-back against superseded revived turns, not OS-level malicious access to `team.json` (tokens themselves live there).
- Quarantine is triggered by read/reconcile on an invalid sidecar. A valid older sidecar is not called corrupt: inspection still reports it valid and reconciliation labels mismatch as `stale`.
- No client UI changes are made here; frontend can keep using the existing resume control and status fields. It should not expose or display fencing tokens, and no raw sidecar content needs to be sent to the browser.

## Verification

- `scripts/recovery-checkpoints.test.mjs`: metadata-only redaction, deterministic generation/mailbox ledger/cursor, tamper and unsupported schema quarantine with byte retention/bounded retention, crash between primary/sidecar reconciliation, legacy migration, cold resume once-only/fences/rotation/replay.
- `scripts/recovery-tools.test.mjs`: real Cordis ToolRuntime and plugin registration; actual `resumeTeam` bridge; fencing missing/forged/stale on `update_task` and `send_message`; preserved attempt count and handle; duplicate report produces one mailbox entry.
- TypeScript backend build and existing runtime-control, member-controls, agent-controls and broader backend regressions are reported with the change set. No claim is made about live GUI or OS crash/power-loss E2E.
