# AgentTeams v0.4.0 integration workflow, queue and cross-process lock contract

Status: backend contract for task t4. Source: `src/worktree-isolation.ts` (extended lock) and `src/integration-queue.ts` (new, built to `lib/integration-queue.js`). This is a local, cooperating-process workflow. It is not an OS sandbox, a distributed lock service, a merge-conflict resolver, an autonomous approver or a remote pull-request client. The existing v0.3.0 worktree contract remains in [worktree-isolation-contract.md](worktree-isolation-contract.md).

## 1. Two integration paths, deliberately different

| Path | Target checkout | How the target changes |
| --- | --- | --- |
| Existing `GitWorktreeEngine.prepareIntegration` / `integrate` (v0.3) | A dedicated branch that is **not checked out** anywhere; the primary checkout is refused | Compare-and-swap ref update to a fast-forward or clean merge commit |
| New `IntegrationQueue` (v0.4) | The existing local branch currently checked out as the primary working tree (default `main`) | Fast-forward the reviewed, rebased candidate through the clean primary checkout; rollback on detected failure |

`IntegrationQueue` does not weaken the engine's checked-out refusal. It composes the engine's owned worktrees with a separate approval-gated path for landing on the primary branch. It never pushes, creates a remote PR, tags, publishes, deploys or commits on the agent's behalf. A member must checkpoint or otherwise produce clean committed work in its owned worktree first.

## 2. Cross-process repository lock

`acquireRepositoryLock(lockFile, options?)` is exported from `src/worktree-isolation.ts`. A `GitWorktreeEngine` serializes its own mutations (provision, status, checkpoint, prepare/integrate, cleanup, recovery) through `<stateDir>/repository.lock`, and exposes `withRepositoryLock(purpose, operation)` for a short critical section. Queue locks are separate: `<stateDir>/integration-queue/queue.lock`. Lock order is always queue lock, then repository lock; callers must not call a re-entrant engine mutation from inside `withRepositoryLock`.

| Option | Default | Bounds / meaning |
| --- | --- | --- |
| `acquireTimeoutMs` | `15000` | Integer 0..300000; time to wait before `REPOSITORY_LOCK_TIMEOUT` |
| `staleAfterMs` | `30000` | Integer 100..3600000; age without a heartbeat before another process may reclaim |
| `heartbeatMs` | `min(5000, max(10, floor(staleAfterMs / 3)))` | Integer 10..`staleAfterMs`; owner refreshes mtime while holding |
| `pollMinMs` / `pollMaxMs` | `15` / `max(pollMinMs, 200)` | Backoff bounds for contenders; `pollMinMs` 1..1000, `pollMaxMs` >= min and <=2000 |
| `owner` | absent | `{ purpose?, memberId?, taskId? }` diagnostic attribution; no authorization meaning |

The lock file is created atomically with exclusive-create (`open(..., 'wx')`), then a JSON owner record is written and flushed. It contains a random token, pid, hostname, creation time and optional attribution. The holder refreshes mtime only after checking its token. Release checks the token first and removes only its own file; a missing or changed token reports `REPOSITORY_LOCK_LOST` rather than deleting a successor's lock. Release is idempotent per handle. A handle exposes `lockFile`, `token`, `owner`, `acquiredAtMs`, `waitedMs` and `release()`.

Reclaim is conservative and uses an atomic rename to a unique `.stale-<pid>-<nonce>` tombstone. The contender checks whether the renamed owner nevertheless heartbeated; if so it restores the lock (hard link, with an exclusive-copy fallback) instead of stealing it. Otherwise it removes the tombstone and retries exclusive creation. Heartbeat timers are unref'd. This is lease-by-liveness for local processes; a paused/partitioned but alive process may lose its lease after `staleAfterMs`, and callers must treat `REPOSITORY_LOCK_LOST` as loss of exclusive authority.

**Guarantee boundary.** The lock is for cooperating AgentTeams processes sharing one local state directory. It is not a kernel-enforced mutex against arbitrary programs, not a distributed consensus protocol, and no guarantee is claimed for NFS/SMB or other network filesystems. Clock jumps and suspended processes can affect leases. A process that ignores lock loss or is frozen between an external side effect and metadata write is not magically rolled back. Queue metadata itself is written atomically via a temporary file and `replaceFileWithRetry` (the t16 transient-sharing retry policy) while the queue lock is held.

## 3. Queue construction and durable state

