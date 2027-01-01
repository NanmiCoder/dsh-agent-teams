# Recovery contract: side-effect journal and pre-image safety

Status: the journal engine is implemented in `src/side-effect-journal.ts` (compiled to `lib/side-effect-journal.js` with declarations in `lib/types/side-effect-journal.d.ts`), with contract tests in `scripts/side-effect-journal.test.mjs`. Runtime hook, rollback API and Git boundary integration are now implemented in `src/recovery-hooks.ts`, `src/recovery-routes.ts` and `src/runtime-operations.ts`; see [the runtime recovery integration contract](recovery-integration-contract.md) for the enforced policy, supported tools, durably bound per-worktree journal scopes and integration evidence. This document remains the reference for the lower-level journal and its guarantees.

## 1. What the journal guarantees — and what it does not

The journal is a local, durable, content-addressed **pre-image safety net for explicitly prepared regular files**. It gives the runtime a way to answer, after a tool call or a crash: *which files did we intend to change, what did they contain before, did the effect land, and may we put the old bytes back?*

Guaranteed:

- A pending receipt plus an fsynced, checksummed pre-image snapshot exist on disk **before** the caller mutates a tracked target (the caller must call `prepareFileEffect` first; the journal itself never runs tools or watches the filesystem).
- Every receipt state change is persisted as a new immutable generation file (atomic temp write + fsync + rename + directory fsync) chained to its predecessor by SHA-256, with `head.json` as an atomic pointer.
- Controlled restore of the recorded pre-image bytes (or removal of a file recorded as created), refusal-first: drift is refused unless the caller explicitly forces it, and path/symlink/directory checks cannot be overridden by force.
- Idempotent `prepare`, `commit`, `abort` and `restore` keyed by a caller-supplied idempotency key.
- Detection of pending receipts left behind by another/dead owner session (`unconfirmedReceipts()` / `recoverUnconfirmedReceipts()`), and detection (never silent repair) of corrupt, truncated, forked or schema-invalid journal state.

Explicitly **not** guaranteed (see `SIDE_EFFECT_RECOVERY_BOUNDARY`):

- **Shell commands, network calls, MCP tool effects and any other unobserved effect are untracked and non-reversible.** The journal does not observe, cancel, replay or compensate them, and `classifySideEffect()` returns `tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none'` for `shell`, `network`, `mcp` and every unknown surface. There is no rollback action for them.
- Filesystem effects are only tracked when the integration called `prepareFileEffect` before the mutation. Untracked file edits, editor/IDE changes, or changes by other processes are not recoverable through the journal.
- Restore restores **regular-file bytes only**. It never restores or removes directories, ACLs, NTFS alternate data streams, hard-link aliases to the same inode, ownership, timestamps, sparse/compressed attributes, open file handles, processes or shell state, and it never touches remote state.
- The journal does not snapshot the whole workspace, does not encrypt blobs (they are plain SHA-256-addressed bytes under the journal directory), and does not deduplicate across journal directories. Choose a journal `dir` with the same confidentiality expectations as the workspace.
- One live handle per journal directory is expected. Writes through one handle are serialized in-process; cross-process concurrent writers are unsupported. A stale handle (one whose next generation already exists on disk) refuses all further mutations with `journal_stale` and must be reopened; a pending receipt owned by another session is reported as unconfirmed rather than trusted.
- Local filesystem races are not eliminated: checks are best-effort at the syscall boundary (symlink/junction parts are re-validated immediately before the restore write, but there is no OS-level transactional filesystem API on Windows or POSIX).
- The journal engine itself still observes nothing and runs no tools; policy lives in the runtime integration. Managed `write`, `edit` and `apply_patch` calls by team participants in the primary workspace are journaled in the primary team journal. Since task t23, managed calls from a resident child session durably bound to its own ready linked worktree are journaled in that worktree's separate namespace, rooted at the canonical bound checkout; primary and worktree receipts are never mixed or restored across scopes. An unbound checkout, an unattached/stale binding or a substituted cwd is deliberately refused before preparation rather than journaling the wrong copy. Shell, network, MCP and other unobserved tools remain untracked and are not reversible. Passing journal or integration tests here is not evidence from a real DeepSeek Harness Desktop session.

## 2. Public API

