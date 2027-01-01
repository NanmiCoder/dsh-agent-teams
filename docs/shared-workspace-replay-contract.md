# Shared workspace, handoff and replay contract (AgentTeams v0.5.0)

Status: implemented in `src/shared-workspace.ts` and `src/shared-workspace-routes.ts`; compiled to `lib/`. This document is the behavioral contract for the operations covered by `scripts/shared-workspace.test.mjs`. It describes local, single-node behavior only.

## Scope and evidence boundary

- Owned here: per-team notes, decisions and artifact registry with immutable blobs; weighted workspace search; deterministic handoff summary; multi-source replay with JSON/JSONL/Markdown export; authenticated route adapters under `/plugins/dsh-agent-teams/shared`.
- The route factories are exported for the host integrator. This module does not edit `src/index.ts`, `src/tools.ts`, capabilities or the web client. Until the integrator registers `registerSharedWorkspaceRoutes`, the routes are not reachable from a running AgentTeams host; they are verified here by driving the real compiled adapter through the real `authenticatedWebRoutes` wrapper and raw handlers with synthetic admitted peers and gate stubs.
- Test evidence is real local filesystem I/O in canonicalized temporary workspaces, the real compiled `TraceStore` over a temporary trace directory, and synthetic team, inbox, trace and HTTP request fixtures. No real desktop/DSH host connection, provider, network, OS-level lock or release artifact is exercised or claimed by this contract. Real host wiring and desktop dogfood remain integration work.

## Storage, resolution and lifecycle

Storage lives under the canonical state root at `<stateRoot>/<teamId>/workspace/`:

| Path | Content |
| --- | --- |
| `workspace.json` | `{ version: 1, revision, updatedAt, notes: [], decisions: [] }` |
| `artifacts.json` | `{ version: 1, revision, updatedAt, artifacts: [] }` |
| `blobs/<sha256>` | Content-addressed bytes for `doc`, `diff`, `report` and `image` artifacts. `commit` artifacts are descriptors and have no blob. |

- The team is located through `team-lifecycle.ts` (`locateLifecycleTeam`) from the real path of the state root. `live`, `archived` and `trash` teams are readable. Only `live` teams accept mutations; archived and trashed teams return `SharedWorkspaceError` code `team_read_only` (HTTP 409). Restoring a team re-enables writes; no data migration is needed.
- Missing teams return `team_not_found` (404). A team being purged returns `team_purging` (409). A team whose lifecycle audit contains a purge event returns `team_purged` (404) with the message `team "<id>" was purged; its shared workspace is no longer available`. Entity lookups against a readable team return `not_found` (404).
- Reads never create the workspace directory. Writes create `<teamDir>/workspace` only after confirming the team directory still exists and the team is still live; a moved or purged team is never resurrected by a stale path.
- Workspace directories, regular index files, blob directories and blob files are checked with `lstat`/`realpath`. Symlinked storage, storage escaping the team directory, or a workspace directory that is not a real directory fails closed with `unsafe_path` (400). `corrupt_store` (500) covers invalid JSON, an unsupported stored version, malformed records, tampered/missing blobs and commit metadata that no longer matches its recorded size/digest. `io_error` (500) covers other filesystem failures.
- All operations take `withTeamLock('team:' + resolve(stateRoot) + ':' + teamId)`, and re-resolve the canonical team context inside the lock. This serializes operations in one Node process. It is not a cross-process file lock and no multi-host, network filesystem or crash-consistency guarantee beyond atomic file replacement is claimed.
- Index writes use `atomicWriteText` (temp file + fsync + rename). New blobs are written to a unique temp file in `blobs/`, fsynced and renamed into place before `artifacts.json` is committed. Identical blob digests dedupe by content address.
- No automatic retention/pruning of workspace data exists here. Lifecycle operations own archive/trash/restore/purge. Purging removes the team directory and its workspace. The trace directory is a shared root (`<canonicalStateRoot>/traces`) and is not owned or deleted by this module.

### Error envelope

Core errors are `SharedWorkspaceError { code, status, message, details? }`. Route JSON errors are `{ ...details, error: message, code }` with `cache-control: no-store`. Status mapping: `invalid_request` 400, `invalid_content` 400, `unsupported_media_type` 415, `unsafe_path` 400, `team_not_found` 404, `team_purged` 404, `team_purging` 409, `team_read_only` 409, `not_found` 404, `revision_conflict` 409, `limit_exceeded` 400, `storage_limit` 413, `corrupt_store` 500, `io_error` 500.

## Notes

