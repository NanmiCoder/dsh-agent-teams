# AgentTeams v0.5 runtime integration contract (t17)

Status: backend implementation wired into the plugin source and generated `lib/` bundle. This is an integration facade over adapters delivered by t11/t12/t13 and the existing live security/observability runtimes; it is not a new daemon, scheduler, provider gateway, or GitHub server.

## What the installed plugin exposes

| Surface | Location | Wired in installed plugin build |
| --- | --- | --- |
| Captain tool `agent_teams_integration` | `src/surface-tools.ts`, `src/tool-names.ts` | Yes. Registered through `registerSurfaceTools` in `src/tools.ts`; total exported names 40. Uses the calling captain's recorded workspace only and shares the live `runtime.security` and `runtime.observability` instances. |
| Owner route `POST /plugins/dsh-agent-teams/integration/actions` | `src/runtime-integration-routes.ts` | Yes. Mounted in `registerWebSurface` in `src/index.ts` behind `authenticatedWebRoutes` (auth required), using `resolveOwnerWorkspace` and `resolveOwnedSharedTarget`. The existing v0.4 queue route `src/integration-routes.ts` is untouched and separate. |
| Runtime facade | `src/integration-runtime.ts` | Yes, library API `RuntimeIntegration`; both surfaces call it. Generated as `lib/integration-runtime.js` and `lib/runtime-integration-routes.js`. |

Build artifacts were regenerated with `pnpm run build`; `lib/index.js` contains the import and mount, `lib/surface-tools.js` contains the captain tool, and `lib/tool-names.js` contains 40 names.

## Actions and callable behavior

Routes accept JSON body `{ "sessionId": "...", "action": "...", ... }`, maximum 256 KiB, no query string, POST only. Top-level camelCase aliases are accepted for the flat fields (`teamId→team_id`, `requestId→request_id`, `leaseId`, `agentId`, `projectId`, `memberId`, `atMs`, `eventType`, `eventData`, `runId`, `eventsAfterSeq`, `alertId`, `stepId`, `graceMs`, `forceDigest`, `stallAfterMs`, `trustedHead`); snake_case is canonical. Nested `policy`, `request`, `tokens`, `event`, `event_data`, `audit`, `trusted_head`, `result` and `repository` keep their adapter field names. Sending both alias and canonical name is rejected. The captain tool uses the flat snake_case names directly. Both call the same facade.

Unknown fields, wrong types, invalid integer bounds and missing required fields return HTTP 400 / typed tool errors; no caller-supplied `stateRoot`, `workspace`, executor module path or token is accepted.

### Security (live `TeamSecurityRuntime` from `installTeamSecurity`)

Security actions except offline `audit_verify` require an owned `team_id`. Operational mutations require a **live** team located in the session's canonical state root and bind the runtime to that root/team. Archived, trashed, tombstoned and cross-workspace teams fail closed. `security_snapshot` is read-only and accepts an optional 1..500 `limit`.

| Action | Request fields (flat unless noted) | Result / notes |
| --- | --- | --- |
| `security_snapshot` | `team_id`, `limit?` | Existing runtime snapshot with host sandbox assessment, audit integrity and emergency state. |
| `network_set` | `team_id`, `policy: {allowedHosts?, allowedSchemes?, allowOpaqueTools?}` | Replaces the live URL-argument policy. Not an OS egress firewall or DNS/IP filter. Process-local runtime state. |
| `network_clear` | `team_id` | Clears the live policy; returns `policy: null`. |
| `secret_register` | `team_id`, `request: {name, provider, reference, now?}` | Registers a non-secret locator (env/host/vault/opaque). Plaintext-looking references are rejected by the adapter. Returns locator metadata only. |
| `secret_issue_lease` | `team_id`, `request: {secretId, agentId, taskId?, ttlMs?, maxUses?, now?}` | Issues a bounded host-bound lease. Returns lease metadata, never a secret value. |
| `secret_revoke_lease` | `team_id`, `lease_id`, `agent_id?` | Revokes through the existing broker; returns revoked lease metadata. |
| `secret_list_leases` | `team_id` | Lists reference metadata and public lease views without locators or plaintext. |
| `emergency_stop` | `team_id`, `reason` | Engages existing emergency state and revokes active leases; actor is the authenticated route/tool actor. |
| `emergency_clear` | `team_id`, `reason?` | Clears emergency state with actor attribution. |
| `audit_export` | `team_id`, `limit?` | Existing hash-chained security audit export. Not a signature/MAC. |
| `audit_verify` | `audit` (an export), `trusted_head?: {seq, hash}` | Offline structural/hash verification. Returns `{ok:true, verification:{ok,status,...}}`; tampering yields `verification.ok=false`. Without a trusted head, a self-consistent rewrite cannot be detected. |

