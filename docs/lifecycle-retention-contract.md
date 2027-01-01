# AgentTeams v0.5.0 lifecycle, trash, purge and retention contract

Status: implemented and verified for task t1 (backend runtime core). Scope is the storage core `src/team-lifecycle.ts` (compiled to `lib/team-lifecycle.js`) and its authenticated HTTP adapter `src/lifecycle-routes.ts` (compiled to `lib/lifecycle-routes.js`), with regression tests in `scripts/team-lifecycle.test.mjs`. There are no edits to `src/index.ts`, `src/tools.ts`, `src/capabilities.ts` or client/UI code: the backend owner must wire the route factory and any agent tools using the contract below.

Evidence classification: all automated tests use real local filesystem fixtures in canonical temporary workspaces, real AES-free JSON/JSONL files, real lock/rename semantics of this machine, plus injected clock, injected io failures and a synthetic host-activity hook. They do not prove a running desktop profile, a real runtime session or an OS crash. Live runtime activity is only known when the host supplies `isTeamActive`; without it the core enforces the on-disk quiescence rules and fails closed on unsafe storage. See Verification.

## 1. Storage layout and state model

| State | Location under the state root (normally `<workspace>/.agent-teams`) | Meaning |
| --- | --- | --- |
| live | `<stateRoot>/<teamId>/` | Normal working team, unchanged format. |
| archived | `<stateRoot>/archive/<teamId>/` | Existing archive location (delegates to `archiveTeamDir` in state.ts). Recoverable. |
| trash | `<stateRoot>/.lifecycle/trash/<teamId>/` | Hidden recoverable holding area. Retention applies only here. |
| purging | `<stateRoot>/.lifecycle/purging/<teamId>.g<generation>.<uuid>/` | Durable staging for a purge in progress; visible as `state: purging` and blocked from other mutations until recovery finishes. |
| purged | no team directory | Data is gone; optional redacted tombstone stays in the lifecycle index. |

Lifecycle metadata lives in the hidden directory `<stateRoot>/.lifecycle/`: `records.json` (versioned index: per-team state, pin, timestamps, preview/pending-purge journal, monotonic `generations`, bounded `tombstones`, workspace retention setting) and `audit.jsonl` (append-only lifecycle audit). Existing scanners that ignore dot directories keep working; archived teams stay where existing archive readers already look. All index writes use `atomicWriteText` (temp + fsync + rename) under a process-local team lock. The lifecycle lock key is `team:<resolved stateRoot>:<teamId>` so it matches the existing runtime team lock shape; index mutations additionally use `lifecycle-index:<canonicalRoot>`. These are in-process locks, not cross-process file locks; multi-process writers are outside this module and must be serialized by the host.

Paths are always resolved from the canonical real state root. Team ids must pass `sanitizeKey`, be at most 64 chars, and must not be reserved (`archive`, `archive` children, `traces`, `worktrees`, `insights`, `security-secrets`, `trash`, `purging`, `.lifecycle`). Names are bounded to 120 chars, trash reasons to 200 chars. Every contained path is checked with `realpath`/`lstat` containment: symlinked or junctioned `.lifecycle`, `archive`, `trash`, `purging`, team directories or entries cause a typed `unsafe_path` (HTTP 409) refusal instead of following links outside the root. Purge additionally refuses any symlink, junction or special entry inside the tree at preview and again at confirm.

## 2. Hiding is not deletion: operation semantics

| Operation | Filesystem effect | History/data effect |
| --- | --- | --- |
| `renameTeam` | Rewrites only `team.json.name` (id, directory, inbox, history untouched). Idempotent; audited `rename`. | Nothing deleted. Same team keeps its id and data. |
| `setTeamPinned(true/false)` | Updates only lifecycle metadata. Idempotent; audited `pin`/`unpin`. Pin protects a trashed team from retention, nothing else. | Nothing deleted. |
| `archiveTeam` | Moves the whole directory to `archive/<teamId>`; preserves every file. | Hiding from active work only. Still fully recoverable with `restoreTeam`; not eligible for purge. |
| `trashTeam(reason?)` | Moves the whole directory to `.lifecycle/trash/<teamId>` and records `trashedAt`, optional `trashReason`, `trashOrigin`. | Hiding with a retention clock. Nothing deleted; `restoreTeam` moves it back to live (or archived with `{to:"archived"}`) with history intact. |
| `restoreTeam` | Moves archived or trashed team back to live by default (option `to:"archived"` from trash). Refuses if the destination already holds a copy of the id. | Nothing deleted. |
| `previewPurge` | Read-only scan; stores a hashed preview grant in metadata and appends audit `purge_preview` for eligible teams. | Nothing deleted yet. |
| `confirmPurge` | Moves the trash directory to purge staging, journals it, deletes the staged tree, finalizes tombstone/generation/audit. | Destructive: deletes team.json (tasks, definition, history), all inbox messages and every other file. See policies for what survives. |