- `addNote(stateRoot, teamId, { title, body, tags?, author?, taskId? }, { now?, actor? })` returns `{ teamId, lifecycleState: 'live', readOnly: false, workspaceRevision, note }`.
- Note IDs match `/^n_[0-9a-f]{12}$/`. `title` is a single line up to 200 characters; `body` is up to 16,000 characters; tags are trimmed, lowercased and deduplicated (max 16 tags of 40 characters, pattern letters/digits followed by letters, digits, `._:-`). Title/body/tags/author reject control characters; author defaults to `options.actor ?? 'owner'` and is capped at 64 characters.
- Optional `taskId` must reference an existing task in the team. Invalid task links fail `invalid_request` with `details.field === 'taskId'`.
- `editNote(stateRoot, teamId, id, { expectedRevision, title?, body?, tags?, taskId?: string | null, author? }, options)` requires at least one editable field. `taskId: null` unlinks. `expectedRevision` must equal the stored revision or the call fails `revision_conflict` (409) with `{ noteId, expectedRevision, currentRevision }`. Unknown id is `not_found`; malformed id is `invalid_request`.
- Each successful edit increments the note revision and index `workspaceRevision`, sets `updatedAt` and `lastEditedBy`, and snapshots the previous revision. `history` keeps at most the previous five revisions, oldest to newest, each `{ revision, title, body, tags, editedAt, editedBy }`; `editedBy` is the author/editor who produced that snapshot. `redacted` is sticky over the note's lifetime and `redactions` accumulates the count.
- Secret-like material is redacted before persistence in title and body. Detected assignments become `[REDACTED]` (for example `password=[REDACTED]`, `api_key: [REDACTED]`); bearer/Basic credentials, token prefixes, JWTs, private-key PEM blocks and similar material are removed by the shared redactor (`redactTraceString` plus workspace assignment patterns). Redaction runs again on reads. Length caps on redacted titles/bodies fail `limit_exceeded` (400).
## Decisions

- `addDecision(stateRoot, teamId, { title, body, status?, author?, taskId?, supersedes? }, options)` returns `{ teamId, lifecycleState: 'live', readOnly: false, workspaceRevision, decision }`. Default status is `proposed`; allowed statuses are `proposed`, `accepted`, `rejected`, `superseded`. IDs match `/^d_[0-9a-f]{12}$/`.
- Title is redacted single-line up to 200 characters; body is redacted up to 8,000 characters. Title/body redaction, author defaults and task-link validation match notes.
- On creation, `decidedBy` is recorded for `accepted`/`rejected` as the author label (`input.author ?? options.actor ?? 'owner'`). A `proposed` decision has no `decidedBy`.
- `editDecision(stateRoot, teamId, id, { expectedRevision, title?, body?, status?, taskId?: string | null, author? }, options)` requires at least one editable field. `decidedBy` is set to the editor for `accepted`/`rejected` and removed for `proposed`. Stale revisions fail `revision_conflict` with `{ decisionId, expectedRevision, currentRevision }`. The original `author` is retained.
- `status: 'superseded'` cannot be written directly, on create or edit. An edit supplying it fails `invalid_request` (400) with `{ field: 'status' }`. It is derived only when a new decision is created with `status: 'accepted'` and `supersedes: <existing decision id>`: the old decision becomes `status: 'superseded'`, gains `supersededBy`, increments its own revision and updates `updatedAt`; the new decision records `supersedes`. A proposed decision naming a target leaves the target untouched. Superseding an unknown id fails `invalid_request` with `{ field: 'supersedes' }`; superseding an already superseded decision is refused.
- Superseded decisions are frozen audit history. Every edit attempt fails `invalid_request` with `{ decisionId }` and message `decision <id> is superseded and cannot be edited`, checked before revision conflict. The accepted replacement remains editable.

### Revision counters

`workspaceRevision` in mutation results is the `revision` of `workspace.json`: it increments once per note or decision mutation (including the supersede transition caused by adding a decision). Individual note/decision revisions increment separately. `artifactsRevision` is the independent `revision` of `artifacts.json`. Handoff and stats expose both.

## Workspace search and stats

`searchWorkspace(stateRoot, teamId, { type?: 'all'|'note'|'decision', q?, tag?, taskId?, author?, status?, limit?, offset? }, options)` returns:

```
{ schema: 'agent-teams-workspace-search', version: 1, teamId, lifecycleState, readOnly,
  query: { ...provided filters }, total, limit, offset, counts: { notes, decisions }, items: [...] }
```

- `limit` defaults to 20, must be an integer 1..100. `offset` must be a non-negative integer. Invalid type/limit/offset/status/tag/author are `invalid_request`; author longer than 64 is `limit_exceeded`.
- `q` is at most 200 characters and 12 whitespace-separated tokens; exceeding either fails `limit_exceeded` (400). Control characters are rejected. Every token must match case-insensitively in title, tags or body. Score weights: title occurrence ×3, tag ×2, body ×1 for notes; title ×3 and body ×1 for decisions. Order is score descending, then `updatedAt`, `createdAt`, then id.
- Filters: `tag` applies to notes only and excludes decisions from the result; `status` applies to decisions only and excludes notes when it is set; `author` matches note author or decision author case-insensitively; `taskId` is an exact task link. `counts.notes` / `counts.decisions` count matched items of each type after filters. There is no `hasMore` field.
- Note items: `{ type: 'note', id, title, body, snippet, revision, author, tags, createdAt, updatedAt, redacted, taskId? }`. Decision items: `{ type: 'decision', id, title, body, snippet, revision, author, status, decidedBy?, lastEditedBy?, supersedes?, supersededBy?, createdAt, updatedAt, redacted, taskId? }`. `snippet` is the whole body when at most 200 characters, otherwise a bounded window around the first matching token with ellipses.
- `getSharedWorkspaceStats` returns `{ schema: 'agent-teams-workspace-stats', version: 1, teamId, lifecycleState, readOnly, workspaceAvailable, workspaceRevision, artifactsRevision, counts: { notes, decisions, artifacts }, bytes: { workspaceJson, artifactsJson, blobs, total }, limits: { maxNotesPerTeam, maxDecisionsPerTeam, maxArtifactsPerTeam, maxWorkspaceJsonBytes, maxArtifactsJsonBytes, maxWorkspaceTotalBytes, maxArtifactTextBytes, maxArtifactBinaryBytes } }`. An untouched team reports `workspaceAvailable: false` with zero counts/revisions/bytes.

