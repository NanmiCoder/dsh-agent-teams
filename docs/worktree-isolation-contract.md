# Git worktree isolation engine contract (AgentTeams v0.3.0)

Status: **pure module complete and tested against real Git repositories (tasks t6, t15 and t16)**. Task t15 hardened filter handling before checkout; task t16 hardened atomic replacement of durable records under concurrent Windows readers. Runtime and UI wiring are **not** included in this module. The follow-on runtime integration (t7) lives in separate runtime modules with its own contract and tests; this document describes engine guarantees and the interface those modules consume, not end-to-end UI or host behavior.

Source: `src/worktree-isolation.ts`. Executable contract: `scripts/worktree-isolation.test.mjs`. The tests create disposable repositories under the operating system temporary directory and remove them afterwards. Fixture Git commands commit only inside those disposable repositories; these tests never commit, push or otherwise change the project checkout.

## 1. What is guaranteed — and what is not

### Demonstrated on the probed host

- Each member provisioned by one engine receives a dedicated local branch and a dedicated Git worktree. Two members can edit and commit concurrently while the primary checkout has staged, unstaged and untracked user changes; those user changes and the primary index/HEAD are untouched by provisioning, inspection, checkpointing and cleanup.
- A base commit is captured as an object id and pinned. Later primary edits or commits do not silently move member checkouts.
- Before Git creates the worktree checkout, the engine reads the effective filter configuration and supplies child-only overrides that disable those drivers. It creates the worktree without checking out files, populates its checkout with a controlled reset under refreshed overrides, and verifies the resulting path, branch and starting commit before the record becomes ready.
- Member ids, task ids, display names and commit messages are metadata, never shell fragments or path/branch components. Git runs as an argument array with no shell. Hostile names remain confined to metadata and validated commit-message text.
- Changed files, clean/dirty status and unified diffs are inspected without modifying member content. Explicit checkpoints stage and commit owned work on the owned branch only.
- Integration is ref-only and guarded: fast-forward and clean merge into an explicit **non-checked-out** local target branch are applied by compare-and-swap. Conflicts, stale expectations, invalid targets and checked-out targets do not partially update user files or refs.
- Cleanup refuses dirty, unmerged, locked, moved, wrong-branch, unregistered or record-tampered artifacts. Explicit force waives only the dirty/unmerged authorization requirement, never the ownership checks.
- Interrupted provisioning and cleanup leave durable records that can be recovered. Recovery is idempotent where retry is safe and never auto-discards member work. Git command failures, a hung command and partially failed rollback are covered by fault-injected tests.
- Structured audit events are persisted as JSONL independently of an optional in-process observer. A throwing observer does not lose the durable event.

### Explicitly outside this module

- **No OS sandbox or security boundary.** A worktree is a separate working directory and branch, not process isolation. Member processes share the repository object database, refs, configuration and hooks namespace. A process can write absolute paths outside its cwd or run Git commands itself. Passing a worktree as a member cwd gives directory separation only. Tool sandboxing, approvals and audit enforcement belong to the host/runtime and must be verified separately.
- **No push, fetch, remote integration, PR, rebase, cherry-pick or release publishing.** Only local refs/objects and a generated branch are handled. The engine never resets, stashes or cleans the user's primary checkout.
- **No automatic conflict resolution.** A conflict is reported with paths; the member must resolve it in its own branch (with a checkpoint) and integration can be prepared again.
- **No auto-checkpoint during integration.** Integration requires a clean source worktree and refuses dirty work. Checkpoint explicitly first when that is intended.
- **No automatic cleanup at process exit or timeout.** Cleanup is an explicit operation or recovery of a previously persisted cleanup request.
- **No unverified-host claim.** Only Windows was exercised with Node v24.24.0 and Git 2.54.0.windows.1. POSIX path/case behavior, Git versions below the merge-tree requirement, exotic filesystems and non-ASCII path normalization were not probed. See section 9.

## 2. Entry points and configuration

```ts
import {
  GitWorktreeEngine,
  createGitWorktreeEngine,
  validateWorktreeConfig,
  worktreeMemberSlug,
  replaceFileWithRetry,
} from './worktree-isolation.js' // source import in tests is ./worktree-isolation.ts
```

`new GitWorktreeEngine(config)` and `createGitWorktreeEngine(config)` are equivalent. The public config is validated and frozen. Call `await engine.initialize()` before other operations; lifecycle methods also ensure initialization, which includes checking the canonical Git directories.

