# Backend surfaces A — integration contract (AgentTeams v0.5.0)

This contract describes how the v0.5.0 backend modules are mounted by the installed plugin (`src/index.ts`) and registered as captain tools (`src/tools.ts`, `src/surface-tools.ts`). It does not change the v0.4.x captain/member tool names or the legacy routes. The engines themselves are specified in [lifecycle-retention-contract.md](lifecycle-retention-contract.md), [shared-workspace-replay-contract.md](shared-workspace-replay-contract.md), [templates-v2-contract.md](templates-v2-contract.md), [team-reports-contract.md](team-reports-contract.md), and [usage-forecast-preflight-contract.md](usage-forecast-preflight-contract.md).

## 1. Mounting and authentication

`registerWebSurface()` runs when the plugin is applied and again when the web-server or workspace service is (re)provided. It takes the raw host `webServer` and the host `workspaceRegistry`, then wraps the raw server once with `authenticatedWebRoutes(rawWebServer, () => ctx.get("connection"))`. Every new route is registered through that wrapped server inside `ctx.effect(...)`, so it is disposed with the plugin. If either host service is absent, no route is registered (fail closed).

What the wrapper enforces:

- Every registered route declares `auth: "required"`. On hosts that authenticate `auth: required` routes before dispatch (the current model), the host admits an owner `peer` or rejects the request. On older hosts that pass no `peer`, the wrapper asks `connection.requestRejection(req)` and fails closed with 503 when no authentication service exists.
- Each new handler also performs its own defense-in-depth check: an aborted `peer.signal` returns 401 `{error:"unauthorized",code:"unauthorized"}` and a defined non-owner `peer.principal.kind` returns 403 `{error:"forbidden",code:"forbidden"}`. When the wrapper rejects first, its envelope is the smaller `{error:"unauthorized"|"forbidden"}` without `code`; both paths were exercised.
- JSON responses carry `cache-control: no-store` and a JSON content type. Artifact and replay downloads override to `private, no-store` with `x-content-type-options: nosniff`; artifact downloads add a `content-disposition: attachment` header and the artifact content-security policy.
- Mutations are `POST` requests with a JSON object body only (bounded by `readJsonRequest`); they never take mutation fields from the URL query. Unexpected fields, wrong methods (405 + `Allow`), invalid bounds, malformed JSON and oversized bodies (413) are rejected before any state change.
- Unknown failures are logged with `ctx.logger.warn` and answered with a generic 500 `{error:"... failed",code:"internal_error"}`; internal paths and secrets are not returned.

### Workspace and ownership resolution used by the mounts

The new surfaces use owner-aware resolvers built inside `registerWebSurface`, not the legacy team lookup used by older routes:

- `resolveOwnerWorkspace(sessionId)` first asks the live agent registry for that session and derives the canonical workspace root from the live session header `cwd`. Otherwise it scans the host workspace registry entries whose `sessionIds` include that exact session id and derives the canonical workspace root from the entry path. The state root is `<workspace>/.agent-teams` (honouring the configured `stateDir`).
- `resolveOwnedSharedTarget(sessionId, teamId)` and the lifecycle resolver locate the team with `locateLifecycleTeam` across live, archived and trash state and require `team.captainSessionId === sessionId`. A team led by another session is treated as not found (404), not merely hidden.
- Reports and search resolve only the authenticated session workspace. Search additionally passes `ownerSessionId: captain.id` from tools and relies on the workspace selected by `sessionId` in HTTP; a foreign session with no workspace mapping gets 404.
- Lifecycle live-activity hook `lifecycleTeamActive(teamId, stateRoot)` checks the host agent registry: the captain and every non-removed member session id; any live agent with `status === "running"` marks the team in use (`runtime:live`). Durable activity (working members, claimed/in-progress or non-staged pending tasks, non-running runtime control) is still evaluated by the lifecycle engine itself.

**Recorded ownership boundary.** A team directory carries `captainSessionId`, so shared reads/mutations and lifecycle actions on a located team are strictly owner-checked. A completed tombstone or an interrupted purge journal does not carry captain metadata. To keep purge replay and crash recovery usable, a lifecycle request for a team that is located nowhere (already purged or pending purging) falls back to the authenticated owner workspace for that `sessionId`. Permanent purge still requires the original short-lived, hashed, single-tree-bound preview token (or an existing pending purge journal for `recover_purges`). This is an authenticated-owner boundary within one workspace, not an unauthenticated capability; a stricter per-team claim for tombstones would require persisting owner metadata in the tombstone format.