## Artifacts

`addArtifact(stateRoot, teamId, input, options)` accepts `{ title, kind, mediaType?, content?, contentBase64?, commit?, fileName?, description?, author?, taskId?, member? }` and returns `{ teamId, lifecycleState: 'live', readOnly: false, artifactsRevision, duplicate, artifact }`.

| Kind | Allowed media types | Payload rule |
| --- | --- | --- |
| `doc` | `text/plain`, `text/markdown`, `application/json`, `text/csv`, `application/pdf` | Text via `content` (JSON must parse); PDF via `contentBase64` beginning `%PDF-`. |
| `diff` | `text/x-diff`, `text/plain` | Redacted text via `content`. |
| `report` | `text/markdown`, `text/plain`, `application/json`, `text/csv` | Redacted text via `content`; JSON must parse. |
| `image` | `image/png`, `image/jpeg`, `image/webp`, `image/gif` | Base64 via `contentBase64`; decoded bytes must carry the matching magic signature. SVG and HTML/script types are not allowed. |
| `commit` | `application/vnd.agent-teams.commit+json` (default), `application/json`, `text/plain` | `commit: { sha, repo?, message? }` only; `content`/`contentBase64` are refused. |
- Default media type: `text/markdown` for `doc`/`report`, `text/x-diff` for `diff`, `application/vnd.agent-teams.commit+json` for `commit`; `image` requires an explicit allowed type. Disallowed media types fail `unsupported_media_type` (415) with `{ field: 'mediaType', kind, allowed }`.
- `title` (≤200), `description` (≤1000), optional `fileName` (≤120, no path separators or control characters), `author` (≤64, default `options.actor ?? 'owner'`), optional `taskId` (existing task) and optional `member` (captain name/id or an existing member name/id) are validated. Default file names are `<kind>-<sha256 first 12>.<ext>` (`txt`, `md`, `diff`, `json`, `csv`, `pdf`, `png`, `jpg`, `webp`, `gif`).
- Text artifacts: `content` is required and non-empty, at most 524,288 UTF-16 code units, must not contain C0 controls other than tab/newline, is redacted, and its stored bytes are the UTF-8 encoding of the redacted text. Title/description/repo/message are redacted too. Base64 input must be strict standard base64 with no whitespace; decoded PDF/image bytes are at most 1,048,576 bytes. Invalid encoding/content is `invalid_content` or `invalid_request` by field; oversize input is `storage_limit` (413).
- The stored record is `{ id: 'a_' + 12 hex, kind, title, description?, mediaType, size, sha256, fileName, author, taskId?, member?, createdAt, redacted, redactions, hasBlob, commit? }`. Text/image/doc/diff/report records have `hasBlob: true`; commit records have `hasBlob: false`. `sha256` and `size` cover the exact stored bytes.
- A commit artifact's bytes are the descriptor `commit <sha>\n` + optional `repo: <repo>\n` + `\n` + `<message>\n`. `commit.sha` must be 7..64 lowercase hex characters; `repo` ≤512 and `message` ≤2000 characters; both are redacted. Title/description are redacted as above.
- Deduplication: an existing record with the same `sha256`, `kind`, `title`, `taskId` (or absence) and `member` (or absence) is returned unchanged with `duplicate: true` and the same `artifactsRevision`; no new blob or revision is written.
- Limits: 200 artifacts per team; projected `workspace.json` ≤ 4 MiB; projected `artifacts.json` ≤ 1 MiB; total `workspace.json` + `artifacts.json` + unique blob bytes ≤ 16 MiB. Count overflow is `limit_exceeded` (400); size budget overflow is `storage_limit` (413) and fails before committing metadata (a blob is not left registered).
- `listArtifacts(stateRoot, teamId, { kind?, taskId?, member?, q?, limit?, offset? }, options)` returns `{ schema: 'agent-teams-artifact-list', version: 1, teamId, lifecycleState, readOnly, query, total, limit, offset, items: ArtifactSummary[] }`. Limit defaults to 50, max 100. Items are ordered `createdAt` descending then id ascending. `q` tokenizes like search (max 12 tokens) and matches case-insensitively across title, description, fileName, kind, mediaType, author, member, taskId, or commit sha/repo/message; it does not search blob content. There is no `author` filter on this query; routes reject it as an unexpected parameter. `member` matches the record's explicit `member` field only.
- `ArtifactSummary` includes `{ id, kind, title, description?, mediaType, size, sha256, fileName, author, taskId?, member?, createdAt, redacted, redactions, hasBlob, commit?, download }`. `download` is `{ fileName, mediaType, size, sha256, disposition: 'attachment', nosniff: true, contentSecurityPolicy: "default-src 'none'; sandbox" }`.
- `getArtifact(stateRoot, teamId, id, options)` returns the flattened `ArtifactView`: all summary fields plus `preview`. It does not wrap them in `artifact` or add team metadata. `getArtifactPreview` returns `{ teamId, lifecycleState, readOnly, artifact: ArtifactSummary, preview }`. `readArtifactContent` returns `{ artifact, bytes: Buffer, fileName, mediaType, download }` after verifying size and SHA-256.
- Previews: text/JSON/CSV/markdown/diff text → `{ type: 'text', mediaType, text, truncated, totalChars }` with at most the first 2,000 characters; commit → the verified descriptor rendered as text; PNG/JPEG/GIF/WebP ≤ 98,304 bytes → `{ type: 'image', mediaType, dataUrl: 'data:<mediaType>;base64,...', truncated: false, bytes }`; larger images → `{ type: 'image', mediaType, omitted: true, reason, bytes }`; PDF → `{ type: 'none', mediaType, reason, bytes }`. Reading a blob (preview, detail or download, including commit metadata) re-verifies existence, regular-file/no-symlink status, size and SHA-256; mismatch fails `corrupt_store` (500).