```ts
import { IntegrationQueue } from './lib/integration-queue.js'

const queue = new IntegrationQueue({
  repositoryRoot: 'E:/path/to/repo', // exact existing config from GitWorktreeEngineConfig
  stateDir: 'E:/path/to/stable-agent-teams-state',
  worktreesRoot: 'E:/path/to/stable-worktree-pool',
  targetBranch: 'main',
  checks: [{ name: 'unit', command: process.execPath, args: ['--test', 'test/unit.test.mjs'], timeoutMs: 60000 }],
  maxCheckOutputChars: 4000,
})
await queue.initialize()
```

`IntegrationQueueOptions` extends `GitWorktreeEngineConfig`. `targetBranch` must be a simple local branch name (default `main`); arbitrary revisions/refspecs/remote-looking names are rejected. `checks` is trusted configuration, not agent-supplied data: names/commands are bounded strings, arguments are a bounded string array, optional timeout is finite positive and capped at one hour. Each check runs as `execFile(command, args)` with `shell: false`, `cwd` set to the temporary proof worktree, a timeout and bounded output buffer. Ambient `GIT_DIR`/`GIT_WORK_TREE`/configuration overrides are stripped for checks. Checks are project commands and can use the network or write files unless the host/platform isolates them; AgentTeams does not claim a check sandbox. `maxCheckOutputChars` is an integer 64..100000, default 4000. `queueLock` accepts the lock options above. `faultHooks.beforePrimaryUpdate` / `afterPrimaryUpdate` are trusted lifecycle seams for tests/embedders, never an approval.

State lives under `<stateDir>/integration-queue/queue.json` (`version: 1`, `nextSequence`, ordered items). Each item records `id` (`iq-NNNN-<8 hex>`), FIFO `sequence`, logical `agentId` (from worktree `memberId`), `worktreeId`, `worktreeBranch`, optional `taskId`, single-line `title`, captured `baseCommit` and reviewed `headCommit`, `revision` starting at 1, SHA-256 `diffDigest`, `changedFiles` from `git diff --name-status --no-renames`, status and timestamps. A malformed/tampered queue is rejected with `CORRUPT_QUEUE_STATE`; operations are read under the queue lock and returned as copies. Public read methods are `getItem`, `listItems`, `getAgentDiff` and `buildPrDraft`.

| Item status | Meaning |
| --- | --- |
| `queued` | Submitted clean committed range; no current proof |
| `proof_ready` | Rebase and configured checks are clean; awaiting explicit approval |
| `conflicted` | Proof rebase conflicted; conflicted paths recorded, no approval possible |
| `checks_failed` | At least one configured proof check failed or could not start |
| `nothing_to_integrate` | No commits ahead of the current target |
| `approved` | Explicit approval exists and binds one proof/candidate |
| `stale` | Source, target, proof or approval binding changed; refresh and re-review required |
| `integration_failed` | Primary update or verification failed and was rolled back (or rollback itself failed); approval invalidated |
| `integrated` | Primary was fast-forwarded and verified; final |
| `withdrawn` | Caller withdrew the item; final |

## 4. Submission, revisions and diff integrity

`enqueue({ worktreeId, title, taskId? })` requires an engine-owned `ready` worktree that is clean (no staged/unstaged changes or untracked files) and has at least one committed change ahead of its captured base. It reserves the FIFO sequence and id under the lock. A second active item (anything other than `integrated`/`withdrawn`) for the same worktree is rejected `ITEM_ALREADY_EXISTS`. Integrated/withdrawn items are immutable (`ITEM_FINAL`); a new submission for that worktree after integration creates a fresh item.

`getAgentDiff(itemId)` regenerates the diff from exactly recorded `baseCommit..headCommit` using `git diff --no-ext-diff --no-textconv --no-color` and checks SHA-256 against `diffDigest`, reporting `DIFF_DIGEST_MISMATCH` on inconsistency. The digest binds the reviewed content, not a mutable agent worktree. `refresh(itemId)` re-reads a ready, clean, non-empty worktree, captures its current base/head/diff/change list, increments `revision`, removes proof/approval/integration/error evidence and returns to `queued`. Any new commit, checkpoint base change or refreshed revision therefore requires fresh proof and a fresh explicit approval. `withdraw(itemId)` marks a non-final item `withdrawn`, drops its approval and leaves primary untouched.

## 5. Proof on a temporary branch/worktree