```ts
import { SideEffectJournal, classifySideEffect, listSideEffectClassifications, SIDE_EFFECT_RECOVERY_BOUNDARY, inspectSideEffectJournal } from './side-effect-journal.js'

const journal = await SideEffectJournal.open({ dir, root, maxRetainedBlobs: 256, maxBlobBytes: 16 * 1024 * 1024 })
```

`open(options)` accepts `dir` (journal directory, created when missing), `root` (workspace root that targets are relative to; canonicalized with `realpath`), `maxRetainedBlobs` (default 256, strict positive integer) and `maxBlobBytes` (default 16 MiB). Opening a corrupt journal throws `SideEffectJournalError` with code `journal_corrupt`; neither `open` nor `inspectSideEffectJournal` repairs, quarantines, truncates or trusts corrupt state. `close()` stops accepting mutations; durable state stays readable.

| Method / property | Behaviour |
| --- | --- |
| `generationNumber`, `revisionDigest` | Highest durable generation and raw SHA-256 of that generation file (`null`/`0` when empty). |
| `sessionId` | Random owner id of this handle; bound into every receipt it prepares. |
| `prepareFileEffect(input)` | See below. Returns the new `pending` receipt or the existing receipt on idempotent replay. |
| `commitSideEffect(id)` | `pending`/`unknown` -> `committed`. Records the observed `postImage`. Refuses (`commit_mismatch`) when a declared `expectedPostImage` does not match the current target. Replay on `committed` is a no-op; `rolled_back` raises `receipt_terminal`. |
| `markSideEffectUnknown(id, reason?)` | `pending` -> `unknown` (outcome not confirmed). Idempotent on `unknown`; any other status raises `invalid_transition`. |
| `recoverUnconfirmedReceipts({ reason? })` | Marks every pending receipt whose `ownerSession` differs from this handle as `unknown` (one generation). Returns the receipts it changed; a second call returns `[]`. Call it after reopening a journal, before deciding recovery. |
| `unconfirmedReceipts()` | Read-only list of pending receipts owned by another session (the effect may or may not have landed). |
| `abortSideEffect(id, options?)` | `pending`/`unknown` -> `rolled_back` using the same verified pre-image write as restore (see state machine for baselines). Refuses `committed` with `receipt_committed`; replay on `rolled_back` is a no-op. |
| `restoreSideEffect(id, options?)` | Controlled rollback: `pending`/`unknown`/`committed` -> `rolled_back` when the target was written or the receipt reconciled. `options.force` accepts a drifted or unverified current target. `options.expectedPostImage` supplies a caller baseline only when the receipt has neither `postImage` nor `expectedPostImage`. |
| `getReceipt(id)`, `listReceipts(status?)` | Snapshot copies of in-memory (durable) state. |
| `readBlob(sha256)`, `pruneBlobs()` | Verified blob read; explicit orphan-blob sweep. |

`SideEffectRestoreResult` is `{ receipt, outcome, changed }` where `outcome` is `'restored'` (target was written or removed, `changed: true`), `'already_at_pre_image'` (target already matched the pre-image; receipt reconciled to `rolled_back` without touching the file) or `'already_rolled_back'` (no-op on a terminal receipt; `restoreCount` unchanged).

### `prepareFileEffect(input)`

```ts
await journal.prepareFileEffect({
  id: 'toolcall-123',            // optional idempotency key; random 'se-<uuid>' when omitted
  operation: 'modify',           // 'modify' | 'create' | 'delete'
  target: 'src/app.ts',          // root-relative; backslashes accepted and normalized to '/'
  expectedPostImage: { exists: true, sha256: '…', size: 42 }, // optional predicted post-image
  intent: 'sha256-of-planned-arguments', // optional caller fingerprint
  note: 'write_file',            // optional bounded audit note; never put secrets here
})
```

- `modify` requires an existing regular file and snapshots its bytes; `delete` requires an existing regular file and snapshots its bytes; `create` requires the target to be absent and records `preImage: { exists: false }`. A mismatch raises `pre_image_state_mismatch`.
- The pre-image is stored under `blobs/<sha256>` and verified after write. Files larger than `maxBlobBytes` raise `pre_image_too_large` before anything is stored.
- Replaying the same `id` with the same operation, normalized target and compatible `intent` returns the existing receipt (including terminal receipts) without re-snapshotting or writing a generation. Reusing the `id` for another operation, target or conflicting `intent` raises `idempotency_conflict`.
- Receipt ids must match `[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}`.
- `prepare` never touches the target. It refuses targets that would escape the root or go through a symlink/junction, and directories (`target_is_directory`).

