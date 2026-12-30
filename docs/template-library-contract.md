# Reusable team templates — backend contract (v0.3.0)

This document is the frontend/AI integration contract for the persistent team-template library. It describes the shipped backend modules (`src/team-templates.ts`, `src/template-routes.ts`, the template tools in `src/tools.ts`) and the config field in `src/index.ts`. No client implementation is included in that scope.

## 1. Model and persistence

A template is a reusable **definition** only: goal + roster + optional seed task graph. It never stores team/member ids, phase, statuses, messages, task outputs, artifacts or credentials.

```ts
TeamTemplateView = {
  id: string; name: string; builtin: boolean; readOnly: boolean;
  schemaVersion: number; version: number;
  createdAt?: string; updatedAt?: string; source?: 'manual' | 'snapshot';
  definition: TeamTemplateDefinition
}
TeamTemplateDefinition = {
  goal: string; description?: string; protocol?: string; executionPrompt?: string;
  fallback?: { provider: string; model: string };
  taskPlanning: 'captain' | 'seed';
  reviewPolicy?: { requirementsMinRounds?: number; requirementsMaxRounds?: number; codeMaxRounds?: number; maxRepairAttempts?: number; requiredReviewers?: string[] };
  members: TeamTemplateMember[]; tasks: TeamTemplateTask[]
}
TeamTemplateMember = { name; role?; provider?; model?; reasoning_effort?; executionPrompt?; fallback?; tool_policy? }
TeamTemplateTask = { id; subject; description?; assignee; dependencies: string[]; kind?; round?; objective?; inScope?; outOfScope?; acceptance?; verify?; deliverables?; nonGoals?; reviewedTaskId?; sourceTaskId?; sourceFindingIds?; coverageOf? }
```

- **Store location**: plugin config `templateStorePath` (optional string). Default `$DSH_HOME/agent-teams/templates.json` (`~/.dsh/agent-teams/templates.json` when `DSH_HOME` is unset). Resolved absolute path, outside every workspace, so templates saved in one workspace are listed/staged from another.
- **File format**: `{ schemaVersion: 1, templates: CustomTeamTemplate[] }`; each custom record carries `schemaVersion,id,name,version,createdAt,updatedAt,source,definition`. Views derive `builtin:false, readOnly:false` and copy timestamps/source.
- **Writes**: serialized per store by an in-process promise chain plus an exclusive lock file `<store>.lock` (`wx`); committed with atomic temp-file replacement. Concurrent creates/updates across processes do not lose data.
- **Lock limits**: lock older than 30 s is considered abandoned; waiting more than 5 s fails with `busy` (HTTP 503). Clients may retry shortly.
- **Missing store**: treated as empty custom list. First write creates parent directory and file.
- **Corrupt/unparseable store or invalid record**: moved aside to `<store>.corrupt-<timestamp>-<rand>` (never silently destroyed when rename is possible) and reads return built-ins/empty; the next write starts a fresh valid store. If quarantine rename is impossible, unreadable bytes are left untouched and the in-memory view is empty.
- **Read-only built-ins** (compiled in, `builtin:true, readOnly:true, version:1`, listed first): `builtin-research` (Research Team, captain planning, 3 members), `builtin-code-delivery` (Code Delivery Team, seed planning, 4 members, 5 quality-gated tasks), `builtin-qa-review` (QA Review Team, captain planning, 2 members). Update/delete always return `immutable`; duplicate to customize.

### Limits and validation

| Limit | Value |
| --- | --- |
| Custom templates per store | 100 (in addition to built-ins) |
| Members per template | `min(config.maxMembers, 16)`; default ceiling 16 |
| Name | 120 chars |
| Goal | 4000 chars |
| Description / role | 1000 / 2000 chars |
| Protocol / execution prompt | 4000 / 8000 chars |
| Task subject / objective | 500 / 4000 chars |
| Other long text | 8000 chars |
| List fields | 64 items × 2000 chars (`sourceFindingIds` items ≤120) |
| Provider/model/tool-policy fields | 200 / 120 chars; `reasoning_effort` ≤100 |
| Custom id | `/^[a-z0-9][a-z0-9-]{0,63}$/`; derived from name when omitted; reserved prefixes `builtin-` and id `from-team` rejected |