Rename, pin, archive, trash and restore are metadata/moves and never rewrite inbox or history contents. Tests compare file bytes before/after for history-preserving paths.

### Activity protection (never purge or move an active/running/in-use team)

`inspectTeamActivity(team, stateRoot, options)` reports `active` and human-readable `reasons`. It is active when any of these hold:
- the host `options.isTeamActive(teamId, stateRoot)` hook returns true (`runtime:live`; a throwing hook fails closed as `in_use_or_locked`);
- a non-removed member has `status === "working"` (`member:working:<name>`);
- a task is `claimed` or `in_progress`, or is `pending` while the team phase is not `staged` (`task:<id>:<status>`);
- `runtimeControl.status` exists and is not `running` (`runtime-control:<status>`; an existing control that is stopped/paused/blocked counts as in use).

Archive, trash, purge preview, purge confirm and retention skip/refusal all apply this check. Live or archived teams are never purge-eligible (`not_in_trash`); a team in purge staging reports `active:true` with `purge:pending` and only recovery may finalize it.

## 3. Permanent purge contract (preview, then explicit confirmation)

1. `previewPurge(stateRoot, teamId, policy?, options?)` requires the team to be in trash and quiescent. Otherwise it returns `{ok:true, eligible:false, refusal:{code,message,reasons?}}`: `not_in_trash` for live/archived, `team_active` for active trash. Previewing an active trash team clears any previously stored preview. A pending purge throws `illegal_state` (`purge_in_progress`) and must be recovered, not re-previewed. Unsafe content throws `unsafe_path` and clears any prior preview.
2. An eligible preview scans the tree and returns content counts (`files`, `directories`, `bytes`, `inboxFiles`, task totals by status, member totals active/removed), a bounded list of `paths` with `{path, relativePath, kind, bytes}`, `pathsTruncated`, `pathsTotalEntries` (true total before the preview list cap), `rootPath`, template/trash timestamps, `policy`, `effects`, `token`, `expiresAt`. `effects` explicitly states `hidingOnly:false`, `removesHistory:true`, `deletesData:true`, whether the template reference/tombstone/audit are kept, and a plain-language note. The preview list is capped by `maxPreviewEntries` (default 500); the scan is capped by `maxScanEntries` (default 100000). Exceeding the hard scan cap throws `too_large` (422) for eligible purges; when a scan stops at the cap, counts are lower bounds and `truncated` is surfaced on retention candidates / storage entries.
3. The raw token (32 random bytes, base64url) is returned only to the caller; the index stores only its SHA-256 hash. The grant is bound to the exact tree fingerprint, the normalized purge policy, the preview actor and an expiry of 10 minutes (`PURGE_PREVIEW_TTL_MS`). A new preview supersedes the old token.
4. `confirmPurge(stateRoot, teamId, {token, confirm:true}, options?)` requires `confirm === true` (otherwise `confirmation_required`, HTTP 400), a valid token string and, under the team lock, exactly that stored preview. It revalidates: team is still in trash (`stale_preview` if moved away), not expired (`preview_expired`, clears grant), tree unchanged (`fingerprint` mismatch gives `stale_preview`, clears grant), no symlinks/special entries (`unsafe_path`, clears grant), still quiescent (`team_active`; preview is kept but confirm still refuses), token matches (`invalid_confirmation`). Missing preview gives `preview_required`. Changing the policy requires a new preview because the policy is fixed at preview time.
5. On success it computes the next monotonic generation, creates staging under `.lifecycle/purging/`, renames the trash directory there, then atomically journals `state:"purging"` with `PendingPurgeState` (token hash, staging name, generation, counts, policy, templateId, reason, actor). If the rename fails nothing changed. If journaling fails it rolls the directory back and rethrows `io_error`; if rollback also fails it reports `partial_failure` (500) and recovery can finish from the staging residue. The team is still fully present until deletion completes.
6. Deletion is a safe recursive unlink/rmdir walk that never follows links (`removeTree`). Interruptions, an error, or even a `removeTree` that silently leaves files behind yield `purge_incomplete` (HTTP 500) with `details: {teamId, recoverable:true, stagingPath, generation, cause?}`. The data stays in staging and the journal stays `purging`. It is never reported as success early.
7. Finalization removes residual staging if any, then applies audit policy, drops the active `teams[teamId]` record, advances and retains `generations[teamId]` (ids are never reused silently), and appends the optional tombstone. Failure to finalize the index after data removal also reports `purge_incomplete` (recoverable) and is retried by recovery. Audit `purge` is appended last when retained, with actor, generation, bytes/files/directories, reason and kept-artifact flags.
8. Result `PurgeResult`: `{ok:true, action:"purge", teamId, alreadyPurged, resumed, purgedAt, generation, bytesFreed, files, directories, reason, templateId?, tombstone?, auditPurged}`. A replay of the same token after completion returns `alreadyPurged:true` with the original receipt (including while a matching tombstone with `receiptHash` remains in the bounded index) and deletes nothing again. Concurrent confirms serialize on the team lock: one deletes, the others resume/replay the same receipt exactly once. A different token while purging is `invalid_confirmation`.