## 3. Receipt states

```
                 commit (baseline matches)
        ┌──────────────────────────────────────────► committed
        │                                               │
  pending ── markUnknown ──► unknown ── commit ──► committed
        │                     │  │  │                 │
        │ abort (live owner)  │  │  └─ abort ─┐       │ restore (baseline/force)
        │                     │  └────────────┼───────┤
        └─ abort/restore ─────┴───────────────┴──► rolled_back (terminal)
           (target already at pre-image => reconciled without writing)
```

- `pending`: the pre-image (or recorded absence) is durable; the effect was authorized but not confirmed.
- `committed`: the effect was confirmed and the **observed** post-image was recorded (`postImage`). `commitSideEffect` on `unknown` is allowed (late confirmation wins); the `unknownAt`/`unknownReason` audit fields are retained.
- `unknown`: the outcome was not confirmed (crash-detected pending receipt, or the integration reported an ambiguous result). `unknownReason` is bounded, single-line sanitized audit text.
- `rolled_back`: terminal. The pre-image was verified on disk (or already present), or a tracked created file was removed. `committedAt`, `postImage`, `unknownAt` and `unknownReason` stay on the receipt for audit. Further `commit` raises `receipt_terminal`; further `restore`/`abort` return `already_rolled_back` without writing or creating a generation.

### Baselines used by `abortSideEffect` / `restoreSideEffect`

1. If the current target already equals the recorded pre-image (or both are absent): reconcile to `rolled_back` with outcome `already_at_pre_image` — no file write. This is how a crash between the file restore and the receipt update heals idempotently.
2. A live `pending` receipt owned by the calling session (`receipt.ownerSession === sessionId`) is an explicit owner cancel: the target is attributed to this pending effect and restored without a post-image baseline (still subject to path/symlink/blob/directory checks).
3. Otherwise the baseline is `receipt.postImage ?? receipt.expectedPostImage ?? options.expectedPostImage`. Observed target must equal it, else `post_image_drift` (details: expected, observed, target). With no baseline at all, `post_image_unverified`. In both refusal cases nothing is written, the receipt status is unchanged and no generation is written.
4. `options.force: true` explicitly accepts overwriting a drifted or unverified target. Force never bypasses: path traversal/symlink/junction refusal, directory/non-regular-file refusal, root containment, receipt-id/state checks, or blob integrity checks.

After writing, the target is observed again and must equal the pre-image, otherwise `restore_verification_failed` (receipt left in its prior state). Only then is `rolled_back` persisted.

## 4. Durable storage layout

```
<dir>/
  head.json                                { schema: 'agent-teams-side-effect-journal-head', version: 1, generation, digest }
  generations/00000000000000000001.json   sealed generation 1 (20-digit zero-padded)
  generations/00000000000000000002.json   sealed generation 2, previousDigest = SHA-256(raw bytes of generation 1 file)
  blobs/<sha256>                           content-addressed pre-image bytes
```

A generation file is canonical JSON (recursively sorted keys, no whitespace, trailing newline): `{ schema: 'agent-teams-side-effect-journal', version: 1, generation, previousDigest, createdAt, journal: { receipts: [...] }, checksum }` where `checksum = SHA-256(canonical JSON of the body without checksum)`. `head.json` carries the generation number and the SHA-256 of the raw bytes of that generation file.

Write protocol (`writeAtomicDurable`): write a unique temp file in the destination directory, `fsync` it, close, rename over the destination, then `fsyncDirectory` the parent. Generation files are written before `head.json`. A crash that leaves `head.json` one generation behind is tolerated on read: a contiguous, checksum-valid chain that extends past `head` is adopted, and the next write repairs `head.json`. Temp files (`*.tmp`) and unknown non-generation files are ignored on read.

### Validation on open/inspect (refusal-first)