`prepareProof(itemId)` never updates primary or the target ref and never approves. It obtains the queue lock then the repository lock, verifies the worktree is ready, its branch tip and checked-out HEAD still equal the recorded head, its captured base still matches, it is clean and the diff digest still matches. Source movement marks the item `stale`; a dirty source refuses without discarding its work. It resolves the current target commit and refuses to proceed if there is nothing ahead of it.

The proof runs on a real throwaway branch and a worktree under `<queueDir>/proofs/proof-<nonce>`. The recorded head is rebased onto the target commit with autostash disabled and author/committer identity controlled by the engine. No user/agent hook is intentionally invoked; like all Git operations here, this assumes a trusted Git executable and repository semantics. Outcomes:

- **Conflict:** conflicted paths are collected, the temporary rebase is aborted and proof status becomes `conflict`; item status `conflicted`. No partial proof is approvable.
- **Clean:** the proof records candidate commit/tree, first parent, target branch/commit, reviewed head/base/revision/diff digest, strategy `rebased` (or `up_to_date` when the original head already descends from target) and timing. A valid candidate is a single-parent linear history containing at least one commit and having the target as ancestor; it may contain several rebased agent commits, so its immediate parent need not equal target.
- **Checks:** configured checks run sequentially in the clean proof worktree. Each result records name, command/args, `passed` only for exit code 0, nullable exit code, duration, bounded tail (last `maxCheckOutputChars` characters) of combined stdout/stderr and `outputTruncated`. Nonzero exit, spawn failure or timeout makes the item `checks_failed`. No checks configured is reported as none run, not as a pass.
- **Cleanup:** proof worktree and branch are always removed in a `finally` path with `worktree remove --force`, prune and branch deletion, even on conflict/check failure. Cleanup failure is surfaced as `PROOF_CLEANUP_FAILED`; it is not silently ignored. The proof is only a temporary candidate, never an integration.

Errors include `PROOF_NOT_READY`, `PROOF_STALE`, `PROOF_INVALID`, `PROOF_FAILED`, `PROOF_WORKTREE_FAILED`, `PROOF_CLEANUP_FAILED`, `SOURCE_MOVED`, `WORKTREE_DIRTY`, `DIFF_DIGEST_MISMATCH`, `NOTHING_TO_INTEGRATE`, `REBASE_NOT_LINEAR` and bounded Git failures. `APPROVAL_PENDING` refuses replacing an already approved proof until the item is refreshed or withdrawn.

## 6. Explicit, bound approval

`approve(itemId, { approver, expectedRevision?, expectedHead?, expectedBase?, expectedTargetCommit?, ttlMs?, note? })` is the only way to create an approval. Nothing in proof prep, queue processing, commit content, task completion or check output automatically calls it. It requires current status `proof_ready` (or an already approved item re-approved from its clean proof) with a clean proof and candidate; `approver` is recorded attribution, not authenticated identity — the host/runtime/UI must ensure a human or authorized captain is the caller.

Optional expected bindings must equal the current revision, recorded head, captured base and proof target or `STALE_REVIEW_BINDING` is thrown. `ttlMs`, when given, is an integer 1000..86400000; `expiresAt = now + ttlMs`; an expired approval requires explicit re-approval. Optional `note` is bounded metadata. Under the repository lock the queue revalidates current target equals proof target (`TARGET_MOVED` invalidates to `stale`), source branch/HEAD/base still match (`SOURCE_MOVED` invalidates), and the candidate still exists with the same tree, linear first-parent history and target ancestry (`PROOF_INVALID` invalidates).

The returned `IntegrationApproval` (`apr-<24 hex>`) is also stored on the item and binds item id, approver, timestamps/expiry/note, `revision`, `baseCommit`, `headCommit`, `targetBranch`, `targetCommit`, `diffDigest`, `candidateCommit` and `candidateTree`. Any new commit, refresh, proof replacement or target movement makes the old token unusable. A mismatched token reports `APPROVAL_MISMATCH`; no approval reports `NOT_APPROVED`.

## 7. Fast-forward of the primary checkout and rollback

`integrate(itemId, { approvalId })` requires `approved` status and that exact current token. At entry it rejects expired approval (`APPROVAL_EXPIRED`, back to `proof_ready`), missing/invalid proof, or a mismatched stored binding (`STALE_APPROVAL`). It then holds queue and repository locks and revalidates everything against the real repository:

1. Worktree is still ready; recorded base and source branch tip and worktree HEAD equal approved base/head, else `STALE_APPROVAL_SOURCE` invalidates approval and item to `stale`. A dirty source refuses `WORKTREE_DIRTY` without mutating primary (keeps approval for a corrected clean state).
2. Primary must be checked out on exactly `targetBranch` (not detached or another branch), else `PRIMARY_NOT_ON_TARGET` and nothing changes. Primary HEAD must equal the approved target commit, else `STALE_APPROVAL_TARGET` invalidates to `stale`. Primary must have no staged, unstaged or untracked changes, else `PRIMARY_DIRTY`; approval is kept only in these no-mutation refusal cases.
3. Candidate commit/tree/history/ancestry and the immutable base-to-head diff digest are verified from Git objects again, else `STALE_APPROVAL_PROOF` invalidates to `stale`.
4. Optional trusted `beforePrimaryUpdate` seam runs; an exception becomes `INTEGRATION_FAILED`, with approval invalidated and no primary mutation.
5. `git merge --ff-only --no-edit <candidate>` fast-forwards primary. No-ff or a conflict is impossible by construction and is treated as failure. If HEAD moved on a failed merge it is restored with `git reset --hard <previousHead>` and verified. After a reported success, HEAD must equal candidate and `status` must be clean; `afterPrimaryUpdate` then runs. Any post-update verification/seam failure also attempts restoration.
6. Restored failure is `INTEGRATION_FAILED_ROLLED_BACK`; if restoration verification fails it is `INTEGRATION_ROLLBACK_FAILED` and the error includes `{ rolledBack: false }`. Approval is invalidated and item becomes `integration_failed`; a new reviewed attempt is required. Rollback covers tracked checkout state exercised by the fault tests; it is not a backup of arbitrary untracked files created concurrently by other programs, nor a guarantee if the process/host dies between merge and metadata persistence.

On success approval gets `consumedAt`, and the immutable integration record stores `approvalId`, time, target branch/ref, `previousTargetCommit`, `newTargetCommit` (= candidate), `reviewedHead`, `candidateTree` and strategy `fast_forward_rebased` or `fast_forward_up_to_date`. Item becomes `integrated`. The agent's original branch is not rewritten; it keeps its own commits while primary now has the reviewed rebased candidate.

Note that fast-forward deliberately checks out the candidate into primary and can invoke normal Git working-tree content conversion. This module targets an already clean, trusted repository; it is not a defense against a malicious Git installation or arbitrary repository filters/hooks, and does not add OS-level confinement. Existing engine v0.3 ref-only integration remains the path for non-checked-out targets.

## 8. FIFO queue processing without automatic approval

`processQueue()` scans active items by ascending sequence, excludes only `integrated` and `withdrawn`, and returns `{ status: 'complete', entries }` when none remain or `{ status: 'blocked', entries, pendingItemId, pendingStatus, reason }` at the first barrier. An entry has `{ itemId, action: 'proof' | 'integrate' | 'blocked', status, code? }`. The first active item drives the loop:

- `queued`: calls `prepareProof` automatically; `proof_ready` returns blocked with `reason: 'AWAITING_EXPLICIT_APPROVAL'`; conflict/check failure/nothing-to-integrate also returns blocked with its status. `NOTHING_TO_INTEGRATE` is a recorded item outcome reported blocked, not an approval.
- `approved`: calls `integrate` with its existing explicit approval token. If later items' approvals have become stale because this integration moved target, the next iteration reports blocked with the stale/expired code after recording the integrated entry. Other integration errors propagate as structured errors; the failed item never reports integrated.
- Any other status is a barrier (`proof_ready`, `conflicted`, `checks_failed`, `stale`, `integration_failed`, `nothing_to_integrate`) and stops the loop. Later items never jump ahead. A safety bound of 10,000 iterations prevents an unbounded loop (`QUEUE_PROCESSING_LIMIT`).

Because each successful integration advances the target, an already approved later item's target binding is stale by design. It must be refreshed/re-proven and explicitly re-approved. This is intentional fail-closed behavior, not auto-reapproval.

## 9. Local PR draft