### Purge policy and what survives

`PurgePolicy` fields (all optional as input, strict: unknown keys, wrong types, null/array/non-object throw `invalid_options`; defaults are also the preview-confirm defaults):

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `keepTombstone` | boolean | `true` | Keep a redacted tombstone receipt. `false` leaves no tombstone. |
| `keepTemplate` | boolean | `true` | Record the template reference (`templateId` from the team profile/template metadata) in the tombstone and result. A template is a reusable definition and never contains this team history; shared template storage is not this team directory and is not touched by team purge. With `keepTombstone:false` there is nowhere to keep the reference. |
| `auditPolicy` | `"retain"` or `"purge"` | `"retain"` | `retain`: per-team lifecycle audit events stay and a final `purge` event is appended. `purge`: an explicit opt-in that removes every lifecycle audit event whose `teamId` is this team (history of this team in audit.jsonl, including its purge) and appends no purge event; result `auditPurged:true`. Other teams audit events, workspace events such as `retention_policy` (`teamId:"*workspace*"`) and lifecycle metadata for other teams are unaffected. |

Always deleted by purge: the team directory and everything in it, including `team.json` (definition, tasks, statuses, history), inbox files/messages and any other files in the team tree. Deleting the team never deletes templates, other teams, workspace shared directories or the trash of other teams. `trashReason` is free text supplied at trash time and is recorded in trash metadata and the `trash` audit event; it is not copied to the tombstone (`tombstone.reason` is the bounded purge reason enum `explicit` or `retention`). `tombstone.receiptHash` is the SHA-256 hash of the confirming token, stored to support idempotent replay. Test assertions confirm no names/messages/markers from team data appear in tombstones or retention metadata.

Tombstones are bounded to `MAX_TOMBSTONES = 500` entries globally in the index; on overflow the oldest entries are removed after append. Tombstones are redacted receipts `{teamId, generation, purgedAt, reason, bytes, files, directories, templateId?, receiptHash?}`. `generations` is kept per id so a later team reusing the same id gets a new generation; an old purge token cannot authorize a purge of new data.

### Failure recovery

A durable journal (`records.json` -> `teams[teamId].purge`) is the recovery source of truth, not directory appearance alone. `resumePurge(stateRoot, teamId)` resumes one journalled purge under its lock. `recoverPendingPurges(stateRoot)` scans all records with `state:"purging"` and a pending journal, verifies the staging name matches `<teamId>.g<generation>.<random>` and is a real directory contained in `.lifecycle/purging` (never follows a link), then completes deletion and finalization. It is idempotent; on a missing state root it returns `{ok:true, completed:0, failed:0, results:[]}` without creating files. Per-team failures are isolated: corrupt/unsafe staging references fail closed as `failed` with a typed `code`, are reported in `results`, do not block other teams, and are retried after repair. `recoverPendingPurges` is the background-recovery entry point the runtime should call on startup/periodically; no timer is started inside this module. `getStorageDashboard` lists unreferenced purge residue as an orphan kind for diagnosis; it never deletes anything.

## 4. Retention policy and scheduled candidates