`inspectSideEffectJournal(dir)` is read-only (it never creates, repairs or mutates anything) and returns `status: 'empty' | 'valid' | 'corrupt'`. `open()` throws `journal_corrupt` for any corrupt result. Checked: valid JSON types; schema/version; generation numbering contiguous from 1 without gaps; 20-digit filename matches the generation number; `previousDigest` equals the previous generation file's raw SHA-256 (and is `null` only for generation 1); canonical checksum; full receipt schema (id pattern, operation, normalized safe target, status, pre-image, optional images, timestamps, owner session/pid, restoreCount); `head.json` parseable, schema/version valid, its generation present in the chain and matching that generation's raw digest. A head pointing past the highest contiguous generation is corruption (truncation), never an invitation to start a new chain. A corrupt verdict exposes no trusted receipts; `generation` is `0` and `reason` names the failing generation.

### Stale handles and concurrency

The in-memory generation is the write precondition: before `prepare` (before any blob is written), before restore mutates a target, and inside `persist`, the handle checks whether generation `N+1` already exists. If it does, the call fails with `journal_stale` and nothing is written. Reopen the journal to observe the new tip. This prevents one handle (or one process) from clobbering a successor generation; it is not a multi-writer lock and does not make concurrent writers supported.

## 5. Path normalization and filesystem safety

`normalizeSideEffectTarget(input)` returns a root-relative POSIX path: backslashes become `/`, empty and `.` segments are dropped, and a `..` segment that cancels a preceding normal segment is folded (`a/../b.txt` -> `b.txt`). It refuses:

- `path_traversal`: empty result after folding; leading `/`; `\\server\share` UNC forms; any `..` that climbs past the root (`../x`, `a/../../x`).
- `invalid_target`: non-strings; NUL or other control characters; any `:` (drive letters, drive-relative `c:x`, NTFS alternate data streams like `file.txt:stream` or `::$DATA`); segments ending in `.` or space; Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without extension); paths longer than 4096 characters.

Every filesystem access walks the path components under the canonical `root` with `lstat` and refuses any existing symbolic link, junction, reparse point or non-directory ancestor (`symlink_rejected`); a target that is a directory raises `target_is_directory`, and sockets/FIFOs/devices raise `target_not_regular_file`. The resolved path is compared with `realpath` of the root, refusing anything that escapes (`path_traversal`). Restore re-runs these checks immediately before and after creating parent directories, and writes to a fresh temp file in the target's verified parent directory followed by a same-directory rename. **`force` never bypasses any of these checks.**

Remaining platform limits: restore removes a tracked created file with `unlink` after re-validation, so a link swapped in at the final instant is a TOCTOU race the OS does not let us exclude; hard links to the same inode are not tracked separately; directory cleanup is never performed.

## 6. Blob retention

- Blobs are named by the lowercase hex SHA-256 of the pre-image bytes and deduplicated across receipts.
- A blob is **referenced** when any `pending`, `committed` or `unknown` receipt has `preImage.exists` with that digest. `rolled_back` receipts release their reference; the blob is removed by best-effort pruning (`pruneUnreferenced`) when no reference remains, and `pruneBlobs()` performs an explicit sweep of unreferenced files in `blobs/` (only valid 64-hex names; returns the removed names).
- The bound is strict: before storing a new distinct referenced blob, if the number of referenced blobs would exceed `maxRetainedBlobs`, `prepare` fails with `blob_retention_limit` and writes neither a blob nor a generation. Because referenced blobs are never evicted, a committed or unconfirmed effect can always be restored; unconfirmed receipts therefore keep consuming slots until recovered and rolled back or explicitly abandoned.
- `maxBlobBytes` bounds each pre-image; larger files are refused with `pre_image_too_large`.

## 7. Effect classification (non-reversibility boundary)

`classifySideEffect(surface)` is case/whitespace-insensitive and fails closed:

| surface | tracked | reversible | rollbackAvailable | evidence |
| --- | --- | --- | --- | --- |
| `filesystem` (alias `file`) | true | true | true | `pre-image-journal` — only for regular files prepared before mutation |
| `shell` | false | false | false | `none` — side effects outside the observed file write are unknown and cannot be restored |
| `network` | false | false | false | `none` — external state cannot be rolled back by this journal |
| `mcp` | false | false | false | `none` — MCP tool effects run outside this journal |
| anything else | false | false | false | `none` — unknown surfaces are untracked and non-reversible |