## 2. Mounted HTTP endpoints

Prefix is `/plugins/dsh-agent-teams`. All paths below are owned adapters already present in `src/` and now registered by the plugin entrypoint.

### 2.1 Lifecycle — prefix `/lifecycle`

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/lifecycle/team?sessionId=&teamId=` | One team view from live, archived, trash or purging state with pinned/active facts, bytes/files/directories, retention and tombstone counts. |
| GET | `/lifecycle/storage?sessionId=` | Workspace storage dashboard: per-team usage and location, orphans, shared state, totals, lifecycle metadata bytes. Read-only. |
| GET | `/lifecycle/retention?sessionId=[&teamId=]` | Stored retention policy plus a dry-run candidate preview. Optional `teamId` scopes the response target. |
| POST | `/lifecycle/actions` | JSON body `{action,sessionId,teamId?,...}`. Actions: `rename` (`name`), `pin`, `unpin`, `archive`, `trash` (`reason` optional), `restore`, `purge_preview` (`policy` optional), `purge_confirm` (`token`, `confirm`), `set_retention` (`retentionDays`), `run_retention` (`dryRun`, `confirm`, `retentionDays`, `policy`), `recover_purges` (no team required). |

Rename keeps the team id. Archive, trash and restore hide or return the team without rewriting its history. Permanent purge is only available from trash; active/running/in-use teams are refused (`409 team_active` or `423 in_use_or_locked` as defined by the engine). Purge preview returns counts, bytes and sampled paths plus a token; confirm requires the token and `confirm: true`, re-scans for staleness and refuses on any change. Retention setting accepts 7/30/90 presets or a custom integer 1..3650 days (default 30 when unset). Retention preview is read-only; applying requires `dryRun:false` and `confirm:true`, and never selects live or archived teams. See the lifecycle contract for the journal, staging, recovery, audit and tombstone rules.

### 2.2 Shared workspace — prefix `/shared`

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/shared/workspace?sessionId=&teamId=[&type=&q=&tag=&taskId=&author=&status=&limit=&offset=]` | Search notes/decisions. Responses are read-only views for archived/trash teams. |
| GET | `/shared/artifacts?sessionId=&teamId=[&kind=&taskId=&member=&q=&limit=&offset=]` | Bounded artifact metadata listing. |
| GET | `/shared/artifact?sessionId=&teamId=&artifactId=[&download=1]` | Metadata plus preview, or the raw artifact bytes when `download=1|true`. |
| GET | `/shared/artifact-preview?sessionId=&teamId=&artifactId=` | Bounded preview only. |
| GET | `/shared/handoff?sessionId=&teamId=` | Deterministic handoff summary (done, open, risks, next, workspace counts). |
| GET | `/shared/replay?sessionId=&teamId=[&format=page|json|jsonl|markdown&kinds=&from=&to=&taskId=&member=&q=&limit=&offset=]` | Paged replay timeline (`page`, default) or a bounded text export download. |
| POST | `/shared/actions` | JSON body, max 2 MB: `note_add`, `note_edit`, `decision_add`, `decision_edit`, `artifact_add`. |

Notes/decisions use optimistic `expectedRevision` and record the actor. Secrets are redacted by the shared-workspace layer before storage and in returned previews. Mutations require a live team; archived and trashed teams return 409 `team_read_only` while reads remain available. Artifact downloads stream only stored, content-addressed blobs within the team directory; response headers include attachment disposition, `nosniff`, `private, no-store` and a sandboxing CSP. Peak/body/size limits are those of the shared engine (see its contract).

### 2.3 Templates — prefix `/templates`

