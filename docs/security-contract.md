# AgentTeams security modes, member approvals, sandbox reporting and audit

Status: backend contract for AgentTeams v0.3.0 (task t4). Applies to the DeepSeek Harness plugin `@nanmicoder/dsh-agent-teams`. The default mode is deliberately backward compatible; hardened enforcement is opt-in by the owner.

## 1. Configuration

Plugin config gains an optional `security` object:

```json
{ "security": { "mode": "hardened", "memberSandbox": "workspace-write" } }
```

| Key | Values | Default | Meaning |
| --- | --- | --- | --- |
| `security.mode` | `standard` \| `hardened` | `standard` | `standard` keeps legacy member tool behavior and records audit metadata on a best-effort basis. `hardened` mediates risky member calls through the real host tool pipeline. |
| `security.memberSandbox` | `read-only` \| `workspace-write` \| `danger-full-access` | `workspace-write` | Requested host filesystem sandbox mode for member sessions in hardened mode. |

The config schema validates both enums. `parseTeamSecurityConfig()` is also exported and defensively validates programmatic callers; invalid values throw `agent-teams: invalid security.mode ...; expected "standard" or "hardened"` or the analogous `memberSandbox` error. `DEFAULT_TEAM_SECURITY` and `ResolvedTeamSecurity` are exported from `lib/team-security.js`.

Native AgentTeams per-member tool-policy presets are filters over which tools an agent may call. They are **not** an OS sandbox. `security` is independent of those presets and of team templates.

## 2. Which calls are mediated

`installTeamSecurity()` registers listeners on the host `tools/pre-execute` and `tools/post-execute` waterfalls. A call is mediated when its live agent is a registered AgentTeams member: the member's captured agent id is bound when its team is created/loaded/attached, or a spawned child/helper inherits the closest ancestor member through the host-written `session.header.parentSession` chain (bounded to 32 links). For cold-resumed members it can also match a durable member id in team state under the ancestor workspace's state directory. Agents outside AgentTeams pass through unchanged and are not written to the AgentTeams audit.

| Risk class (`SecurityRiskClass`) | Current examples / rule | Approval in hardened mode |
| --- | --- | --- |
| `coordination` | names beginning `agent_teams_` | No |
| `read_only` | `read`, `read_file`, `read_image`, `glob`, `grep`, `file_search`, `ls`, `list_dir`, `list_files`, `list_agents`, `get_goal`, local MCP resource listing/reading, `cache_search` | No |
| `code_execution` | `run_code`, `execute_tool` | **Always denied before approval** — nested calls cannot be individually mediated |
| `network` | names beginning `mcp__`; names with tokens `web`, `web_search`, `web_fetch`, `http(s)`, `fetch`, `curl`, `wget`, `browser`, `network`, `request`, `search`, `mcp` | Yes |
| `shell` | names with tokens `bash`, `sh`, `zsh`, `pwsh`, `powershell`, `shell`, `terminal`, `exec`, `exec_command`, `execute_command`, `run_command`, `run_shell`, `command`, `pty`, `process` | Yes |
| `filesystem_write` | names with tokens `write`, `edit`, `apply_patch`, `patch`, `delete`, `remove`, `rename`, `move`, `copy`, `mkdir`, `create`, `truncate`, `touch`, `upload`, `download`, `save`, `append`, `replace`, `insert`, `notebook` | Yes |
| `unknown` | anything not recognized | Yes (fail closed) |

Classification is case-insensitive over the basename after `.`, `:`, or `/`; the remote `mcp__` prefix wins before local-looking verbs. `classifyMemberTool(name)` is exported for diagnostics/tests. Risk is a conservative name-based classifier, not a semantic analysis of tool bodies: a read-looking name can still perform a write if a host registers it under such a name. Host tool registry integrity is trusted. `mcp__…__read_*` is intentionally in the network class (approval required) rather than the local read-only allow list.

## 3. Mode behavior

### `standard` (default)
- Existing tool calls behave as before: no AgentTeams approval prompt, no AgentTeams sandbox mutation.
- Attempt and outcome metadata is appended to the per-workspace audit where possible. A failed audit append only logs a warning and does not block the call.