| Config field | Contract |
| --- | --- |
| `repositoryRoot` | Required absolute path to a directory inside a Git worktree. Canonicalized to the working tree top; the Git common directory is resolved with Git. |
| `stateDir` | Optional absolute path. Default `<gitCommonDir>/agent-teams`. Holds `records/<id>.json` and `audit.jsonl`. |
| `worktreesRoot` | Optional absolute path. Default `<stateDir>/worktrees`. Each checkout is directly below it using the generated id. |
| `branchPrefix` | Optional validated namespace, default `agent-teams`. Generated branches live below `refs/heads/<branchPrefix>/`. |
| `gitCommand`, `gitPrefixArgs` | Optional executable and bounded argument prefix (for example a trusted wrapper), default `git` and `[]`. The prefix is still invoked without a shell. Only pass trusted values. |
| `timeoutMs` | Optional per-command deadline, default `60000` ms, positive and finite. |
| `maxOutputBytes` | Optional output cap, default 32 MiB. |
| `author` | Optional `{ name, email }` for checkpoints and merge commits. Defaults: `AgentTeams` and `agent-teams@local`. Names are trimmed/length-bounded and reject angle brackets/control characters; emails are length-bounded and validated. |
| `recordReplace` | Optional retry policy for replacing a durable record after a transient Windows sharing/code error. `maxAttempts` includes the first rename: integer 1–32, default 24. `baseDelayMs` and `maxDelayMs`: finite 0–1000 ms; defaults 5 and `max(100, baseDelayMs)`, with max ≥ base. Optional `rename`, `sleep` and `random` are trusted in-process injection hooks for deterministic tests/diagnostics; each must be a function. See “Record replacement under concurrent readers” below for the delay formula and error semantics. |
| `onAudit` | Optional observer receiving each event as it is durably appended. It is not the audit store. |
| `now` | Optional clock function in milliseconds for deterministic callers; default system clock. |

The defaults deliberately put checkouts and records inside the Git common directory, not untracked directories in the primary checkout. `getPaths()` returns the canonical repository root, Git common directory, state directory, pool, records directory and audit file actually resolved by initialization.

Input validation fails with `WorktreeConfigError` (configuration field path) or `WorktreeInputError` (operation field path). Invalid configuration is rejected before starting Git where possible. State/pool containment is canonicalized: the pool may not equal or overlap the primary working tree, and the state directory may not be placed inside the primary working tree merely by supplying a path string. Locations within the Git common directory are allowed. Explicit external directories are supported for a repository subdirectory; tests cover this.

## 3. Identity, branches and durable metadata

`worktreeMemberSlug(memberId)` deterministically produces an ASCII lowercase path-safe slug from arbitrary member text. No raw member name is interpolated into a command. The generated worktree id has a time-sortable component plus random hex, and the branch is named under the configured prefix with the slug and random suffix. Display `name` is metadata only. Tests exercise separators, traversal text, shell metacharacters, control/Unicode edge cases and oversized names.

A record is one JSON document at `records/<id>.json`. Every update serializes a complete new document to a unique same-directory dot temp file (`.<id>.<pid>.<random>.tmp`, created exclusively with `wx`) and replaces the live path with one rename. The live record is never truncated, rewritten in place or removed before that rename. If the replacement fails, the engine best-effort unlinks only its own temp file and the target remains the last complete record. Retrying a rename for a transient sharing error is described next.

A record retains at least: worktree id, member/task metadata, generated branch/ref/path, captured base and last observed head, lifecycle state, checkpoints, successful integration records, optional cleanup authorization, failure text and rollback timestamp. Tombstones remain readable after removal. Public accessors return copies; callers do not mutate engine state by changing returned objects.

### Record replacement under concurrent readers

On Windows a concurrent reader can briefly hold the old record handle while the writer calls `fs.rename`; the rename may then fail with `EPERM` even though the temp file and target are valid. Task t16 replaces the single raw rename with `replaceFileWithRetry`, while keeping the same atomic same-directory temp-file design. There is no copy-over or truncate fallback and no in-memory lock. A reader can therefore observe the previous complete record or the next complete record, never a partially written one.