## Handoff summary

`buildHandoffSummary(stateRoot, teamId, { now?, actor? })` is read-only, works for live/archived/trash, and returns `{ schema: 'agent-teams-handoff', version: 1, teamId, teamName, generatedAt, lifecycleState, readOnly, done, open, risks, next, counts, workspace }`.

- `done`: completed tasks, ordered `updatedAt` descending then id, each `{ id, subject, status, updatedAt, assignee?, verdict?, attempt?, excerpt? }`. `excerpt` is the output whitespace-collapsed, redacted and truncated to 400 characters; absent output yields no excerpt. No result is invented for tasks that lack output.
- `open`: pending tasks `{ id, subject, status: 'pending', updatedAt, blockers, ready, assignee?, verdict?, excerpt? }` where `blockers` are dependency ids that are not completed (missing, failed, cancelled or still-open dependencies remain blockers), plus claimed/in-progress tasks `{ id, subject, status, updatedAt, assignee?, attempt?, excerpt? }`.
- Risks are deterministic in this order: member risks in team member order for non-removed members (`member_error` for `spawnError`, else `lastError`, else `stopping`), then task risks in task order: `failed_task`, optional `auto_retry_pending` (when retry state exists), `review_changes_requested` for completed reviews with verdict `needs_revision` or `reject`, and `cancelled_task`. Team-level `team_halted` / `team_escalated` risks accompany the leading next action.
- `next` is guidance, not an action executor. Leading entries: team halted → `resume_team`; else runtime control status other than `running` → `resume_team`; escalated team → `owner_decision`. Then per task in team order: pending blocked → `wait` listing blockers; pending ready → `claim`; claimed/in-progress → `await_completion`; completed with revision verdict → `address_review`; failed → `review_failure`. With no tasks: `plan_tasks`. When every task is completed or cancelled: `close_out` targeting the team id.
- `counts`: `{ tasksTotal, pending, claimed, inProgress, completed, failed, cancelled, blocked, ready, members, activeMembers, notes, decisions, artifacts }`; active members exclude `removed`. `workspace`: `{ available: true, notes, decisions, artifacts, workspaceRevision, artifactsRevision }` (zeros for an untouched team; an unavailable/corrupt workspace fails the read closed rather than reporting zeros).
## Replay

`buildReplay(stateRoot, teamId, options)` returns one paginated, filtered view. `exportReplay(stateRoot, teamId, format, options)` serializes the complete filtered timeline (ignoring page slicing). Options: `{ kinds?, from?, to?, taskId?, member?, q?, limit?, offset?, now?, actor?, tracesDir? }`.

Result shape:

```
{ schema: 'agent-teams-replay', version: 1, teamId, teamName, lifecycleState, readOnly,
  generatedAt, filters, total, offset, limit, hasMore, events, counts, diagnostics }
```

Each event is `{ id, at, kind, action, summary, member?, taskId?, attempt?, data }` where `kind` is one of `task`, `attempt`, `decision`, `lifecycle`, `message`, `trace`. `member` is a display/alias label, `attempt` is a numeric attempt index where present, and `data` is the machine-readable payload. Attempt capability tokens (`task.attemptId`) and handoff ids are never emitted; where correlation is useful, `data.attemptRef = sha256(UTF-8 attemptId).slice(0, 12)` is derived and the raw token is omitted.

### Sources and masking