### `hardened`
1. Registering the hook listeners is mandatory. If the host cannot install `tools/pre-execute` / `tools/post-execute`, the plugin refuses to start with `agent-teams: hardened security requires host tools/pre-execute and tools/post-execute hooks; refusing to start without enforcement` instead of silently running unprotected. Standard mode only warns. This backend targets a host with these waterfalls; the extracted real host 0.4.1-alpha.1 package was probed.
2. The `tool_attempt` audit record is written **before** any downstream decision or tool body. If durable append fails, the call is denied with `{ info: { name: 'AgentTeamsSecurityError', code: 'AGENT_TEAMS_AUDIT_UNAVAILABLE' } }`.
3. The member session receives one official host `sandbox/mode` session event `{ mode: config.memberSandbox }` when the host `sandboxPolicy` service is mounted; this is done before every mediated call but recorded once per session. If the service is absent/fails, the approval gate still applies; the snapshot reports whether sandbox services and filesystem/shell confinement are actually available. In standard mode no sandbox event is appended.
4. The next `tools/pre-execute` decision is consulted. A host `deny` or `cancel` is returned unchanged and audited as `tool_denied` with code `PRE_EXECUTE_DENIED` or `PRE_EXECUTE_CANCELLED`. No AgentTeams approval is requested.
5. `code_execution` is denied with `{ info: { name: 'AgentTeamsSecurityError', code: 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED' } }`, audited as `tool_denied`, without calling the composite body or requesting an approval.
6. `read_only` and `coordination` proceed without approval (attempt plus outcome records).
7. Every other risk class requires the host `approval` service. If it is not mounted, the call is denied with `{ info: { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' } }`, audited as `approval_unavailable` then `tool_denied`. If the `approval_requested` record cannot be durably appended, the call is denied `AGENT_TEAMS_AUDIT_UNAVAILABLE` and no approval is issued.
8. With approval available, the pre-hook records `approval_requested` (code `RISK_<RISK_CLASS_UPPER>`) and returns host decision `{ kind: 'ask', reason: 'AgentTeams hardened security requires your approval for member "<name>" to use "<tool>" (<risk> risk).' }`. The host's own tool pipeline then invokes its approval service; **AgentTeams never calls `approval.request` itself and never fabricates allowed-once**. Each risky call asks again; there is no remembered per-session allow.
9. The host post-execute path reports the outcome. Error code `APPROVAL_REJECTED`, `APPROVAL_CANCELLED` or `APPROVAL_UNAVAILABLE` (in `result.error.info.code`) records the matching `approval_rejected` / `approval_cancelled` / `approval_unavailable` event followed by `tool_denied`. Otherwise an approved call records `approval_allowed` with code `ALLOWED_ONCE`, then `tool_allowed` or (when the tool ran and returned `isError`) `tool_failed`. A successful approved tool may carry `ALLOWED_ONCE` on both records. Read-only/non-approval calls record `tool_allowed` or `tool_failed` only.
10. A denial by the host because approval is required is never accepted as success by this layer. The host owns the actual interactive prompt, identity binding, persistence of decisions, and any `never` policy.

Fail-closed only covers calls that reach these host hooks. Requests approved are per-call, single-use decisions by the host. A failure to append an outcome audit record after the tool has already run is logged as a warning; post-execution auditing cannot undo the action.

## 4. Sandbox capability — honest limits

Hardened mode requests the host's filesystem sandbox mode for member sessions; it does not implement an OS sandbox itself. The filesystem sandbox is host-provided, filesystem-only, in the same kernel/world, and does **not** isolate network, processes, syscalls, devices or credentials. `danger-full-access` requests no filesystem restriction and must not be presented as isolated. `enforcement: "partial"` is not full isolation.

`SandboxCapabilitySnapshot` fields:
- `status`: `available` (host `sandbox.describe()` returned a description), `unavailable` (service/describe absent or returned undefined), `error` (describe threw).
- `runner?: string`, `enforcement?: 'full' | 'partial'` from the host description when present.
- `sandboxServiceMounted`, `sandboxPolicyServiceMounted`: boolean service detection.
- `filesystemConfinementAvailable`, `shellConfinementAvailable`: whether host `fs.sandboxMode` / `shell.sandboxMode` is defined.
- `configuredMemberMode`: requested mode (`read-only` / `workspace-write` / `danger-full-access`).
- `guarantees`, `note`: fixed explanatory strings, including that this is a backend description only, not a functional OS execution probe.

## 5. Durable audit

File: `<workspace>/<stateDir>/security-audit.jsonl`; `stateDir` defaults `.agent-teams`. Appends use synchronous append with mode `0600`. The file is JSON Lines, one bounded metadata record per line. It stores **no tool arguments, results, prompts, file contents, shell commands or outputs**. A failed append throws inside the audit helper; the security layer catches/logs and either blocks (hardened pre-attempt/approval request) or warns (standard/outcome).