- **Retry scope.** Only a rename error with a string `code` of exactly `EPERM`, `EACCES`, `EBUSY` or `EEXIST` is retried. Missing files, malformed paths, invalid arguments, full disks and other I/O errors fail immediately. The transient-code list, default constants (`DEFAULT_RECORD_REPLACE_MAX_ATTEMPTS = 24`, `DEFAULT_RECORD_REPLACE_BASE_DELAY_MS = 5`, `DEFAULT_RECORD_REPLACE_MAX_DELAY_MS = 100`, `RECORD_REPLACE_TRANSIENT_CODES`) and `replaceFileWithRetry(source, destination, policy?)` are exported. The helper returns the number of rename attempts used (including the successful attempt); the engine calls it from `writeRecord` for every record update.
- **Bounded attempts and delay.** `maxAttempts` counts the first attempt, so it is not an extra retry count. After failed attempt `n < maxAttempts`, the delay cap is `min(maxDelayMs, baseDelayMs * 2 ** min(n - 1, 20))`; a zero cap sleeps zero. Otherwise the delay is `round(cap * (0.5 + 0.5 * random()))`, using `random()` that must return a finite number in `[0, 1]` (otherwise `WorktreeConfigError` path `recordReplace.random`). There is no sleep after the final failed attempt. With defaults, at most 23 delays are scheduled and their caps total 1955 ms at the maximum jitter. In general scheduled delay is bounded by `(maxAttempts - 1) * maxDelayMs` (at most 31,000 ms under the validation limits); this is a bound on requested timer delay, not a hard wall-clock deadline under a stalled event loop or injected hooks.
- **Failure is visible, not masked.** If attempts are exhausted, or an error is nontransient, the original error is rethrown (no fake success, wrapper or alternate code) after the engine best-effort removes its own temp. Direct operations such as `cleanup` surface that error. For cleanup, the pending authorization record is written before any Git removal, so failure to replace that record leaves artifacts and the prior complete record untouched. `recover` contains a record-refresh failure as a `needs_attention` issue for that entry, keeps the prior complete record readable, and permits a later recovery to refresh the observed head. Tests also inject arbitrary `EIO`, which must use one attempt and no delay.
- **What this does not guarantee.** It does not make multi-step Git operations transactional: a checkpoint commit or target-ref update can still have succeeded before a later record persistence error. Recovery refreshes an observed member branch tip into the record, but it does not reconstruct a missing integration record or undo an applied ref update; inspect the actual Git state and use the explicit recovery/handoff path. Retry does not make permanent ACL/read-only/handle leaks succeed; those surface after the attempt bound. It is not compare-and-swap between multiple engine writers: concurrent writers still resolve by atomic last-rename-wins and may overwrite each other's metadata. Serialize writers by engine ownership or the enclosing runtime. The injection hooks are trusted process code, not a sandbox or a remotely configurable interface.

Lifecycle states:

- `provisioning` — record exists before Git is asked to create artifacts; ready only after verification.
- `ready` — registered, owned checkout, normally usable by the member.
- `cleanup_pending` — cleanup was authorized and attempted; it may have removed nothing or only part of its artifacts. The stored `cleanupRequested.force` and time record that authorization.
- `failed` — provisioning or reconciliation failed. `rolledBackAt` distinguishes a complete rollback from retained artifacts. A failed worktree is not usable for checkpoints or integration.
- `removed` — tombstone after verified cleanup. It is excluded from `listWorktrees()` unless `includeRemoved: true`, and remains available through `getWorktree(id)`.

## 4. Public API and normal flow

All lifecycle methods are asynchronous. The engine is for one repository; uniqueness comes from generated ids/random branch suffixes, not from a global lock.

### Provisioning

`captureBaseCommit(revision = 'HEAD')` resolves a local revision to a commit id; `provisionWorktree({ memberId, taskId?, name?, base? })` creates the branch/checkout and returns its record. If `base` is a commit id returned by capture, that exact object is pinned; otherwise the supplied validated local revision is resolved. Member metadata is length-bounded and validated before any Git side effect.

Execution is ordered: write `provisioning` record and audit start → `git worktree add --no-checkout --no-track -b <branch> -- <owned path> <base>` → populate/check out that brand-new owned checkout with controlled reset → verify HEAD is the captured commit, top-level path and checked-out branch match the record → persist `ready` and audit. Worktree creation uses an argument terminator before paths; generated ids never begin with a dash.

If a Git command fails or exceeds the deadline it is killed and the failure is surfaced as `WorktreeProvisionError`. The engine rolls back only artifacts it can prove it owns and that have not advanced beyond base. `error.rolledBack` says whether cleanup completed. The failed record and audit persist either way. A timed-out command is not assumed to have done nothing: recovery checks real artifacts.

### Inspection

`listWorktrees({ includeRemoved? })` and `getWorktree(id)` read durable records. `getStatus(id)` requires a ready record and reads actual Git state. It returns:

- identity/topology: `worktreeId`, `memberId`, `branch`, `branchRef`, `path`, `repositoryRoot`, `state`, `baseCommit`, `headCommit`, `aheadOfBase`;
- `clean` and path arrays `staged`, `unstaged`, `untracked`, `conflicted`;
- `changedFiles` and structured `changes` (`WorktreeFileChange[]`).