Deliberately not exposed: plaintext redemption (`useSecretLease`), vault key configuration, vault writes/deletes/plaintext reads, and arbitrary host environment access. Secret redemption stays at the trusted host execution boundary. Vault secret storage remains library/CLI-only and fails with `VAULT_KEY_UNAVAILABLE` unless a host key provider is configured.

### Usage and caps (live observability config + canonical workspace ledger)

One ledger per canonical workspace state root: `<stateRoot>/usage-budget-ledger.json`. Configured caps come from the installed runtime's resolved observability `budgets` (token/cost rules and optional explicit model rates). No prices are inferred.

| Action | Request fields | Result / notes |
| --- | --- | --- |
| `usage_report`, `usage_forecast` | optional owned `team_id` | Read-only. If the ledger file does not exist returns `available:false, code:'ledger_not_initialized'` and never creates it. |
| `usage_preflight` | `team_id`, `model`, optional `project_id`, `member_id`, `request_tokens` | If the ledger is missing or observability budgets are not configured, returns `available:false, advisory:true, hardGate:false, code:'state_unavailable', verdict:'block'`. Otherwise runs the existing read-only ledger preflight and returns its decision with `advisory:true, hardGate:false`. It never writes/reserves budget. |
| `usage_record_estimate` | `team_id`, `request_id`, `model`, `tokens:{input,output,cacheRead?,cacheWrite?}`, optional `at_ms`, `project_id`, `member_id` | Durable explicit estimate through the ledger's validated/idempotent record path; may initialize the ledger with the resolved config. |
| `usage_record_actual` | `team_id`, `request_id`, `model`, `adapter:'provider'|'host'`, `event` (provider) or `event_type`+`event_data` (host), optional `at_ms`, `project_id`, `member_id` | Only trusted adapter evidence is accepted. The facade mints normalized actual usage via `normalizeProviderUsageEvent` or `normalizeHostAssistantUsage`; caller-supplied normalized objects are never accepted. Host non-usage events return `invalid_usage_event`. |

**Caps limit:** the host installs observability event observers, not a provider/model request gate. This integration reports preflight as advisory only; it does not intercept outbound model calls, reserve tokens, block provider spend, switch models, or enforce budgets. A host/provider caller must honor decisions. Recorded estimates/actuals are real local durable evidence, not provider spend verification.

### Background supervisor control (existing `BackgroundSupervisor` SQLite state)

Operates only on runs already created in `<stateRoot>/background/supervisor.sqlite` by the host or library/CLI. Every action authorizes the run's owning team against the caller's owned workspace; alerts are checked by owned team id. The facade opens a supervisor per operation and closes it in `finally`. It never passes `launch:true`, never calls `startRun/startWorker/recoverRuns`, and exposes no executor path.

| Action | Request fields | Behavior |
| --- | --- | --- |
| `background_list` | `team_id`, optional `status`, `limit` (1..500) | Lists this team's runs; `workerLaunchExposed:false`. |
| `background_inspect` | `run_id`, optional `events_after_seq`, `limit` | Run, steps, bounded events and alerts. |
| `background_pause` | `run_id`, optional `reason` | Existing supervisor pause with actor attribution. |
| `background_resume` | `run_id` | Resumes control state with `launch:false`; never spawns a worker; returns `workerLaunchExposed:false`. |
| `background_cancel` | `run_id`, optional `reason` | Existing cancellation semantics. |
| `background_stop` | `run_id`, optional `reason`, `grace_ms` (0..60000) | Existing stop semantics for an already-running host worker; does not launch one. |
| `background_ack_alert` | `team_id`, `alert_id` | Acknowledges only an alert belonging to a run of that team; unknown/cross-team returns 404 `alert_not_found`. |
| `background_resolve_unknown` | `run_id`, `step_id`, `resolution:'mark_completed'|'retry'`, optional `result`, `note` | Operator resolution of an unknown step through the supervisor. |
| `background_watchdog` | optional owned `team_id`, `force_digest`, `stall_after_ms` | Runs the supervisor watchdog with `autoRecover:false` pinned. Observation never spawns recovery workers. |