Record shape (`SecurityAuditEvent`):
```ts
{ version: 1, id: string, ts: string, type: AuditEventType, mode: 'standard' | 'hardened',
  teamId: string, memberName: string, sessionId: string, callId: string, tool: string,
  risk?: SecurityRiskClass, approvalRequired?: boolean, code?: string, reason?: string }
```
`AuditEventType`: `tool_attempt`, `tool_allowed`, `tool_failed`, `tool_denied`, `approval_requested`, `approval_allowed`, `approval_rejected`, `approval_cancelled`, `approval_unavailable`. IDs/timestamps are generated by the audit module, not caller supplied.

Redaction/length bounds: `reason` goes through `redactAuditText(value, 240)`: bearer/basic tokens, URL user:pass, key/token/secret/password/authorization assignments, common key prefixes (`sk-`, `ghp_`, etc.) are replaced, control characters are collapsed to spaces, and text is trimmed/bounded. Metadata bounds: teamId 100, memberName 100, sessionId 160, callId 160, tool 160, code 80, reason 240 characters. Serialized record limit `MAX_AUDIT_RECORD_BYTES = 2048`. Never put secrets in member names, tool names, or expectation that redaction makes logging credentials safe; the audit only needs metadata.

Retention: `MAX_AUDIT_SEGMENTS = 4`, `MAX_AUDIT_SEGMENT_BYTES = 131072` per segment. Active file `security-audit.jsonl`, older segments `.1.jsonl`, `.2.jsonl`, `.3.jsonl` (newest to oldest). Before an append that would exceed the segment budget the active file is rotated; the oldest segment is dropped. Thus older history evicts. Cross-process rotation is best-effort; append-only describes retained segment bytes, not an immutable external ledger.

`readSecurityAudit(stateRoot, { teamId?, limit? })` tolerates missing files/torn lines, considers only valid v1 records, and with `teamId` returns a strict team-scoped slice. Snapshot `limit` defaults to 100, is clamped to 1..500 (`MAX_AUDIT_SNAPSHOT_EVENTS`). Returned `events` are chronological oldest→newest within the selected newest window; `stored` is the number of valid records for that scope found across retained segments; `truncated` is true when older matching records were omitted by the limit.

## 6. Authenticated snapshot route (frontend contract)

`GET /plugins/dsh-agent-teams/security?sessionId=<captain-session-id>&teamId=<team-id>&limit=<1..500>`

- Exact route path, registered through `authenticatedWebRoutes` with required auth like the other AgentTeams control routes. The route is read-only and never returns approval state or raw call content.
- No trailing slash alias. Non-GET methods return `405` with `allow: GET` and `{ error: 'method not allowed', code: 'method_not_allowed' }`.
- `sessionId` and `teamId` are required, trimmed non-empty query strings. Missing/blank → `400 { error: 'sessionId and teamId are required', code: 'invalid_request' }`. The target is resolved through the normal live-captain/owning-workspace lookup; not owned/not found → `404 { error: 'team not found for this captain', code: 'team_not_found' }`.
- `limit` is optional; if the parameter is present it must match digits only (`/^\d{1,4}$/`) and be an integer 1..500. `limit=` (explicit blank), whitespace/encoded spaces, signs, decimals, letters, 0 and 501+ → `400 { error: 'limit must be an integer from 1 to 500', code: 'invalid_limit' }`. When omitted, the handler passes `limit: 100` explicitly to the runtime snapshot.
- All JSON responses use `content-type: application/json; charset=utf-8` and `cache-control: no-store`.
- Unexpected backend failure logs a warning server-side and returns `500 { error: 'security snapshot is unavailable', code: 'internal_error' }` without leaking exception details or filesystem paths.
- Authentication failures are the shared wrapper's statuses (503 authentication unavailable / 401 unauthorized / 403 forbidden) before the handler runs.

Success response is `SecuritySnapshot` (`200`, camelCase):
```json
{
  "ok": true,
  "mode": "hardened",
  "hardened": true,
  "sandbox": {
    "status": "available", "runner": "host-runner", "enforcement": "partial",
    "sandboxServiceMounted": true, "sandboxPolicyServiceMounted": true,
    "filesystemConfinementAvailable": true, "shellConfinementAvailable": true,
    "configuredMemberMode": "workspace-write",
    "guarantees": "Host sandbox is filesystem-only in the same kernel/world; it does not isolate network, processes, syscalls, devices or credentials.",
    "note": "Backend description only (no functional OS execution probe); enforcement \"partial\" is not full isolation."
  },
  "audit": {
    "retention": "4 segments x 131072 bytes (drop-oldest rotation), snapshot max 500 events, <stateRoot>/security-audit.jsonl",
    "events": [{ "version": 1, "id": "…", "ts": "…", "type": "tool_allowed", "mode": "hardened", "teamId": "team-a", "memberName": "coder", "sessionId": "…", "callId": "…", "tool": "read", "risk": "read_only", "approvalRequired": false }],
    "stored": 1,
    "truncated": false,
    "teamOnly": true
  },
  "limitations": ["Trusted host assumption: …", "Only calls routed through the host tools/pre-execute pipeline are mediated. …", "…"]
}
```
`sandbox.runner` and `sandbox.enforcement` may be absent. The audit slice is the requested team's retained metadata only, never another team's events. The route is intentionally not an approval responder: hosts own approval UI and decisions.