| Kind | Source and emitted events |
| --- | --- |
| `task` | Projected from the current team tasks: `task:<id>:created` at `createdAt` (`task.created`), and `task:<id>:status` at `updatedAt` (`task.<status>`). The status event carries member=assignee, taskId, optional numeric attempt, redacted/truncated subject (200), dependencies, status, assignee, attempt number, verdict, findings count, reviewed task id, retry state and a redacted output excerpt (max 300). Only current task state exists; intermediate status transitions are not reconstructed. |
| `attempt` | Emitted alongside a task projection whenever an attempt number or raw `attemptId` is present: id `attempt:<id>:<attemptNumber>` (or `:0` when unnumbered), action `attempt.recorded`, summary naming the attempt number and task status, member=assignee, taskId, numeric attempt, and data `{ taskId, attempt, status, updatedAt, attemptRef?, assignee?, verdict?, retryCount?, reassigning? }`. Raw `attemptId`/`handoffId` are never included. |
| `decision` | Final workspace decision state: `decision:<id>:created` at `createdAt` (`decision.created`, member=author), plus one `decision:<id>:updated` at `updatedAt` when updated (action `decision.superseded` when superseded, else `decision.updated`; member=`decidedBy ?? author`). Intermediate edits are collapsed into final state/revision/status fields. |
| `lifecycle` | Lifecycle audit events from `readLifecycleAudit(canonicalRoot)` for this team only: id `lifecycle:<auditId>`, action `lifecycle.<action>` when the audit action matches `/^[A-Za-z][A-Za-z0-9_.-]{0,60}$/` else `lifecycle.event`, member=actor, data carries event id/action/actor/from/to/generation/details with strings redacted/truncated to 300. `diagnostics.lifecycleAudit = { available, events }`. |
| `message` | Regular `inbox/*.jsonl` files directly under the live/archived/trash team directory, sorted by file name: id `message:<fileName>:<messageId>`, at `ts`, action `message.sent`, member=from, taskId when present. Summary `Message from <from> to <to>: <excerpt>` uses the content whitespace-collapsed, redacted and truncated to 240 characters (`(empty)` when blank). Data has redacted messageId, from, to, booleans delivered/read/discarded, and optional taskId/sourceTaskId/requestId. Message `attemptId` is ignored and never emitted. |
| `trace` | Shared `TraceStore` rooted at `tracesDir` resolved against the canonical root, default `<canonicalRoot>/traces`, queried with `teamId` and the `from`/`to` window. Event id `trace:<seq padded to 12>`, at record time, action `trace.<kind>`, member=memberId, taskId, attemptRef derived from raw trace attemptId. Data includes traceSeq, traceKind, status and present optional fields (memberId, taskId, attemptRef, requestId, spanId, parentSpanId, model, provider, toolName, approvalId, decision, errorCode, taskAction, state, durationMs, retryIndex, redacted metadata). Summary begins `Trace <kind> event (<status>)` and appends kind-specific key=value details and duration. |

All text copied from user-controlled data is re-redacted at projection time, including inbox content/ids/fields, task output/subjects/retry reasons, decision titles, lifecycle details, trace metadata keys/values and commit messages. Event summaries are assembled from bounded/redacted pieces only.

### Fail-closed diagnostics for optional sources

- Traces: the trace directory is inspected with `lstat` before reading. Missing directory → `diagnostics.trace = { available: false, recordsRead: 0, truncated: false, reason: 'trace directory does not exist' }` with no warning. A symlink is refused (`reason: 'traces path is a symbolic link; refusing to read it'`), a non-directory is refused (`reason: 'traces path is not a directory'`); both add a warning `Trace source unavailable: <reason>`. Pages of 1,000 records are followed via `nextCursor` up to a hard cap of 3,000 trace events; if more remain, `trace.truncated = true` and a warning says `Trace replay stopped at the cap of 3000 trace events; narrow the from/to window for a complete view.` `trace.diagnostics` is the last `TraceStore` page diagnostics (segments/lines scanned, corrupt/oversize/out-of-order counters). A `TraceStore` query error is caught: `available` reflects whether anything was collected, `reason = 'trace query failed: <message>'`, and a warning is recorded. Replay never creates or repairs the traces directory.
- Inbox: only regular `.jsonl` files are read. Up to 200 files and at most 4 MiB per file. Extra files, symlinks, non-regular files, oversized or unreadable files are not read and increment `skippedFiles`; oversize/extra files add warnings naming the limits. Blank lines are ignored. Lines that are not JSON objects with valid message id/from/to/content strings and finite non-negative numeric ts are skipped and counted in `malformed`; a warning reports the count. Collection stops at 2,000 messages across files with `truncated: true` and a warning. A missing inbox directory reports `available: false`; an existing regular inbox reports files/messages diagnostics.
- Lifecycle audit read failures are caught into `available: false` plus a warning. A corrupt/invalid workspace fails replay closed with `corrupt_store`; lifecycle read-only states still permit replay. Warnings are collected in `diagnostics.warnings`.

### Filters, ordering and paging