Creation/start/worker launching/auto-recovery remains library or CLI/host-only; there is no installed background daemon. Unknown external outcomes must still be resolved explicitly.

### GitHub publications (local read-only)

`github_publications` takes `repository:{owner,name}` and optional owned `team_id` filter or `request_id` lookup. It reads `<stateRoot>/github-connector/publications.json` through `GitHubConnector.listPublications/getPublication`. Missing state returns an empty list; unknown lookup returns 404 `publication_not_found`. Response is `{ok:true, publications:[...]|publication, readOnly:true, outboundPublishingWired:false}`. The default local reader uses a non-routable loopback sentinel and no token: it never contacts GitHub and cannot make REST calls. Draft-PR creation, approval, push/publish and raw GitHub webhook ingress are not exposed. Verified trigger ingestion remains in the automation engine adapter/library.

## Authorization and error contract

- Route registration uses `authenticatedWebRoutes`, so an unavailable auth gate returns 503 before the handler, rejected gates keep their status, guests never reach targets, and admitted requests are owner-scoped. The handler additionally fails closed on an aborted peer signal (401 `unauthorized`) and a defined non-owner principal (403 `forbidden`). Direct in-process calls to the facade must supply an already authorized actor/workspace; it is not an authentication layer by itself.
- The captain tool derives the workspace from `exec.agent.session.header.cwd` (canonicalized) and tool config `stateDir`, and verifies `captainSessionId` equals the calling agent id before team-scoped security/background/GitHub actions. No workspace or actor can be passed as a tool argument.
- Routes resolve the workspace from `sessionId` through the installed resolver (live session or workspace registry). `resolveOwnedSharedTarget` additionally requires durable `captainSessionId === sessionId`. For optional-team actions a supplied team must resolve to the same canonical state root as the session workspace; mismatch is 403 `team_scope_mismatch`, unknown is 404.
- JSON responses use `content-type: application/json; charset=utf-8` and `cache-control: no-store`. Method other than POST returns 405 with `Allow: POST`. Malformed/oversize JSON maps to `invalid_body` preserving status (400/413). Facade `IntegrationError` and adapter errors map through `integrationErrorPayload` (not-found 404, invalid 400, config mismatch/conflict 409, unavailable/corrupt state 503 as defined by adapters). Other unexpected errors are logged through the injected warn callback and return 500 `internal_error` without leaking internal paths/details. Tests use a fake HTTP req/res host around the real route/auth wrapper; real network listening and OS providers are not required for these contracts.

## Deliberately library/CLI-only or unchanged

- `ConflictWorkflow` (merge/rebase conflict sessions, selective journal restore) and `ProjectRollup` (multi-worktree Git rollup) are not wrapped here: they are Git/worktree-heavy workflows already available as libraries/CLI and not required for the installed runtime facade. No claim is made that they are wired into the Desktop GUI by t17.
- The pre-existing v0.4 integration queue routes and its generated module remain intact. The new endpoint is `/plugins/dsh-agent-teams/integration/actions` only; it does not replace queue APIs.
- No always-on worker daemon, external model/provider executor, outbound GitHub publishing, raw webhook ingress, OS-level network firewall, or provider hard spend gate is added by this work. Those remain host/library/CLI responsibilities.

## Verification and evidence boundaries

New regression suite: `node --test scripts/integration-v05.test.mjs` (5 tests: live security and audit tamper detection; usage read-only non-initialization, minted actuals and advisory budget block/allow; background controls without worker launch plus read-only GitHub; owner/auth route matrix and error mapping; compiled captain tool ownership). Fixtures are real temporary files/SQLite and the real installed `installTeamSecurity` standard runtime and usage ledger/supervisor implementations; HTTP is an in-process mock, model/provider events are synthetic valid adapter inputs, and no live DSH desktop/network/provider call is claimed by these tests. Build/typecheck and adjacent suites are reported by the task completion evidence.