`buildPrDraft(itemId)` returns a local `PullRequestDraft`: title `[AgentTeams] <title> (<agentId>)`, markdown body, `baseBranch` (target), `headBranch` (agent worktree branch), item/agent/revision/base/head/diff digest, task ids and `agent-teams://task/<encoded id>` links, changed files, `generatedAt`, test summary and `networkCreated: false`. Body sections are Summary, Tasks, Changes, Verification and Approval/integration. Test summary is `not_run` with no checks, `passed` only if all recorded checks passed, otherwise `failed`; it lists check name/status/exit code/duration only. Raw check stdout/stderr stays bounded in proof metadata and is deliberately omitted from the draft. The draft is always labeled local; no GitHub/API/network call or push exists in this module. Agent-provided titles/names are plain bounded single-line text and local links are URI-encoded; the draft is not an HTML renderer or a sanitizer for a remote service.

## 10. Failures, compatibility and verified evidence

`IntegrationQueueError` extends `Error` with `code`, optional `itemId`, bounded `details`, optional `cause`. `RepositoryLockError` extends the worktree error family. Callers should branch on codes/status values and returned integration records, not human message text or Git stdout. Metadata is written before returning; a crash after primary fast-forward but before metadata write is not automatically reconciled as `integrated` — inspect Git history explicitly. This module supplies no daemon/background worker, UI, host tool registration, permission prompt, secret handling or team-state persistence. t7/runtime or later wiring owns those and must keep approval explicit.

**Observed on this Windows host (2026-12-31, Node v24.24.0, Git 2.54.0.windows.1, workdir `E:/Projeccctt/dsh-agent-teams`):**

- `node --test scripts/worktree-isolation.test.mjs` after adding the repository lock to engine mutations: 34 tests, 34 pass, 0 fail, duration about 155 s, exit 0. These are real disposable Git repositories plus injected process faults.
- `node --test scripts/integration-queue.test.mjs`: 7 tests, 7 pass, 0 fail, duration about 51 s, exit 0 on the final source revision. No Git command or lock is mocked. Coverage: captured-base diff, real temporary-branch rebase, configured proof checks, explicit bound approval, primary fast-forward and local-only draft; TTL expiry leaves primary untouched; ordered FIFO with a proof barrier, target movement staling approval, dirty primary refusal, new agent commit staling source approval and revision increment after refresh; conflict detection leaves no approval and blocks a later approved item; injected pre/post-update and real Git wrapper failures roll back primary, invalidate approval, release locks and permit a fresh reviewed attempt; separate Node processes contend on the same lock file while the live holder heartbeats, a killed owner's stale lock is reclaimed, and engine mutation is excluded; option/config validation fails closed.
- `npx tsc -p tsconfig.json --noEmit`: exit 0 after the final source edits.
- Final combined regression command `npx tsc -p tsconfig.json --noEmit; node --test scripts/worktree-isolation.test.mjs scripts/integration-queue.test.mjs`: tests 41, pass 41, fail 0, skipped 0, duration 160839.4794 ms, exit 0.
- Scoped build (`tsc` on only the two t4 entry modules into a disposable `.t4-build`, then copying just their JS/declarations to `lib`/`lib/types`) produced importable artifacts. A temporary copy of the seven queue tests importing `lib/integration-queue.js` and `lib/worktree-isolation.js` (removed after the run) passed 7/7, exit 0, duration 50424.5664 ms. Artifact SHA-256: `lib/integration-queue.js` `3264BEB9A83812EE92162543610478FA92DB06E469F99E04173E34E103330563`; `lib/worktree-isolation.js` `2A94979ADB6C8B12EEF05967931F14DE1FAA2B2BAAFE45F68BD70DFC3892EA5E`; `lib/types/integration-queue.d.ts` `6183B1AAC1870C0792E69DDB592EBE5B16F07CCA59C78C15FD5546E59882AA4D`; `lib/types/worktree-isolation.d.ts` `A377CFB2440971C69EB78BDE40B1599E8A4299F384349C06B007B4F1C558AFE7`.
- The tests create and remove their own temporary repositories/processes; they do not push, tag, publish, install or alter the product repository's Git state. Fixtures set `core.autocrlf=false` on Windows so byte comparisons reflect knobs rather than local line-ending conversion.

**Limits.** Only this Windows machine and Git version were probed. Separate-process contention in the evidence is local Node processes on one filesystem, not a POSIX/network-filesystem/distributed test. Primary merge is a real `git merge --ff-only`; tests inject failures through trusted seams and a Git wrapper, and cannot prove behavior under power loss, antivirus interference, arbitrary concurrent non-cooperating Git writers or filesystem corruption. Rollback tests cover the demonstrated clean-checkout path. This is not an OS sandbox and the module has not yet been exercised through a real Desktop UI approval flow as part of t4.