`listSideEffectClassifications()` returns all four in a stable order and `SIDE_EFFECT_RECOVERY_BOUNDARY` carries `trackedSurfaces: ['filesystem']`, `nonReversibleSurfaces: ['shell', 'network', 'mcp']` and the normative statement. Runtime integration must surface these classifications honestly in any recovery report and must never present a restore as undoing shell, network, MCP or other unobserved effects.

## 8. Error codes

All failures are `SideEffectJournalError` with `code`, message and optional `details`: `invalid_options`, `invalid_receipt_id`, `receipt_not_found`, `idempotency_conflict`, `invalid_target`, `path_traversal`, `symlink_rejected`, `target_is_directory`, `target_not_regular_file`, `pre_image_too_large`, `pre_image_state_mismatch`, `blob_corrupt`, `blob_retention_limit`, `journal_corrupt`, `journal_write_failed`, `journal_stale`, `journal_closed`, `invalid_transition`, `receipt_committed`, `receipt_terminal`, `commit_mismatch`, `post_image_drift`, `post_image_unverified`, `restore_failed`, `restore_verification_failed`.

## 9. Verification shipped with the module

`scripts/side-effect-journal.test.mjs` (Node built-in test runner, 11 tests) exercises the compiled `lib/side-effect-journal.js`:

- content-addressed pre-image snapshot, receipt fields, canonical checksummed generation layout, raw-digest chaining, idempotent prepare/commit replay and `idempotency_conflict`;
- modify/create/delete restore, idempotent restore/abort, directory preservation, blob release;
- the full receipt state machine including `markSideEffectUnknown` idempotency, late commit after unknown, live-pending abort, invalid ids/options;
- **fresh child processes** (`node --input-type=module -e …`) that open the journal, reach a precise point and terminate with `process.exit(0)` without closing: crash after prepare+applied effect, after prepare only, after commit, after rollback, after explicit unknown, and mid-write partial target. The parent reopens, detects the dead child's pending receipt via `unconfirmedReceipts()`, recovers it to `unknown` with `recoverUnconfirmedReceipts()`, and restores according to the baseline/force rules (declared baseline restores without force; no baseline requires explicit force);
- post-image drift refusal (`post_image_drift` with expected/observed details, target untouched, no generation), unverified refusal (`post_image_unverified`), caller-supplied baseline as evidence, explicit force, and reconciliation when the file already equals the pre-image;
- corruption matrix on disk: tampered latest generation checksum, schema-invalid receipt inside a re-checksummed rewrite, head digest mismatch, head pointing at a deleted generation, chain gap, tampered older generation, invalid JSON in head and in a generation; plus stale-head tolerance;
- target normalization attacks (traversal, absolute, drive, UNC, ADS/colon, reserved names, control characters, overlong paths) and filesystem refusals at prepare and restore: ancestor directory junction pointing outside, file symlink, a tracked file's directory replaced by a junction after commit (refused even with `force`, outside victim untouched), directory replacing a tracked file;
- corrupted and missing pre-image blobs (`blob_corrupt`), verified recovery once bytes are restored;
- strict blob bound (`blob_retention_limit`), deduplication, release ordering, explicit prune, `maxBlobBytes`;
- stale-handle refusal (`journal_stale`) with no blob, generation or target mutation, and correct behaviour after reopening;
- classification table and fail-closed unknown surfaces.

Commands run on Windows (win32 x64, Node v24.24.0):

```
node node_modules/typescript/bin/tsc src/side-effect-journal.ts --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --noUncheckedIndexedAccess --declaration --declarationDir lib/types --outDir lib --rootDir src --skipLibCheck --types node
# exit 0 — emits lib/side-effect-journal.js and lib/types/side-effect-journal.d.ts
node --test scripts/side-effect-journal.test.mjs
# tests 11, pass 11, fail 0, exit 0
```

Honest scope of this evidence: it is real local filesystem and real child-process crash simulation on Windows, not a real Desktop/tool-dispatch run. Symlink coverage used NTFS junctions for directory links plus file symlinks created on this host; where a host forbids file symlink creation the test emits a diagnostic and still exercises junction refusal. The runtime integration and its own test evidence are recorded in [the runtime recovery integration contract](recovery-integration-contract.md); Desktop dogfood evidence is a separate acceptance step and is not claimed here.