Validation is strict (`normalizeTemplateDefinition`): unknown envelope/definition keys, non-string values, empty required text, wrong types, control characters, prototype-polluting input, over-limit sizes are rejected as `invalid` before anything is written. Team-profile invariants apply: unique member names, `captain` is not a member name, provider/model either both set or both omitted, fallback provider+model paired; every task has an assignee matching a roster name, unique local ids, dependencies reference existing ids and the graph is acyclic (self-dependency included in rejection).

Quality-gate contracts use the same rules as `agent_teams_create_task`: `requirements`/`verification`/`review`/`integration` need `objective` + `acceptance`; `implementation`/`repair` need `inScope` + `verify`; `review` needs `reviewedTaskId` pointing at an implementation/repair task and an independent reviewer; `repair` needs `sourceTaskId` + `sourceFindingIds`; implementation tasks following a requirements task must depend on requirements closure; write-kind scope overlap rules apply. `taskPlanning:'seed'` keeps the template task graph, `'captain'` leaves planning to the captain.

### Snapshots and secrets

`snapshotTeamDefinition(team, { name?, goal? })` (used by snapshot save) copies only reusable fields: profile description/protocol/executionPrompt/fallback/taskPlanning/reviewPolicy; member name/role/provider/model/reasoningEffort/executionPrompt/fallback/toolPolicy; task seed ids remapped to local `t1..tN` with dependencies and `reviewedTaskId`/`sourceTaskId` remapped to the same locals, plus quality contract fields. Runtime fields (ids/status/round outputs/attempts/timestamps/messages/artifacts) are dropped. Goal falls back to team description/profile description/team name; `goal`/`name` may override. Requires ≥1 active member and a valid roster/task graph (e.g. every task assignee must still be in the roster).

Free text is best-effort redacted with `redactTemplateSecrets` (key/token/password/secret assignments and known credential patterns become `[REDACTED]`) **on snapshot only**. Raw tool allowlists are never stored — only the configured `tool_policy` id. Pattern redaction is defense in depth, not a guarantee: never place credentials in prompts or template text.

## 2. Web routes (authenticated)

All routes are registered on the existing authenticated web surface and inherit its browser auth gate: missing/unavailable auth yields 503/401/403 JSON `{error}` before the handler. Responses use `content-type: application/json; charset=utf-8` and `cache-control: no-store`. Request bodies are JSON, at most 1,000,000 bytes (`readJsonRequest`). **Base URL is `/plugins/dsh-agent-teams/templates` without a trailing slash.**

| Method + path | Body | Success |
| --- | --- | --- |
| `GET /templates` | — | `200 { templates: TeamTemplateView[] }` built-ins first, then custom sorted |
| `POST /templates` | team name + definition fields directly (`{ name, goal, description?, protocol?, executionPrompt?, fallback?, taskPlanning?, reviewPolicy?, members?, tasks?, id? }`) | `201 { template: TeamTemplateView }` (`source:'manual'`) |
| `POST /templates/snapshot` | `{ sessionId, teamId, name?, goal? }` | `201 { template: TeamTemplateView }` (`source:'snapshot'`) |
| `GET /templates/:id` | — | `200 { template: TeamTemplateView }` |
| `PUT /templates/:id` | full replacement definition: `{ name?, ...definition fields }`; omitted name keeps current, omitted definition fields reset to defaults/absent | `200 { template: TeamTemplateView }`, `version + 1` |
| `DELETE /templates/:id` | — | `200 { id: string, deleted: true }` |
| `POST /templates/:id/duplicate` | `{}` or `{ name?, id? }` (custom id derived from new name; numeric suffix on collision) | `201 { template: TeamTemplateView }` |
| `POST /templates/:id/instantiate` | `{ sessionId, name?, description? }`; optional `approval` must be `'required'` | `201 { team_id, team_name, template_id, template_version, phase:'staged', approval:'required', members: number, tasks: number }` |