- `kinds`: array of canonical kind names in order `task, attempt, decision, lifecycle, message, trace`; unknown values are `invalid_request`. The core accepts an empty array (matches nothing); the route refuses an empty `kinds` list.
- `from`/`to`: inclusive epoch-millisecond bounds, finite non-negative numbers with `from <= to`, applied to event timestamp `at`. Routes also accept ISO 8601 date-time text and convert it to epoch milliseconds.
- `taskId`: exact match on `event.taskId`. `member`: case-sensitive match against event member or actor-like fields (`event.member`, `data.from`, `to`, `author`, `decidedBy`, `lastEditedBy`, `actor`, `assignee`, `memberId`), expanded through the team's member name↔id aliases so either label finds the same person.
- `q`: at most 200 characters and 12 whitespace-separated tokens (case-insensitive); every token must occur in `summary + '\n' + JSON.stringify(data)`. Exceeding length/token caps is `limit_exceeded` (400). `taskId`/`member` longer than 64 characters exceed the core string limit (`limit_exceeded`).
- Matching events are sorted by `at` ascending, then kind rank (`task` < `attempt` < `decision` < `lifecycle` < `message` < `trace`), then event id ascending. `total` and `counts` describe the complete filtered match set (`counts` has one key per event kind). `limit` defaults to 100 and must be an integer 1..500; `offset` is a non-negative integer. `events` is `filtered.slice(offset, offset + limit)` and `hasMore = offset + page.length < total`.
- `diagnostics` is `{ trace: { available, recordsRead, truncated, corruptLines?, diagnostics?, reason? }, messages: { available, filesRead, malformed, truncated, skippedFiles }, workspace: { available: true }, lifecycleAudit: { available, events }, warnings }`. Collection diagnostics describe the scanned sources before in-memory filters/page slicing; `filters` echoes normalized filters.

### Exports

`exportReplay(stateRoot, teamId, format = 'json', options)` returns `{ format, fileName: 'agent-teams-replay-<teamId><ext>', mediaType, content, eventCount, totalMatched, truncated, generatedAt, teamId, lifecycleState, filters }`. It applies the same validation/filters/sorting; it ignores page `limit`/`offset` for slicing. At most 5,000 events are exported (`maxReplayExportEvents`); `truncated` is true when the filtered match set exceeds 5,000 or trace collection was truncated, and `eventCount` is the emitted count while `totalMatched` is the full filtered count.

| Format | Media type / file name | Content |
| --- | --- | --- |
| `json` | `application/json; charset=utf-8`, `.json` | Pretty-printed (2-space) object `{ schema: 'agent-teams-replay-export', version: 1, teamId, teamName, lifecycleState, readOnly, generatedAt, filters, totalMatched, eventCount, truncated, events, diagnostics }`, trailing newline. |
| `jsonl` | `application/x-ndjson; charset=utf-8`, `.jsonl` | One compact JSON event per line, trailing newline; empty string when there are zero events. |
| `markdown` | `text/markdown; charset=utf-8`, `.md` | Header `# AgentTeams replay — <teamName> (<teamId>)`, blank line, bullets Generated / Lifecycle (`(read-only)` when applicable) / `Events: N of M matched` plus truncation note / Kinds (`all` or comma list) / From & To / Task, Member, Query, blank line, `## Timeline`, blank line, then either `_No events matched the filters._` or timeline lines `- <ISO> — **<kind>** \`<action>\` — <summary>` with optional suffix `_(member ...; task ...; attempt N)_` containing only present fields, trailing newline. |

An unknown format is `invalid_request`. JSON/JSONL/Markdown content is generated from already-redacted event fields; no raw capability token or unredacted secret is added during export.
## Authenticated route adapters

`createSharedWorkspaceRoutes(deps)` returns seven `{ kind: 'exact', path, handler, auth: 'required' }` routes under prefix `/plugins/dsh-agent-teams/shared`. `registerSharedWorkspaceRoutes(host, deps)` registers them on an authenticated host and returns an idempotent disposer. Deps: `{ resolveTeamTarget(sessionId, teamId) => { workspace, stateRoot } | undefined | Promise<...>, now?: number | (() => number), actor?: string, warn?: (message) => void }`. `actor` defaults to `owner-route`; warning output is optional for the integrator and tests capture it.

| Route | Method(s) | Allowed query parameters / behavior |
| --- | --- | --- |
| `/workspace` | GET | Required `sessionId`, `teamId`; optional `type`, `q`, `tag`, `taskId`, `author`, `status`, `limit`, `offset`. Calls `searchWorkspace`; returns its search result (not raw notes arrays). |
| `/artifacts` | GET | Required `sessionId`, `teamId`; optional `kind`, `taskId`, `member`, `q`, `limit`, `offset`. Calls `listArtifacts`; returns the artifact-list result. |
| `/artifact` | GET | Required `sessionId`, `teamId`, `artifactId`; optional `download`. Default or `download=0|false` returns the flattened `ArtifactView` JSON. `download=1|true` returns raw verified bytes as an attachment. Any other download value is `invalid_request` with `{ field: 'download' }`. |
| `/artifact-preview` | GET | Required `sessionId`, `teamId`, `artifactId`; no other query parameters. Returns `{ teamId, lifecycleState, readOnly, artifact: summary, preview }`. |
| `/handoff` | GET | Required `sessionId`, `teamId` only. Returns `buildHandoffSummary`. |
| `/replay` | GET | Required `sessionId`, `teamId`; optional `format`, `kinds`, `from`, `to`, `taskId`, `member`, `q`, `limit`, `offset`. Omitted/`format=page` returns `buildReplay`. `format=json|jsonl|markdown` returns the `exportReplay` attachment; `limit`/`offset` are then refused. |
| `/actions` | POST only | No query string allowed. JSON body selects exactly one mutation action with an allowlisted field set. Returns the core mutation result as JSON. |