`listChangedFiles(id)` is the concise file-list view. `getDiff(id, options?)` returns the unified diff as a plain string. Options include staged mode, base-relative mode, context lines and a path filter. Diffing uses no external diff/textconv helper and does not execute repo-configured filter drivers. Ignored files are not member changes; tests cover ignored files, staged/unstaged/untracked separation and conflict status. Removed/missing/non-ready records fail with a structured state error; a vanished checkout is not silently reported as clean.

### Checkpoint

`checkpoint(id, { message?, author? })` commits the ready worktree's non-ignored changes on its owned branch. It first refuses unresolved conflicts. It runs `git add -A -- .` in the member checkout, then a no-commit-style staged check, and if something is staged commits with `--no-verify --no-gpg-sign` and a validated message. Default author comes from config; an override must contain only valid name/email. Return value: `{ worktreeId, committed, commit, headCommit, message? }`. A clean tree is an idempotent no-op (`committed: false`, existing head, no new commit). Checkpoint updates the durable head/checkpoint list and audits. It is not allowed to commit on another branch: ownership is checked before staging or committing.

### Integration

See section 6. `prepareIntegration(id, { target })` analyses only. `integrate(id, { target, expectedTargetCommit?, message? })` is the guarded mutation.

### Cleanup and recovery

`cleanup(id, { force? })` and `recover()` are described in sections 7 and 8. `getAuditLog({ worktreeId?, action?, limit? })` returns persisted audit events in append order; `getAuditFailures()` exposes observer/durability warnings.

## 5. Git process hardening in this module