- Presets are `[7, 30, 90]` days; custom values are integers from 1 through 3650 (`RETENTION_DEFAULT_DAYS=30`, `RETENTION_MIN_DAYS=1`, `RETENTION_MAX_DAYS=3650`, `DAY_MS=86400000`). Invalid numbers throw `invalid_retention_days` (400). Unconfigured policy reads as 30 days with `configured:false`. `setRetentionPolicy(stateRoot, days, options)` persists the workspace setting and audits `retention_policy` with `teamId:"*workspace*"`; reading it returns presets/bounds metadata.
- Retention applies only to directories actually present in `.lifecycle/trash`. Archived and live teams are never candidates. Pinned trash teams are always protected (`skipped.pinned`). Active/in-use trash anomalies are protected (`skipped.active`). Age is measured from the recorded `trashedAt` (`trashedAtSource:"record"`), falling back to the directory `mtimeMs` (`"mtime"`) if a trash directory has no record. Age `>= retentionDays` makes an unpinned, quiescent team a candidate; younger teams are counted in `skipped.notExpired`.
- `selectRetentionCandidates(stateRoot, {retentionDays?, now?}, options?)` and `previewRetention` are pure/read-only and return `RetentionSelection`: `{retentionDays, retentionMs, now, cutoff, configured, candidates:[{teamId,name,trashedAt,trashedAtSource,ageMs,ageDays,bytes,files,directories,templateId?,truncated}], skipped:{pinned:[ids], active:[ids], notExpired:number}, trashTeams, totalBytes, totalFiles}`. A per-call `retentionDays` overrides the stored setting for that selection only. No preview tokens are created and nothing is mutated.
- `runRetention(stateRoot, {dryRun?, confirm?, retentionDays?, policy?, now?}, options?)` is dry-run by default (`dryRun !== false`); dry-run returns counts with `results:[]` and purges nothing. Applying requires both `dryRun:false` and `confirm:true`; otherwise it throws `confirmation_required` (HTTP 400) with numeric details `{retentionDays, candidates}`. Apply iterates the selected candidates, doing the same preview + confirm purge as manual purge with reason `retention`, honoring `policy` defaults. It continues past per-item failures: results list each `{teamId, status:"purged"|"skipped"|"failed", bytesFreed?, generation?, code?, error?}`; `ok` is true only when `failed === 0`; `purged`, `failed`, `skipped`, `bytesFreed` are totals. A failed item stays recoverable through `recoverPendingPurges`. Default actor for retention is `retention` when `options.actor` is absent. `skipped` totals count pinned + active arrays (and any item that became ineligible at execution time).
- A scheduler/caller decides when to call `runRetention` or `recoverPendingPurges`; this task does not register a background timer or scheduled task.

## 5. Storage dashboard

`getStorageDashboard(stateRoot, options?)` is read-only and never creates the state root. It returns `{stateRoot, exists, generatedAt, retention:{retentionDays, configured, updatedAt?}, totals, teams, orphans, shared}`. `teams` lists live, archived, trashed and journalled purging teams with `StorageUsage` (`bytes, files, directories, truncated`), location/relativePath, state, pin/active facts, generation, optional templateId/archive/trash timestamps/purgeAfterAt, and `renameable` (true for live/archived, false for trash/purging). `orphans` reports unreferenced directories/files, unsafe symlinks, unreferenced purge residue and dangling lifecycle records with kind, relativePath, reason and optional teamId; they are reported, not modified. `shared` reports known shared entries (`traces`, `worktrees`, `insights`, `security-secrets`) separately. `totals` sums `bytes/files/directories` over teams + orphans + shared, carries counts by state (`teams, liveTeams, archivedTeams, trashTeams, purgingTeams, pinnedTeams, orphans, truncated`) and a separate `metadataBytes` for `records.json` + `audit.jsonl` that is not double-counted in storage totals.

## 6. Core API summary (`src/team-lifecycle.ts`)

Exports: `renameTeam`, `setTeamPinned`, `archiveTeam`, `trashTeam`, `restoreTeam`, `getTeamLifecycle`, `locateLifecycleTeam`, `inspectTeamActivity`, `getRetentionPolicy`, `setRetentionPolicy`, `selectRetentionCandidates`, `previewRetention`, `runRetention`, `previewPurge`, `confirmPurge`, `resumePurge`, `recoverPendingPurges`, `getStorageDashboard`, `readLifecycleAudit`, plus constants/types/`LifecycleError`. All mutating functions take optional `LifecycleOptions {now?, actor?, isTeamActive?, io?, maxScanEntries?, maxPreviewEntries?}`. `LifecycleError` has `code`, HTTP-ready `status` and optional safe `details`; statuses: 400 invalid_request/invalid_team_id/invalid_name/invalid_retention_days/invalid_options/confirmation_required; 404 team_not_found; 409 conflict/team_active/in_use_or_locked/illegal_state/invalid_confirmation/preview_required/preview_expired/stale_preview/unsafe_path; 422 too_large; 500 index_corrupt/team_state_invalid/purge_incomplete/partial_failure/io_error. Audit events are `{id, at, action, teamId, actor?, from?, to?, generation?, details?}`; details only flat string/number/boolean values. `readLifecycleAudit` returns parsed events (skipping malformed lines) or `[]` when no audit file exists.