## 7. Runtime API and tests

- `installTeamSecurity(ctx, config, stateDir)` returns `TeamSecurityRuntime { config, bindTeam(stateRoot, team), applyMemberSandbox(agent), snapshot({ workspace, teamId, limit?, signal? }) }`. The plugin runtime exports `securitySnapshot` for its web surface.
- `src/security-audit.ts` exports the bounds, `appendSecurityAudit`, `readSecurityAudit`, `redactAuditText`, `auditFilePath`.
- `scripts/team-security.test.mjs`: 10 tests covering config/classification, hook install refusal, standard compatibility and best-effort audit, hardened fail-closed missing approval/audit, per-call approval outcome records, helper inheritance, redaction/bounds, segment rotation/scoped reads, sandbox honesty/session event, authenticated route validation/error hiding. Run after `npx tsc -p tsconfig.json`: `node --test scripts/team-security.test.mjs` → 10 pass, 0 fail.
- `node scripts/probe-real-host-security.mjs` → exit 0 against extracted real host packages `dsh-tools` 0.4.1-alpha.1 at `E:\Projeccctt\dsh-041-asar\dsh\node_modules\@deepseek-ai` (override `DSH_HOST_PACKAGES`). It mounts the extracted Cordis `Context`, real `ToolsService`, real native tool registry, and real scope objects, then registers probe tools through that real service. It proves: rejected write never reaches its body; allowed-once write runs once and the next write asks/denies again; edit/apply_patch/unknown tools need approval; a real PowerShell child process is blocked first and runs only after approval; read-only needs no approval; composite `execute_tool` is denied without approval; a member session gets exactly one `sandbox/mode` event and an outsider is untouched; metadata-only audit captures the expected outcomes without raw args/output; snapshot reports host sandbox description; standard mode runs writes without prompts and appends no sandbox event. Observed probe summary: `hardenedAuditEvents: 36`, `standardAuditEvents: 2`, `standardApprovalRequests: 0`, `sandboxStatus: "available"`, runner `probe-host-stub`, enforcement `partial`.

Probe honesty / residual limits:
- The probe installs an in-process approval **test service** at the real host `approval` service seam, recording each request and returning `allowed-once` / `rejected`; it exercises the real ToolsService pre/post waterfall behavior but not the desktop UI dialog or persistence/never policies of the full approval app.
- Sandbox services in the probe are capability stubs (`sandbox.describe` describes `probe-host-stub` / `partial`; fs/shell declare a mode). No claim is made that this run had OS-level filesystem confinement; actual host sandbox behavior belongs to the host and is reported, never assumed. The PowerShell child in the probe is run by the probe tool itself after the gate allows it.
- Risk classification is name-based and only covers tools that pass through the host tool-execute pipeline. Direct OS I/O in a compromised process, a plugin bypassing the registry, or out-of-registry child processes are not intercepted. Composites other than `run_code`/`execute_tool` may be named as ordinary tools and must be classified/handled by the host.
- Approval identity, prompt UI, persistence and policy (including `never`) belong to the host ApprovalService. AgentTeams requests once per call and relies on the host to enforce allowed-once. Host-written `parentSession` headers, team state and the tool registry are trusted.
- Hardened fail-closed is tied to hosts that emit `tools/pre-execute`/`tools/post-execute`; an older host that has no waterfalls may not call the hooks. The real 0.4.1-alpha.1 ToolsService does. Hook registration failure in hardened mode refuses plugin startup; standard mode logs and remains backward compatible.
- Sandbox mode requests depend on host services; absence is surfaced as unavailable/false capability flags, not silently simulated. Filesystem confinement is not network/process/credential isolation. `danger-full-access` offers no filesystem confinement.
- Audit metadata is bounded and older segments are dropped, so history is deliberately lossy; rotation across processes is best-effort. Post-outcome audit failures cannot revoke an executed action. Redaction is defense-in-depth, not permission to log secrets.