### Authentication and request validation

- The adapter relies on `authenticatedWebRoutes` for admission and additionally enforces fail-closed authorization inside each raw handler: an aborted request signal returns 401 `{ error: 'unauthorized', code: 'unauthorized' }`; any defined principal kind other than `owner` (for example `guest`, `member`, `service`) returns 403 `{ error: 'forbidden', code: 'forbidden' }`. An absent principal is the legacy owner peer. Wrapper-level gate rejections return 401/403, and a missing gate returns 503 `authentication unavailable`; those wrapper errors carry `error` only. Rejected requests never resolve the team target or create/read workspace files. JSON error responses carry `cache-control: no-store`.
- Query parsing uses a per-route allowlist: unknown keys → `unexpected query parameter: <key>`; repeated keys → `duplicate query parameter`; missing required keys → `missing required query parameter: <key>`; empty, control-containing or >256-character values → `invalid query parameter: <key>`. All are 400 `invalid_request` without `details`. GET routes reject other methods with 405 `{ error: 'method not allowed', code: 'method_not_allowed' }` and an `Allow` header; `/actions` only accepts POST.
- `/replay`: `format` must be `page`, `json`, `jsonl` or `markdown` (message `format must be one of page, json, jsonl, markdown`, `{ field: 'format' }`). Export with either `limit` or `offset` → `limit and offset are only supported when format is page (or omitted)`, `{ field: <first offending> }`. `kinds` is a comma-separated list of non-empty kind names; an empty list is `invalid_request` with message `kinds must be a comma-separated list of event kinds` (`{ field: 'kinds' }`); an unknown kind is `invalid_request` with `kinds contains an unknown replay event kind: <value>`. `from`/`to` accept epoch milliseconds or ISO 8601 (message `<field> must be epoch milliseconds or an ISO 8601 timestamp`, `{ field }`). Page `limit` must be an integer 1..500 (`limit must be an integer between 1 and 500`); malformed numeric text uses `limit must be a non-negative integer`; negative offset uses `offset must be a non-negative integer`.
- Target resolution: `resolveTeamTarget` errors are logged with `agent-teams: shared workspace target resolution failed: <message>` and return 500 `{ error: 'target resolution failed', code: 'internal_error' }`. An undefined target returns 404 `{ error: 'team not found for this session', code: 'team_not_found' }`. `teamId` is lowercased before resolution. Core `SharedWorkspaceError` maps to its status with `{ ...details, error: message, code }`; unexpected errors are logged with `agent-teams: shared workspace request failed: <message>` and return 500 `{ error: 'shared workspace request failed', code: 'internal_error' }`.
- `/artifact` download response: status 200, `content-type` = stored media type, `content-length`, `content-disposition: attachment; filename="<ASCII-safe fallback>"; filename*=UTF-8''<encoded name>`, `cache-control: private, no-store`, `x-content-type-options: nosniff`, `content-security-policy: default-src 'none'; sandbox`. The fallback replaces unsafe characters with `_` and defaults to `artifact`. Replay exports return their media type, content length, attachment disposition, `cache-control: private, no-store`, `x-content-type-options: nosniff` and `x-agent-teams-replay-events` / `x-agent-teams-replay-truncated` headers.

### Mutation actions

The body of `POST /actions` is JSON (`readJsonRequest`, maximum 2 MiB). Oversize returns 413 `{ error: 'request body is too large', code: 'invalid_request' }`; malformed JSON → 400 `invalid JSON`; any query string → 400 `POST /actions does not accept query parameters; send all fields in the JSON body`. `action` must be one of `note_add`, `note_edit`, `decision_add`, `decision_edit`, `artifact_add`. Unknown body keys → `unexpected request field for action <action>: <keys>` (`invalid_request`).

| Action | Required/allowed fields (besides `action`, `sessionId`, `teamId`) | Core call |
| --- | --- | --- |
| `note_add` | `title`, `body`; optional `tags`, `author`, `taskId` | `addNote` |
| `note_edit` | `noteId`, `expectedRevision`; optional `title`, `body`, `tags`, `author`, `taskId` | `editNote` |
| `decision_add` | `title`, `body`; optional `status`, `author`, `taskId`, `supersedes` | `addDecision` |
| `decision_edit` | `decisionId`, `expectedRevision`; optional `title`, `body`, `status`, `author`, `taskId` | `editDecision`; `supersedes` is not accepted on edit |
| `artifact_add` | `title`, `kind`; optional `mediaType`, `content`, `contentBase64`, `commit`, `fileName`, `description`, `author`, `taskId`, `member` | `addArtifact` |