## 7. HTTP route factory contract (`src/lifecycle-routes.ts`)

The adapter is ready for the backend to register; it deliberately does not import the plugin server or register itself. Exports: `LIFECYCLE_ROUTE_PREFIX = "/plugins/dsh-agent-teams/lifecycle"`, path constants `/team`, `/storage`, `/retention`, `/actions`, `createLifecycleTeamRoute`, `createLifecycleStorageRoute`, `createLifecycleRetentionRoute`, `createLifecycleActionsRoute`, `createLifecycleRoutes(deps)` (returns registrations `{kind:"exact", path, handler}`) and `registerLifecycleRoutes(host, deps)` (calls `host.register(route)` for each and returns a dispose function calling every disposer).

```ts
import { authenticatedWebRoutes } from "./web-routes.ts"
import { registerLifecycleRoutes } from "./lifecycle-routes.ts"

// Inside backend wiring (not part of this task): host is the plugin HTTP server
// and gate returns the rejection/owner principal for an admitted owner request.
const lifecycleHost = authenticatedWebRoutes(host, () => ownerGate)
const disposeLifecycle = registerLifecycleRoutes(lifecycleHost, {
  resolveTeamTarget: async (sessionId, teamId) => resolveOwnedTeamTarget(sessionId, teamId),
  resolveWorkspace: async (sessionId) => resolveOwnedWorkspace(sessionId),
  isTeamActive: (teamId, stateRoot) => runtimeHasLiveTeam(teamId, stateRoot),
  warn: (message) => logger.warn(message),
})
```

`LifecycleRouteDeps`: `resolveTeamTarget(sessionId, teamId): Promise<{workspace,stateRoot}|undefined>` (required; must resolve only teams the captain session owns and must cover live, archived, trash, pending-purge journal and tombstone-only teams for replay), `resolveWorkspace?(sessionId): Promise<target|undefined>` (needed for `/storage` and workspace-level retention/actions), optional `isTeamActive(teamId,stateRoot)`, `now?: number | (()=>number)` (injectable clock/tests), `actor?: string` (audit label; default `owner-route`), and `warn(message)` for unknown failures. `stateRoot` must be the absolute AgentTeams state directory. The host must be wrapped by `authenticatedWebRoutes` so every route is registered with `auth:"required"`: the handlers additionally reject an aborted peer with 401 `{error:"unauthorized",code:"unauthorized"}` and a defined non-owner principal with 403 `{error:"forbidden",code:"forbidden"}` as defense in depth, but rely on the authenticated wrapper/gate to reject unauthenticated requests (missing auth, guest, unadmitted/disposed gate 503) before reaching them. `registerLifecycleRoutes` itself never weakens authentication.

Responses are JSON with `content-type: application/json; charset=utf-8` and `cache-control: no-store`. Unknown errors are logged via `deps.warn("agent-teams: lifecycle request failed: ...")` and returned as generic 500 `{error:"lifecycle request failed",code:"internal_error"}`; typed `LifecycleError` responses are `{...details, error: message, code}` with its status. Wrong methods return 405 with `Allow` and `{error:"method not allowed",code:"method_not_allowed"}`. Query keys are validated (no unexpected/duplicate/empty/control or >256 strings); POST bodies must be a JSON object (max 64 KiB; larger is 413 from `readJsonRequest`), unexpected body keys are rejected with 400, and POST `/actions` must not carry a query string.

| Route | Method | Query / body | Result |
| --- | --- | --- | --- |
| `/team` | GET | `sessionId`, `teamId` (lowercased/validated) | `{ok:true, generatedAt, workspace, team: TeamLifecycleView}` from `getTeamLifecycle`. Resolver returning undefined gives 404; resolver throwing warns and gives 500 generic. |
| `/storage` | GET | `sessionId` | `{...StorageDashboard, workspace, ok:true, generatedAt?}`. Requires `resolveWorkspace`; missing dependency is 500 `storage_unavailable`, missing target 404 `workspace_not_found`, throw warns and 500. |
| `/retention` | GET | `sessionId`, optional `teamId` | `{ok:true, generatedAt, workspace, policy, selection, retentionDays}`. Read-only dry run of `getRetentionPolicy` + `runRetention` with route actor. Without `teamId`, uses `resolveWorkspace(sessionId)` (missing target 404 `workspace_not_found`). |
| `/actions` | POST | `action` + allowed fields below | `{ok:true, action, ...}`; workspace-mutating actions require `resolveWorkspace`. |