The legacy adapter now also exposes template v2. Existing routes are unchanged: exact `GET /templates`, `POST /templates`, prefix item `GET|PUT|DELETE /templates/:id`, `POST /templates/:id/duplicate`, `POST /templates/:id/instantiate`, `POST /templates/snapshot`. `instantiate` and the `create_from_template` tool now accept an optional `variables` plain object and pass it through to the template engine. Added routes:

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/templates/import` | Import a package object from `{package,onCollision?,name?,id?}`; collision modes `error|rename|overwrite|skip`. 201 when created, 200 otherwise, envelope `{result}`. |
| GET | `/templates/:id/revisions` | `{templateId,revisions}` immutable history, oldest first. |
| GET | `/templates/:id/revisions/:version` | `{templateId,version,revision}` or 404. |
| GET | `/templates/:id/diff?from=&to=` | `{diff}` structural revision comparison. |
| POST | `/templates/:id/preview` | Body `{variables?}`; `{preview}` rendered roster/task graph without staging. |
| POST | `/templates/:id/dry-run` | Body `{variables?,modelRates?,assumptions?}`; `{estimate}` explicit estimate only, never actual usage or a reservation. |
| POST | `/templates/:id/rollback` | Body `{version,note?}`; `{template,rolledBack:true}` appends a new revision; built-ins are immutable (403 `immutable`). |
| GET | `/templates/:id/export` | `{package}` portable redacted package (kind `agent-teams-template`). |

`snapshot` and `import` are reserved ids. Request bodies are bounded at 1 MB. Errors use the existing template envelope `{error,code}` with engine status codes (for example 404 `not_found`, 403 `immutable`, 400 `invalid`). Template v2 variables, types, revisions and package redaction are defined in the templates v2 contract.

### 2.4 Reports — prefix `/reports`

All three routes are read-only `GET`s, authenticated owner-scoped, built only from recorded state (live, archived or trash teams) and return `cache-control: no-store`. Format is one of `json` (default), `view`, `markdown`, `export`.

| Path | Query | Response |
| --- | --- | --- |
| `/reports/report` | `sessionId,teamId,[format],[asOf],[branch]` | `{ok,teamId,lifecycleState,format,kind,digest,generatedAtMs,pdf,report|view|markdown|exports}`. |
| `/reports/compare` | `sessionId,baselineTeamId,candidateTeamId,[baselineLabel],[candidateLabel],[format],[asOf]` | `{ok,baselineTeamId,candidateTeamId,baselineLifecycleState,candidateLifecycleState,baselineDigest,candidateDigest,...render}`; `report` is the `agent-teams-run-comparison`. |
| `/reports/scorecards` | `sessionId,[teamIds=csv],[minSamples],[format],[asOf]` | `{ok,teamIds,selectedByWorkspace,discoveryTruncated,lifecycleStates,...render}`; `report` is `agent-teams-scorecards`. When `teamIds` is omitted, the adapter enumerates recorded teams in the workspace through the bounded engine discovery. |

`src/report-runtime.ts` maps durable `TeamState` members/tasks/findings, shared artifact metadata, commit-shaped artifacts and the workspace usage ledger into the report engine input. Team members and tasks are whitelisted and bounded; nothing is invented for missing facts. The template version is not persisted on legacy teams, so it is reported as absent rather than guessed; when `profile.name` has the `template:<id>` form only that recorded id is used as the template label. Usage is included only when the runtime budget ledger is enabled: requests are filtered to the team, and only entries explicitly carrying actual provenance enter the `actual` bucket; estimates remain estimates. Rates are not synthesized by this adapter.

Digests are `{algorithm:"sha256",value:<64 hex>}` over the exact bytes returned by the engine `renderReportJson` for that report document, so JSON/view/markdown/export renders of the same immutable document share the digest. Every render carries a PDF descriptor `{producedByEngine:false,...}`. No PDF binary is produced or claimed. The report engine currently omits `pdf` from its run-view `exports` object (comparison and scorecard views include it); `renderReport` normalizes the run view by adding the same descriptor so all formats expose it; the engine source itself was not modified by this task.

### 2.5 Global search — `/search`

`GET /search?sessionId=&q=[&types=team,task,message,error][&teamId=&limit=&offset=]` (singular or plural type names accepted). Read-only, literal case-insensitive substring search over bounded recorded state: team identity/description/profile name, task subject/description/output/id, inbox message content/from/to/id, and recorded errors (member `lastError`/`spawnError`, task retry reason/code, unresolved review findings). It does not search shared notes, decisions, artifacts or traces. Results are returned as `{ok:true,query,totalMatched,count,hasMore,truncated,items,diagnostics,workspace}`.

Bounds: query 1..200 non-control characters after trim; limit 1..50 (default 20); offset 0..10000; at most 500 teams, 1000 tasks and 500 members per team, 256 inbox files, 2000 messages and 4 MiB decoded message bytes per team, 65536 chars per indexed field, 500 matches overall, 240-char snippets. Matched text and snippets pass the shared redaction helper before matching or output. Symlinked team/inbox containers and escaped paths are refused rather than followed; malformed inbox lines are counted in diagnostics. Truncated scans are reported honestly through `truncated` and `diagnostics`, never silently completed. Tools additionally pass `ownerSessionId` so only teams led by the calling captain match; HTTP search is scoped by the authenticated session workspace. Invalid types/limits/ids return 400 `invalid_request`.

## 3. Captain tools

`registerAgentTeamsTools` registers 37 `agent_teams_*` tools: the original 24 names plus 13 captain-only surface tools implemented in `src/surface-tools.ts`. `MEMBER_TOOL_NAMES` stays exactly the four member tools (`claim_task`, `update_task`, `send_message`, `status`); `CAPTAIN_TOOL_NAMES` grows from 23 to 33. `src/tool-names.ts` is the single advertised list used by capabilities and the captain prompt.

Each surface tool is registered through `ctx.tools.register` with the same independent host/environment attributes as the existing team tools. Execution requires `exec.agent` (the calling captain); workspace root is derived from that agent session `cwd`, never from a tool argument. Actor strings are `captain:<agent id>`; authors cannot be spoofed. Lifecycle/shared/report tools verify the located team is led by that captain; failures are tool errors. Template tools operate on the configured template store (`templateStorePath` or engine default, `maxMembers`).

| Tool | Actions / purpose |
| --- | --- |
| `agent_teams_lifecycle` | `view`, `rename`, `pin`, `unpin`, `archive`, `trash`, `restore`, `purge_preview`, `purge_confirm`, `recover_purges`; same safeguards as HTTP. |
| `agent_teams_retention` | `get`, `set`, `preview`, `run` (dry-run unless `dry_run:false` and `confirm:true`). |
| `agent_teams_storage` | Read-only workspace storage dashboard including orphans. |
| `agent_teams_notes` | `add_note`, `edit_note`, `add_decision`, `edit_decision`, `search`; owner-checked, author derived from captain. |
| `agent_teams_artifacts` | `add`, `list`, `get`, `preview`, `content` (content returns base64 bytes with media type/size/download metadata). |
| `agent_teams_handoff` | `handoff`, `replay`, `export` (json/jsonl/markdown) over live, archived or trash teams without mutation. |
| `agent_teams_template_preview` | `preview`, `dry_run` with declared variables; no staging or reservation. |
| `agent_teams_template_versions` | `revisions`, `revision`, `diff`, `rollback`; built-ins immutable. |
| `agent_teams_template_package` | `export`, `import` (object or JSON string, collision policy, optional name/id; secrets redacted by engine). |
| `agent_teams_team_report` | Recorded run report for an owned team, formats json/view/markdown/export; PDF descriptor only. |
| `agent_teams_compare_reports` | Deterministic comparison of two owned teams with labels and format. |
| `agent_teams_team_scorecards` | Aggregated scorecards for owned teams (explicit list or bounded workspace discovery), `minSamples` optional. |
| `agent_teams_search` | Global recorded search across teams/tasks/messages/errors with optional owned team filter, types, pagination. |

## 4. Regression coverage and evidence

`scripts/backend-surfaces.test.mjs` contains four tests:

1. Template v2 HTTP adapter: preview, dry-run estimates, revision history/diff/rollback, export/import with collisions and redaction, immutable built-in refusal, variables passed to instantiate.
2. Recorded report adapters: deterministic digest, JSON/view/markdown/export payloads with PDF descriptors, actual vs estimate usage filtering, compare and scorecards, read-only behaviour, missing/limit error mapping and generic 500 logging.
3. Global search: live and archived teams, tasks, inbox messages and recorded errors; redaction; unresolved-only findings; literal matching; pagination/hasMore; truncation/diagnostics; symlink/escape refusal; invalid input; owner scoping.
4. Installed plugin on a real Cordis `Context` with synthetic host services (`agents`, `llm`, `subagents`, `workspace`, `connection`, `webServer`) and a loopback HTTP server fed by the registered routes: all expected lifecycle/shared/report/search/template routes are present and every registered route has `auth:required`; host-gate 401, guest 403 and aborted-peer 401 across surface families; lifecycle read/rename/active refusal/storage/retention; shared note add/edit/search, decision add, artifact add/download headers/preview/list, handoff, paged replay and raw export headers, mutation query rejection, cross-session 404; trash and archive read-only enforcement plus archived search; reports view/json/compare/scorecards on the mounted routes; search; templates list; all 13 registered tools executed on the same state (including artifact base64 decode and template preview/revisions/export), and foreign-captain tool calls rejected.

Verification commands and results are recorded in the task completion report; the final typecheck, build and focused suite were run from the repository root. Test host services are synthetic doubles; loopback sockets are real but no desktop UI, real provider call or exported PDF was exercised here. Those limits are intentional and reported, not simulated away.