Notes:
- `PUT`/`POST` envelopes are the raw definition; stored template metadata (`version`, `createdAt`) is server-managed and rejected as unknown input. `POST /:id/duplicate` body may be empty (send `{}`).
- `POST /templates/snapshot`: `sessionId` identifies the live captain session that leads `teamId`; optional `name`/`goal` override. Unknown team/not led by that captain → `not_found` (404).
- `POST /templates/:id/instantiate`: the captain must be the live agent attached to `sessionId`. Sets `description` override as the staged team's goal/description; default is template goal; `name` defaults to template name (`sanitizeKey(name)` becomes team id). Creates a **staged draft only** (`phase:'staged'`, `planReviewState:'awaiting_review'`): no approval, no member spawn, no scheduling/kick, no task start. A captain who already leads/belongs to a team or whose target team id is taken gets 409. Members resolve provider/model/fallback against current runtime config at staging time (defaults `memberModel`/`memberLlmProvider`/`fallback`), so an unknown/unavailable model or invalid tool policy fails as `invalid` (400) and writes nothing. Events (`team-created`, `member-added`, `task-created`) are appended for the monitor.
- Route table for `/:id`: only exact base path handles collection; a trailing slash on the collection path is not a valid collection URL.
- Unknown extra path segments or malformed percent-encoding → 404 `not_found`. Wrong method → 405 `{error, code:'method_not_allowed'}` with `Allow` header (GET, POST for collection; GET, PUT, DELETE for item; POST for actions).

### Route errors