The module uses Node child-process execution with a fixed executable, argument arrays, `shell: false`, a deadline, an output cap and no inherited interactive prompt. Global safety arguments for its own Git calls disable hooks/filters/fsmonitor implications relevant to these operations, recursive submodule work, background gc/maintenance and automatic signing during controlled commits where applicable. It removes ambient `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and related configuration override variables from the child environment, forces `GIT_TERMINAL_PROMPT=0` and disables lazy fetch.

**Repository-configured content filters.** Untrusted repository configuration must not start filter programs during engine work. The engine enumerates effective drivers with `git config --includes --null --name-only --get-regexp '^filter\.'`, matches the section and attribute case-insensitively while preserving the driver subsection, and passes child-only `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` overrides. These blank `filter.<driver>.clean`, `.smudge` and `.process`, and set `.required=false`; neither repository nor user Git configuration is edited. The overrides are supplied to `git worktree add` itself, before Git can create a checkout (using the repository context), refreshed for the new worktree path before the controlled reset (so path-conditioned includes are covered there), and supplied to subsequent content operations: status, diff, checkpoint staging and checkpoint commit. Cleanup removal deletes files and is not a content-conversion command; the marker assertion also covers cleanup.

**Regression evidence and attribution (t15).** The test installs a hostile working-tree filter plus required attribute and shows that a positive-control ordinary Git checkout runs its marker program. The captain's independent run exposed a test race: after clearing the marker, the test's own `primarySnapshot` ran plain `git status` on the primary fixture; Git can refresh racily-clean index entries through the configured clean filter and recreate the marker before the engine started, producing a false attribution. The strengthened regression uses an independent filter-disabled environment for the fixture snapshot and inspection, asserts the marker is absent after that baseline and immediately before provisioning, and asserts it remains absent after provisioning, inspection, checkpointing and cleanup. It also uses the fault-injecting Git wrapper to inspect the actual child environment of `worktree add`, reset, status, diff, checkpoint add and checkpoint commit, requiring the hostile driver's four overrides in every one of those real invocations. Ambient system/global drivers may increase the count, so the test checks the hostile entries rather than assuming exactly four. This proves engine-attributable calls are protected without weakening the original marker assertion. A second regression declares a mixed-case `FILTER "MixedCase"` driver only in a local config file pulled in through `include.path`, with an uppercase `REQUIRED = true`. Its ordinary-Git positive control proves the included driver executes during checkout. Engine provisioning, status, diff, checkpoint and cleanup are then checked for an absent marker, and the wrapper confirms the four case-preserving `filter.MixedCase.*` overrides reached every watched child invocation. This covers effective config includes, case-insensitive section/key discovery, and subsection-preserving override keys.

Git's structured errors preserve command argv, cwd, exit code/signal/deadline state and bounded stdout/stderr. The module does not treat stdout as a shell command or interpolate member text into any Git command.

These are defense-in-depth measures for the demonstrated operations, not a proof against a malicious Git executable, arbitrary malicious Git configuration, hooks invoked by a member's own Git commands, or filesystem ACL attacks. The runtime must only pass trusted executable/config values and must enforce its own sandbox/approval policy.

## 6. Guarded integration semantics

Preconditions: source record is ready, owned and clean; source branch tip equals checked-out HEAD (otherwise `source_moved`); target is an existing **local branch** other than the source, supplied as `name` or `refs/heads/name`. Remote-looking refs such as `refs/remotes/...`, tag expressions, revisions, options and invalid ref names are rejected as data before any integration update. Tests cover hostile/invalid targets.

`prepareIntegration` resolves the target and classifies actual history:

| Plan status | Meaning | Applicability |
| --- | --- | --- |
| `up_to_date` | Target already contains source commit. | No update is needed; `integrate` returns `applied: false`. |
| `fast_forward` | Source descends from target. | Applicable only when target is not checked out in any registered worktree. |
| `merge` | Diverged histories merge cleanly according to Git merge-tree. | Applicable only when target is not checked out. |
| `conflict` | Merge-tree reports conflicts. | Not applicable; conflict paths are returned. |

The plan includes source/target branch, ref and commit, target checkout state/path, conflicts, merge-tree candidate (if any), fast-forward candidate and, when blocked, `reason`. Analysis may write an unreachable tree object for a diverged candidate; it does not update a branch, index or working tree. A target branch checked out anywhere is surfaced by `targetCheckedOut`; for a real update it is refused rather than detached or switched.

`integrate` rechecks the clean source and recomputes the plan. Optional `expectedTargetCommit` must be the full lowercase object id; if the branch moved, `target_changed` is thrown before update. An optional merge message is validated. Behavior:

- conflict → audit `integration.conflict`, return `applied: false` with conflict paths; no target ref, integration record or user file changes.
- up to date → audit `integration.up_to_date`, return `applied: false`; no duplicate commit or integration record.
- fast-forward into a clean, non-checked-out target → prepare the target's new commit (the source commit).
- clean diverged merge → create an integration commit from the merge-tree with parent order **target, then source**, default generated message or validated caller message.
- Before applying, re-read both source and target refs; any movement is refused. Apply with `git update-ref <targetRef> <newCommit> <oldTargetCommit>`, a compare-and-swap. Read back the ref; only then append the integration record and audit `integration.applied`. A failed update or verification surfaces a structured error and is not recorded as successful.

The applied result includes `applied: true`, `previousTargetCommit`, `newTargetCommit` and `strategy` (`fast_forward` or `merge`). Successful records store the actual source commit, previous target, new target and strategy. `message` affects merge commits, never generated branch/path names.

Ref-only integration does not check out, reset or otherwise touch the target's files because a checked-out target is refused. Consequently an ordinary primary branch such as `main` is normally **not a valid integration target** while the user has it checked out. t7 must expose/configure a dedicated, non-checked-out integration branch (for example an owned integration/release branch) and leave user-controlled checkout/merge/release decisions outside this engine. It must not bypass the refusal by switching or detaching the user's working directory.

Cleanup non-force recognizes commits reachable from a recorded integration target. A successful integration therefore authorizes non-force cleanup of the source branch after a later clean checkpoint or merge state; unintegrated commits remain protected.

## 7. Cleanup and force rules

Cleanup requires a loadable record with engine-generated id shape. It proves ownership first: record/path/branch agree with the engine's state layout, Git registers that path as the expected owned worktree/branch, and the branch is not checked out elsewhere/moved. It then removes the owned checkout and, only if its object id still matches what was inspected, deletes the generated branch. A removed tombstone survives.

| Condition | Default cleanup | `{ force: true }` |
| --- | --- | --- |
| Clean and unmerged commits are already reachable from base or a recorded integration target | Allowed | Allowed |
| Uncommitted/staged/untracked work | Refused, `WorktreeDirtyError` with status | Allowed; discards owned checkout content |
| Clean branch with commits not integrated | Refused, `WorktreeUnmergedError` | Allowed; branch ref is deleted, commits remain only as unreachable objects until Git expires them |
| Worktree is locked through Git | Refused | **Still refused** |
| Owned path has wrong branch, moved elsewhere, or record/path/branch tampered | Refused | **Still refused** |
| Git no longer registers the path as this owned worktree (including an admin dir removed externally) | Refused; directory content left intact | **Still refused** |
| Missing checkout/branch already absent, with ownership otherwise reconciled | Reconciles a tombstone for removed artifacts | Same; reports which artifacts were actually removed |
| Tombstone already removed | Idempotent `alreadyRemoved: true` | Same |

Force is a boolean-only explicit authorization; strings/other shapes are rejected. It never means “delete whatever is at that path.” Refusals happen before destructive Git commands; ownership refusals are audited when the record can be read. A failed cleanup is reported as `WorktreeCleanupError` and leaves a durable `cleanup_pending` authorization. Cleanup does not delete primary or user-created branches.

## 8. Recovery contract

Call `recover()` after opening a team/repository on resume and before trusting a persisted worktree reference. It is explicit, not a background daemon. It reads durable records and actual Git/worktree state; it never modifies the primary checkout or overwrites uncommitted member content. Result: `{ checkedAt, entries }` where each entry has `worktreeId`, `memberId`, `stateBefore`, `stateAfter`, `action` and `issues`. A `recover.summary` event is always audited.

| Before / observation | Recovery action | Safety consequence |
| --- | --- | --- |
| `provisioning`, registered at owned path, clean and at captured base | `adopted_ready` / `recover.adopted`, state `ready` | A complete interrupted provision can be used without redoing it. |
| `provisioning`, registered at owned path, checkout has uncommitted/staged changes | `needs_attention`, state `failed`; issues include `partial_checkout` and `artifacts_retained` | Possible member work is retained for inspection. It is not adopted as ready or auto-discarded; explicit cleanup is required (force if dirty). |
| `provisioning`, clean checkout not at base, or a branch with commits beyond base | Marked `failed` with observed head; issues include `partial_checkout` and, for extra commits, `commits_beyond_base` | Never auto-discards commits. |
| `provisioning`, artifacts absent/unregistered or wrong branch, but branch still only at/behind base | `rolled_back` using guarded internal removal; tombstone `removed` | Only proven plugin-owned, unadvanced artifacts are rolled back. If removal fails: `rollback_failed`, issues carry the reason, pending retry authorization is retained. |
| `provisioning`, no Git worktree and no branch remains | `marked_failed` with `headCommit: null` | No cleanup is fabricated. |
| `failed` | `already_failed`; issue `rolled_back` if `rolledBackAt` exists | Recovery does not silently retry retained failed artifacts. Explicit cleanup can finish them. |
| `cleanup_pending` | Retry guarded cleanup using stored authorization. Success: `cleanup_completed`, state `removed`. Failure: `cleanup_failed`, state remains pending for another recovery. | A forced cleanup authorized before a crash is not silently downgraded. A normal pending cleanup remains non-force. Handles a Git worktree already removed even though Git reported failure by completing verified branch cleanup. |
| `ready`, healthy registered path/branch and matching tip | `healthy`, issues empty | No content change. |
| `ready`, branch tip advanced by member work | Persist refreshed `headCommit`; action `needs_attention`, issue `head_refreshed` | Reports drift without touching files or checkpoints. If record replacement ultimately fails, the action is still `needs_attention` with the original error text as an issue; the previous complete record stays readable and a later recovery can persist the refresh. |
| `ready`, missing/unregistered path, wrong branch, missing branch or ownership refusal | `needs_attention` with relevant issues; no content deleted | Examples: `worktree_missing_or_unregistered`, `worktree_branch_mismatch`, `branch_missing`. A wrong checked-out branch is never silently switched. |
| `removed` | Skipped in reconcile loop | Repeating recovery is harmless. |

Cleanup/record errors are contained per entry as issues, and recovery can be called again. A direct metadata withdrawal such as `cleanup` surfaces a record-write error to its caller instead of reporting success. Bounded retry is not a guarantee that a sharing conflict will clear; exhaustion exposes the original error and leaves the last complete record in place. Recovery is crash repair for durable state, not a guarantee of exactly-once external side effects. Git objects/trees created before a crash can remain unreachable.

## 9. Failures, compatibility and evidence

Structured errors are exported for configuration, input, missing id, state, ownership, dirty, unmerged, provisioning, cleanup, integration and Git command failures. Git failures preserve the argv and diagnostic output (bounded); timeouts set `timedOut`. Callers should branch on error classes/codes and the explicit `rolledBack`/`applied` flags rather than parse human messages. Refusal/error paths do not claim success in a tombstone or applied-integration list.

**Git compatibility.** Provisioning/inspection/cleanup use long-standing worktree/ref plumbing. Clean diverged integration requires `git merge-tree --write-tree` (Git 2.38 or newer). If Git rejects that plumbing, the engine maps the failure to `WorktreeIntegrationError` code `unsupported_git` with a version-requirement message. No compatibility matrix was run on older Git; unsupported versions may fail earlier with a structured Git error. Only the probed Git version is certified by evidence.

**Host currency.** The installed dsh-subagent types describe an optional absolute/validated child `cwd` for subagent start and continuable creation. That is a real hook for binding a child to a returned worktree path, but it was only inspected as a dependency contract here. The currently installed experimental host worktree service creates a branch/checkout and changes the calling Session's working directory; its documented surface lacks this module's guarded cleanup and ref-only integration. This module does not invoke that service or mutate Session state. t7 must evaluate the installed host behavior against its own probe; do not represent this engine as an OS sandbox or as an upstream DSH worktree feature.

**Verification actually run in `E:\Projeccctt\dsh-agent-teams` on 2026-12-30 (t16 final results first):**

- Final full suite: `node --test scripts/worktree-isolation.test.mjs` → tests 32, pass 32, fail 0, cancelled/skipped/todo 0, `duration_ms` 152576.4143 (about 152.6 s), process exit 0 (Node v24.24.0, Git 2.54.0.windows.1). This includes all 29 earlier cases and the three new t16 cases.
- `pnpm typecheck` → exit 0 after the source hardening (project server and client `tsc --noEmit` checks).
- Scoped rebuild: compiling only `src/worktree-isolation.ts` with the project's strict NodeNext/ES2022 settings into a temporary directory → exit 0. Only its `worktree-isolation.js` and `worktree-isolation.d.ts` were copied to this module's existing `lib/worktree-isolation.js` and `lib/types/worktree-isolation.d.ts`; no other build output was copied. The library imported successfully in Node with 27 named exports, including `replaceFileWithRetry`, the three new default constants and `RECORD_REPLACE_TRANSIENT_CODES`; the declarations expose `RecordReplacePolicy`, `recordReplace` and the helper signature. Final artifact evidence: JS 88,536 bytes SHA-256 `39F2146D3FCD059FF66E75E9C458FB480E04FDB3E4172677A0A43AEAA143624D`; declarations 20,318 bytes SHA-256 `8AF7EF5F8A75991A6B6FA5AB3C95166CBEB68D0952DD39ECAF8EF436899CAF2B`. Both hashes match the scoped compiler outputs and remained unchanged after the final typecheck and suite.
- The three new deterministic cases were first run alone with `node --test --test-name-pattern='record replacement|exhausted and nontransient' scripts/worktree-isolation.test.mjs` → tests 3, pass 3, fail 0, `duration_ms` 4878.9603, exit 0. They inject rename failures through the public `recordReplace` hooks around real temp-file renames (no Git command is mocked).
- **Real Windows contention, illustrative not a portable promise.** The independent t11 baseline in its report recorded 104/150 and 41/60 ready-worktree recoveries with `needs_attention` from an `EPERM` while replacing a record under four active readers. This task's baseline copy reproduced 58 failures in 80 iterations (136,471 reads, 24,859 ms). Against the rebuilt library after hardening: 80 iterations/four readers → 193,282 reads in 29,726 ms, zero failed recoveries, zero reader errors; a stronger 150 iterations/four readers → 338,880 reads in 54,376 ms, zero failed recoveries, zero reader errors (`errorCount: 0`, `readErrors: []`, `recoverErrors: []`). The probe is a disposable temporary-repo stress script, not part of the shipped test suite; it shows this host and schedule only. The deterministic tests, not timing luck, cover all four transient codes, bounded retries, clean old-record reads during each failed rename, exhaustion and nontransient errors.
- Historical t15 filter evidence (before t16): full suite was 29/29, exit 0, `duration_ms` 151550.2209; both configured-filter checks passed repeated targeted runs, including child-environment verification of overrides and a mixed-case driver declared through included configuration. Those cases remain in the 32-test final suite. The original 22-export library was rebuilt at t15 with no public API change.

The 32 cases cover config validation; deterministic safe slugs; state/pool containment; missing Git/non-repository errors; argv/no-shell execution; bounded inputs; concurrent dirty-primary isolation; external state/pool for a subdirectory; pinned bases; staged/unstaged/untracked/ignored/conflict status, changed files and diff; checkpoint/idempotence/author/message; fast-forward and checked-out refusal; clean diverged merge; conflict/stale/no partial changes; invalid targets; cleanup dirty/unmerged and tombstones; branch/lock/moved/tampered ownership guards; unregistered directory refusal; injected reset failure and rollback; hung command timeout; failed rollback retention and explicit finishing; recovery of failed cleanup, stored forced authorization, Git-removed-then-error cleanup, clean/dirty/advanced interrupted provisioning; ready-worktree drift/health; audit ordering/immutability/observer failure; malicious configured filters not executing, including fixture attribution, child-environment verification of hostile driver overrides and an included mixed-case driver that ordinary Git executes during a positive-control checkout; and record replacement policy validation, transient `EPERM`/`EACCES`/`EBUSY`/`EEXIST` retry with real temp files and concurrent readers during failed renames, capped jittered backoff, exhaustion preserving the prior record and cleanup artifacts, nontransient `EIO` failing once without delay, and a later recovery succeeding. These are real disposable-repository tests; there is no mocked Git success path. Fault wrappers inject process failures/timeouts around real Git commands.

**Residual limits of the t16 evidence.** Only Windows with Node v24.24.0 and Git 2.54.0.windows.1 was probed. The live contention runs observed `EPERM`; retry handling for `EACCES`, `EBUSY` and `EEXIST` is established by deterministic injection, not by naturally eliciting each code. Atomic rename semantics and transient sharing behavior on network filesystems, POSIX, other Windows filter drivers or a permanently held handle can differ. A persistently failing or nontransient write still fails visibly; recovery might then need another pass. Retry does not prevent multi-writer lost updates or roll back already-completed Git side effects (see section 3).

## 10. Integration interface consumed by backend task t7

The module is intentionally pure of Team/Profile/UI imports. The t7 runtime integration (`src/runtime-operations.ts`, runtime tools and their separate contract/tests) treats this engine as the source of truth for worktree lifecycle. The interface obligations below remain the contract for that wiring; task t16 only changed record replacement inside the engine and did not re-probe the host/runtime end to end.

1. Construct one engine for the canonical repository root using trusted config. Keep `stateDir`/`worktreesRoot` stable across resume; stable paths are what allow recovery and cleanup to prove ownership. Do not create a new random pool per run.
2. `await engine.initialize()` and `await engine.recover()` on runtime startup/resume. Route entries with issues/`needs_attention`/retained work to the captain/UI for an explicit decision; do not auto-force cleanup on recovery.
3. Persist only stable references (worktree id, member id, branch/path snapshot as display/diagnostic data) in team state. The engine's records, not a UI copy, are authoritative. On resume, reload via `getWorktree`/`getStatus` after recover.
4. At member launch call `captureBaseCommit()` and `provisionWorktree({ memberId, taskId, name?, base })`. Pass the absolute returned `record.path` as the child's working-directory input to the installed subagent/continuable API; verify the exact host API behavior and capability at start. Do not change the coordinator's or primary user's cwd to create isolation.
5. Hook status/telemetry to read-only inspection methods. Emit UI/resource events from returned status, not by parsing Git stdout. Checkpoint is an explicit command/policy decision (and must precede integration when dirty). A member's own Git commits on the owned branch are visible too; inspect actual branch tip.
6. To land work, choose an explicit non-checked-out target, prepare/integrate with `expectedTargetCommit` from the reviewed plan to detect races, and surface conflict/applied:false/target_checked_out/stale/source_moved without disguising them as success. No push/tag/publish is performed. If the desired target is the user's checked-out primary branch, stop at a reviewed plan/handoff; the user or a separately designed host flow owns that checkout.
7. On member/task completion or cancellation, request cleanup without force first. Surface guards; only a separately authorized explicit force may discard dirty/unmerged member work. Persist pending cleanup through crash via engine records and let recovery retry what was authorized. Removed tombstones can be retained for audit/history.
8. Forward immutable audit events to the AgentTeams durable audit/UI sink and surface `getAuditFailures()`. Keep tool sandbox/approval/audit enforcement and stall/resource hooks in their own runtime modules: this engine does not kill member processes, enforce token budgets, approve tools or confine file access.

Illustrative wiring only (API names depend on the t7 host probe):

```ts
await engine.initialize()
const recovery = await engine.recover() // surface retained/needs_attention entries; never auto-force
const base = await engine.captureBaseCommit()
const wt = await engine.provisionWorktree({ memberId, taskId, name: displayName, base })
// host start request: { ...request, cwd: wt.path } — verify host; cwd is initial directory, not a sandbox
// inspection: await engine.getStatus(wt.id), engine.listChangedFiles(wt.id), engine.getDiff(wt.id)
// explicit save: const saved = await engine.checkpoint(wt.id, { message }) // refuses unresolved conflicts
// explicit reviewed landing: const plan = await engine.prepareIntegration(wt.id, { target: integrationBranch })
// const result = await engine.integrate(wt.id, { target: integrationBranch, expectedTargetCommit: plan.targetCommit })
// explicit cleanup: await engine.cleanup(wt.id) // only after user-authorised force: { force: true }
```

The t7 runtime wiring has separate tests; no end-to-end UI controls, OS sandbox, approval enforcement, push or publication is verified by this document. Those require their own host probes and evidence.