`sessionId` must be a non-empty string of raw length ≤256 without control characters (`sessionId is required and must be a string of at most 256 characters without control characters`). `teamId` must be a non-empty string ≤64 characters without controls after trimming (`teamId is required and must be a non-empty string of at most 64 characters`). For edit actions, a missing or non-string id is `invalid_request` `noteId is required and must be a string` / `decisionId is required and must be a string`. Stale revisions return 409 `revision_conflict` with top-level `noteId`/`decisionId`, `expectedRevision`, `currentRevision`; read-only archived/trash teams return 409 `team_read_only`. Successful action responses are HTTP 200 JSON with `cache-control: no-store`, carrying `teamId`, `lifecycleState: 'live'`, `readOnly: false`, the revision and the resulting entity (artifact_add also returns `duplicate`).

## Limits reference

`SHARED_LIMITS` (characters are counted as Unicode code points unless a rule states otherwise):

| Limit | Value |
| --- | --- |
| `maxNoteTitleChars` / `maxDecisionTitleChars` / `maxArtifactTitleChars` | 200 |
| `maxNoteBodyChars` | 16,000 |
| `maxDecisionBodyChars` | 8,000 |
| `maxArtifactDescriptionChars` | 1,000 |
| `maxArtifactFileNameChars` | 120 |
| `maxNoteTags` / `maxTagChars` | 16 / 40 |
| `maxAuthorChars` | 64 |
| `maxNoteHistory` | 5 previous versions |
| `maxNotesPerTeam` / `maxDecisionsPerTeam` / `maxArtifactsPerTeam` | 200 each |
| `maxArtifactTextBytes` | 524,288 |
| `maxArtifactBinaryBytes` | 1,048,576 |
| `maxArtifactPreviewChars` | 2,000 |
| `maxImagePreviewBytes` | 98,304 |
| `maxWorkspaceJsonBytes` | 4,194,304 (4 MiB) |
| `maxArtifactsJsonBytes` | 1,048,576 (1 MiB) |
| `maxWorkspaceTotalBytes` | 16,777,216 (16 MiB) |
| `maxSearchQueryChars` / `maxSearchTokens` / `maxSnippetChars` | 200 / 12 / 200 |
| `maxHandoffExcerptChars` | 400 |
| `maxReplayQueryChars` | 200 |
| `defaultReplayPageLimit` / `maxReplayPageLimit` | 100 / 500 |
| `maxReplayTraceEvents` | 3,000 |
| `maxReplayMessages` / `maxReplayInboxFiles` / `maxReplayInboxFileBytes` | 2,000 / 200 / 4,194,304 |
| `maxReplayExportEvents` | 5,000 |
| `maxReplayMessageExcerptChars` / `maxReplayOutputExcerptChars` | 240 / 300 |

## Verification

Commands run from the repository root for this scope:

| Command | Result |
| --- | --- |
| `npx tsc -p tsconfig.json` | exit 0; emits `lib/shared-workspace.js`, `lib/shared-workspace-routes.js` and their declaration files. |
| `node --test scripts/shared-workspace.test.mjs` | exit 0; 24 tests, 24 pass, 0 fail, 0 skipped (~9.8 s on this machine). |

The 24 regression tests cover:

- Constants, ID shapes, safe media types and deterministic redaction of secret assignments/key material.
- Notes: redaction, revision conflicts, capped history, task/member/author validation.
- Decisions: status transitions, accepted supersede chain, edit conflicts, validation, and immutable superseded history with derived-only terminal status.
- Workspace search: weighted ranking, all-token matching, note/decision filters, pagination and invalid input.
- Artifacts: redacted digested deduplicated text reports and commit descriptors; list metadata and safe download headers; image/PDF magic checks, binary integrity and bounded previews.
- Caps: 200 notes/decisions/artifacts, 4 MiB workspace index, 1 MiB artifacts index and 16 MiB total budget fail closed without partial writes.
- Store integrity: tampered/missing blobs, corrupt indexes and symlinked storage.
- Handoff: done/open/risks ordering, deterministic next actions, redacted excerpts, halted/paused/escalated state and empty/closed teams.
- Lifecycle: archived and trashed teams readable but read-only; restore re-enables writes; purged teams report `team_purged`.
- Replay: chronological merge of tasks/attempts/decisions/inbox/traces with secret and capability redaction; filters, windows, aliases, tokens, paging; validation errors; JSON/JSONL/Markdown exports; missing/symlinked/unreadable/foreign sources fail closed with diagnostics.
- Routes: registration behind `authenticatedWebRoutes`, fail-closed auth and raw guest/aborted-peer defenses; authenticated notes/decisions/artifacts action flow persisted and redacted on disk; action payload/query validation; reads for search/artifacts/downloads/handoff/lifecycle errors; replay pages, filters and verified export downloads.

Residual limits: verification is against the compiled modules in temporary local workspaces with synthetic HTTP peers/gates, teams, inbox and trace records. It does not demonstrate real desktop harness registration, a real authenticated remote client, a real provider/model, OS-level cross-process locking, Windows crash/power-loss durability or release packaging. Those require host integration and real-host/desktop verification outside this module's scope.