POST `/actions` whitelist (any other field is 400 `invalid_request`):

| `action` | Extra fields | Behavior |
| --- | --- | --- |
| `rename` | `name:string` | `renameTeam(teamId,name)` → mutation result (`changed` etc.). |
| `pin`, `unpin` | none | `setTeamPinned(teamId,true/false)`. |
| `archive` | none | `archiveTeam(teamId)`. |
| `trash` | optional `reason:string` | `trashTeam(teamId,reason)`. |
| `restore` | none | `restoreTeam(teamId)` back to live. |
| `purge_preview` | optional `policy: PurgePolicyInput` object | `previewPurge(teamId,policy)`. Ineligible is a normal 200 with `eligible:false` and `refusal`; it is not an error. |
| `purge_confirm` | `token:string` (16..256 chars), optional boolean `confirm` | `confirmPurge(teamId,{token, confirm:true})` only when `confirm===true`; otherwise core throws `confirmation_required` 400. Wrong token → 409 `invalid_confirmation`, changed tree → 409 `stale_preview`, expired → 409 `preview_expired`. |
| `set_retention` | `retentionDays:number` | `setRetentionPolicy(retentionDays)`. |
| `run_retention` | optional `dryRun:boolean`, `confirm:boolean`, `retentionDays:number`, `policy:PurgePolicyInput` | `runRetention({...})`: dry-run unless `dryRun:false`, apply also needs `confirm:true`. |
| `recover_purges` | none | `recoverPendingPurges()`; no workspace/team target needed, returns `{ok, completed, failed, results}`. |

Team-scoped POST actions (`rename,pin,unpin,archive,trash,restore,purge_preview,purge_confirm`) call `resolveTeamTarget(sessionId, teamId)`; if it throws the adapter warns `agent-teams: lifecycle target resolution failed:` and responds 404 `team_not_found`; undefined target is 404 `team_not_found`. Workspace actions call `resolveWorkspace(sessionId)`; missing dependency → 500 `workspace_unavailable`, undefined/throwing → 404 `workspace_not_found`. `sessionId` must be a non-empty string; `teamId` is trimmed, lowercased and validated by the core. The adapter does not itself implement ownership: the injected resolvers are the authorization boundary for which teams/workspaces a captain session may manage.

## 8. Verification and residual limits

Commands (run from repository root on branch `fix/dsh-0.4.1-support`):

```
npx tsc -p tsconfig.json --noEmit        # whole-project typecheck; other teammates may have concurrent errors in unrelated files
npx tsc -p tsconfig.json                 # emits lib/team-lifecycle.js and lib/lifecycle-routes.js (and other lib files)
node --test --test-reporter=spec scripts/team-lifecycle.test.mjs   # 20 tests, exit 0
```

The suite covers rename/pin metadata-only and idempotency; archive/trash/restore active refusals and round trips; purge trash/quiescence/fresh-preview/token/expiry/fingerprint/confirm requirements; policy variants (explicit audit purge, no tombstone, no template reference, monotonic generations, replay and tombstone bound); retention validation, presets/custom, dry-run default, pin/active protection, confirmed apply and per-item failure continuing into recovery; rollback on move/journal failure; interrupted purge resume; corrupt staging fail-closed and repair; silent-incomplete removeTree; concurrent confirms; traversal/reserved/lookalike ids and symlink escapes; symlinked containers; scan/preview bounds; redacted bounded tombstones; dashboard with archives/trash/shared/orphans; route auth fail-closed; full route flow; route dependency error mapping. Tests never use real credentials, network or a real desktop profile.

Residual limits: (a) live runtime detection depends on the host-provided `isTeamActive` hook; core tests exercise it with a synthetic hook, and on-disk facts alone cannot detect an active turn whose state has not been persisted; the backend must wire a real runtime check before exposing mutations. (b) Locks are in-process; cross-process concurrency relies on the host single writer. (c) Background recovery is an exported function plus tests; no scheduler/timer is registered in this scope. (d) No central index/tools/capabilities/client wiring or desktop dogfood was done by t1. (e) Failure-injection tests simulate io errors rather than corrupting a real OS during writes.