Every error body is JSON `{ error: string, code: string }`.

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid` | Validation failure, bad definition/limits/quality contract/LLM route, or invalid field type; also generic stage/snapshot validation failures |
| 400 | `invalid_body` | Body is not valid JSON / not an object |
| 413 | `invalid_body` | Body exceeds 1 MB |
| 400 | `approval_required` | `instantiate` received any `approval` other than `required` |
| 403 | `immutable` | Attempt to PUT/DELETE a built-in template |
| 404 | `not_found` | Unknown template id/route, or snapshot target team not found for that captain |
| 409 | `conflict` | Duplicate template id on create; snapshot target already exists; team id taken or captain already belongs to/leads a team on instantiate |
| 409 | `limit` | 100 custom templates reached (create/duplicate/snapshot) |
| 409 | `captain_unavailable` | `sessionId` is not a currently attached captain agent (snapshot/instantiate) |
| 503 | `busy` | Template store lock not acquired within 5 s; retry shortly |
| 500 | `io` | Store filesystem failure |

## 3. Model-facing AI tools

Five names are appended to `TEAM_TOOL_NAMES` (captain/team tool set, count 19): `agent_teams_list_templates`, `agent_teams_get_template`, `agent_teams_save_template`, `agent_teams_delete_template`, `agent_teams_create_from_template`. Members still receive only `MEMBER_TOOL_NAMES`. The system usage guidance in `src/index.ts` (section 11) tells the captain how to list/get/save/stage/snapshot. Tool outputs use snake_case; failures throw typed `TeamTemplateError`s that surface as tool errors (`code`, message).

- **`agent_teams_list_templates`** — no parameters. Returns `{ templates: [{ template_id, name, builtin, read_only, version, goal?, description?, member_count, task_count, updated_at? }] }`.
- **`agent_teams_get_template`** — `{ template_id }`. Returns `{ template_id, name, builtin, read_only, version, definition_json }` where `definition_json` is the full canonical `TeamTemplateDefinition`.
- **`agent_teams_save_template`** — requires the calling live captain. Two modes:
  1. **Snapshot**: `{ team_id, name?, goal?, template_id? }` captures a team the captain currently leads. Passing definition fields (`description`, `protocol`, `executionPrompt`, `fallback`, `taskPlanning`, `reviewPolicy`, `members`, `tasks`) together with `team_id` is rejected; use the direct mode to edit those. Snapshot is stripped/redacted as in §1.
  2. **Direct**: `{ name, goal, description?, protocol?, executionPrompt?, fallback?, taskPlanning?, reviewPolicy?, members?, tasks? }` — exactly the definition shape, including persona texts and full quality contracts. Use this after staging/designing a plan to save its exact definition.
  With `template_id`, replaces that custom template in place (full replacement, version+1; `name` optional keeps existing; built-ins throw `immutable`). Without `template_id`, creates a new custom template; name required (for snapshot, defaults to team name). Returns `{ template_id, name, builtin, read_only, version, source, action: 'created'|'updated', member_count, task_count }`. Saving never creates, approves or starts a team.
- **`agent_teams_delete_template`** — `{ template_id }`. Returns `{ template_id, deleted: true }`. Built-ins throw `immutable`; missing throws `not_found`. Teams already staged/running from a template are unaffected.
- **`agent_teams_create_from_template`** — requires the calling live captain. Parameters `{ template_id, name?, description?, approval?: 'required' }`. Only `required` is accepted by schema/guard (`automatic` is rejected before any write); omitting approval still stages. Stages a draft from built-in or custom template exactly like route instantiate and returns `{ team_id, team_name, captain_session_id, state_dir, template_id, template_version, phase, task_planning, members: [{ member_name, member_id, member_role?, provider, model, reasoning_effort?, tool_policy?, status }], tasks: [{ task_id, seed_id, subject, status, kind?, assignee?, dependencies }] }`. The staged team has `phase:'staged'`, `planReviewState:'awaiting_review'`, profile `template:<id>`, rebuilt roster/tasks with local seed ids and contracts, and no running control. It never approves, spawns members, schedules work or kicks the team; the user approves later in the Web plan view. The captain then summarizes the plan and waits. Existing-team/captain conflicts throw `conflict` (409 semantics).

### End-to-end AI flow

1. `agent_teams_list_templates` / `agent_teams_get_template`.
2. `agent_teams_create_from_template({ template_id, approval:'required' })` → staged draft appears in plan view awaiting explicit user approval.
3. To persist the team's exact definition: `agent_teams_save_template({ team_id, name?, goal?, template_id? })` (new template or in-place update). Or save a definition directly from scratch with `agent_teams_save_template({ name, goal, members, tasks, ... })`.
4. User — never the saving AI — approves or edits the staged plan through existing team controls.

## 4. Config and embedding

- Plugin config adds optional `templateStorePath?: string` (`src/index.ts` Config + zod schema, passed to `ToolsConfig.templateStorePath` and `registerTemplateRoutes`). Empty/whitespace is treated as unset.
- `AgentTeamsRuntime` (`src/tools.ts`) adds `stageTeamFromTemplate(input: StageTeamFromTemplateInput): Promise<TemplateStageResult>` and `snapshotTeamTemplate(input: { captain, teamId, name?, goal? }): Promise<TeamTemplateView>`; `registerTemplateRoutes(webServer, runtime, deps, logger?)` returns a disposer registered inside `ctx.effect`.
- Library entry points are exported from compiled `lib/team-templates.js` / `lib/template-routes.js` (not added to package root exports). Store functions accept `{ path?, maxMembers? }` for embedding/tests.

## 5. Residual scope limits

- Backend only: no template-library UI is part of this contract; frontend consumes the routes above.
- Built-ins are fixed code constants (not user-editable files); customize by duplicating into a custom template.
- Secret redaction is pattern-based on snapshots; direct saves are stored as authored. Do not store credentials in templates.
- Template staging validates model/tool routes against the live runtime config at staging time; later config drift is handled by existing team runtime behavior.
- Template ids are case-sensitive lowercase slugs; delete is immediate (no soft delete/undo).
