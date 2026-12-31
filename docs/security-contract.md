# AgentTeams security modes, member approvals, sandbox reporting and audit

Status: backend contract for AgentTeams v0.3.0 (task t4), extended by v0.4 hardening in section 8 (task t3). Applies to the DeepSeek Harness plugin `@nanmicoder/dsh-agent-teams`. The default mode is deliberately backward compatible; hardened enforcement is opt-in by the owner.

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

## 8. v0.4 hardening extensions (task t3)

This section is the v0.4 contract for the additive hardening modules. Sections 1–7 remain the v0.3 baseline; where this section says "extends" or "supersedes", this section wins. Standard mode and existing `snapshot.sandbox` fields are unchanged.

### 8.1 Hash-chained, tamper-evident audit (`src/security-audit.ts`)
- Each new record keeps `version: 1` and the metadata fields above and additionally carries `seq` (contiguous from 1 across retained segments), `prev` (previous record hash, or 64 zeros as genesis) and `hash` (SHA-256 over the canonical record without `hash`). The chain spans rotations: `.1.jsonl` etc are verified oldest→newest followed by the active segment. `hashAuditRecord` is exported for independent checks.
- `.security-audit-anchor.json` records the chain high-water mark (last seq/hash, segments dropped) so deletion of the newest segment or whole-chain truncation is detectable. `.security-audit.lock` serializes append/rotate/anchor update across processes; it is a lock file with stale-lock recovery, not a distributed consensus service. Aux files deliberately do not use the `security-audit` prefix so old readers ignore them.
- `readSecurityAudit(stateRoot, { teamId?, limit? })` keeps its exact `{ events, stored, truncated }` shape and tolerant legacy reads. `verifySecurityAudit(stateRoot)` returns `{ status: 'empty' | 'legacy' | 'intact' | 'tampered', ... }` with bounded issue diagnostics (seq gap, bad prev/hash, malformed record, anchor/segment mismatch). Legacy records without chain fields verify as `legacy`; they are not claimed intact. Rewriting the whole chain **and** the anchor by someone with write access to the state directory is not detectable without an external trusted witness; this is tamper-evident, not tamper-proof.
- Appends remain local synchronous file writes under a lock and are bounded per record/segment. Rotation still drops oldest segments (retention is lossy by design; the anchor records how many were dropped). Any edit to a retained byte, deletion from the middle, or deletion of the active tail breaks verification.
- Redaction (`redactSecrets`, `redactAuditText`) remains bounded and defense-in-depth: bearer/basic tokens, URL userinfo, assignments for key/token/secret/password/authorization and generic `*key` names, known key prefixes, control characters. It is not a DLP guarantee; metadata still must never contain credentials.

### 8.2 Approval previews (`src/security-hardening-preview.ts`)
- `buildApprovalPreview({ toolName, arguments, workspaceRoot }, options?)` returns `{ kind: 'file_change' | 'command' | 'generic', riskLevel, riskSignals, summary, preview, truncated, redactions }`; `formatApprovalPreview` renders the human-readable block. Output is bounded by line count/length.
- File tools (`write`/`edit`/`apply_patch` and str_replace-style args) produce a **redacted unified diff** (including add/delete/rename signalling, sensitive-path, overwrite and multi-file risk labels). Binary content is omitted with a `binary_content_omitted` signal and note; it is never emitted raw. Shell tools produce a bounded redacted command plus heuristic risk labels (pipe-to-shell, download-and-execute, encoded/obfuscated command, recursive delete, privilege escalation, credential access, destructive git, etc.); heuristics are advisory labels, not a parser guarantee. Unknown tools fall back to bounded scalar rendering, never structured dump.
- In hardened mode the approval `ask.reason` keeps its original first sentence and appends the redacted preview. Previews never auto-approve: every risky call still returns the host `ask` decision and each call is decided by the host ApprovalService. Preview text is not persisted in audit.

### 8.3 Network allowlist policy metadata (`src/security-hardening-network.ts`)
- Optional `security.networkPolicy` (`allowedHosts`, `allowedSchemes` default `['https']`, `allowOpaqueTools`) is validated strictly (unknown fields rejected). Default action is deny. Host rules are exact hostnames or `*.example.com` subdomains only (no wildcard IP/localhost, no userinfo/port tricks); scheme and effective port must match. Options expose `allowPrivateAddresses` metadata only.
- `configureNetworkPolicy(policy | undefined)` on the runtime supplies policy to `createNetworkEnforcementHook`. In hardened mode a `network`-risk call whose extracted URL targets do not all match is denied before `next`/approval with code `AGENT_TEAMS_NETWORK_DENIED` and audited. A call containing no URLs passes policy evaluation only as far as the hook is concerned and still follows the normal risk path; opaque network tools are denied unless `allowOpaqueTools: true`.
- Honest scope: URL extraction is heuristic over tool arguments. This is an AgentTeams pre-hook policy for host tools it mediates, **not** an OS firewall, DNS rebinding defence, proxy, or enforcement inside shell/child processes. Shell-classified tools are intentionally not URL-filtered; hosts that need network isolation must enforce it outside this layer (the Windows ACL sandbox does not restrict network).

### 8.4 Per-team secret reference and lease broker (`src/security-hardening-secrets.ts`)
- Durable store per team: `<stateDir>/security-secrets/<teamId>/security-secrets.json`, mode `0600`, atomic replace under `.security-secrets.lock`. It stores **references and leases only — never secret values**. `registerSecretReference` accepts providers `env` / `host` / `vault` / `opaque` with validated locators (env name `[A-Z][A-Z0-9_]{1,127}`, `host://`, `vault://`, `ref://`), rejects assignment syntax, whitespace, redaction-looking values, high-entropy literal-looking locators and unknown fields (including a `value` field). Bounds: 200 references, 1000 leases.
- `issueSecretLease` binds a reference to a required `agentId` plus optional `taskId`, with TTL default 5 min (max 24 h) and maxUses default 1 (max 1000). `useSecretLease` requires matching agent/task, rejects revoked, expired (at `now >= expiresAt`) and exhausted leases without consuming a use on failure, and returns the locator reference only — this broker does not resolve or inject plaintext values; resolution belongs to a trusted host resolver. `revokeSecretLease`, `listSecretLeases` (locator hidden), `summarizeSecretStore` and `readSecretStore` are exported; failures use `SecretBrokerError.code`.
- Runtime API on `TeamSecurityRuntime`: `registerSecretReference(teamId, request)`, `issueSecretLease`, `useSecretLease`, `revokeSecretLease`, `listSecretLeases`. Broker operations append metadata-only audit events (`secret_reference_registered`, `secret_lease_issued`, `secret_lease_used`, `secret_lease_denied`, `secret_lease_revoked`) with tool `secret-broker`; locator names/references are not written to audit. In hardened mode an audit failure on issue revokes the lease; on use it revokes the lease and returns `LEASE_REVOKED`. Snapshot exposes only summaries/public views (`snapshot.secrets`).
- Limits: the broker is a reference/lease control plane under the host state directory, not a vault/KMS or a guarantee about child processes, environment variables, logs or model context. Anyone with filesystem read access to a value's actual provider remains outside its control.

### 8.5 Host sandbox adapter (`src/security-hardening-sandbox.ts`)
- `describeHostSandbox(surface, { configuredMemberMode?, signal? })` reports host capabilities in the same `SandboxCapabilitySnapshot` shape from real `sandbox.describe()` (no functional execution claim). `assessHostSandbox(snapshot, requirement, options?)` returns `{ satisfied, code, reasons, platform, runner, enforcement, windowsLimitations }`; requirement `'confined'` needs an available runner with a recognised enforcement, mounted sandbox policy, fs+shell sandbox modes and a non-`danger-full-access` member mode; `'full'` additionally requires `enforcement === 'full'`. Failure codes include `NOT_REQUIRED`, `READY`, `UNAVAILABLE`, `SERVICE_MISSING`, `MODE_UNSAFE`, `PARTIAL_ENFORCEMENT`.
- `confineMemberArgv(surface, argv, policy, options?)` calls the real host `provider.confine(argv, policy)` and returns `{ ok: true, argv, ... }` only after validating the result (argv actually changed, valid enforcement, denial signatures and runner failure rules present; `full` requirement rejects partial). Otherwise `{ ok: false, code/assessment, no argv }` — callers must not fall back to unconfined execution. `danger-full-access` policy is refused.
- Config: `security.requireHostSandbox: 'confined' | 'full'` is accepted only in hardened mode. When set, every mediated member call is gated before approval/execution and denied `AGENT_TEAMS_SANDBOX_UNAVAILABLE` if assessment is unsatisfied (including missing `sandboxPolicy`/fs/shell services or partial enforcement under `'full'`). Without this opt-in, hardened mode keeps its v0.3 approval-only semantics and only reports capability gaps. Snapshot gains top-level `hardening` (requirement, host snapshot/assessment, previews with `autoApproval: false`, audit integrity summary/note), `network` and `secrets`; `snapshot.sandbox` keys are unchanged.
- **Windows honesty:** the real 0.4.1-alpha.1 `LocalSandboxProvider` describes `runner: 'windows-acl'`, `enforcement: 'partial'`. Windows ACL confinement restricts child-process writes/deletes to workspace plus private temp; it is not read confinement and does not restrict network, processes or credentials. Hard links alias file objects; workspace ACL grants are standing and survive provider disposal (only the temp grant is revoked). Network allowlisting above is therefore not backed by OS network isolation on this platform.

### 8.6 Evidence and residual limits for v0.4
- `node --test scripts/security-hardening.test.mjs scripts/team-security.test.mjs` → 27 pass, 0 fail (17 new hardening tests + 10 existing v0.3 tests). `npx tsc -p tsconfig.json --noEmit` exit 0.
- `node scripts/probe-real-host-hardening.mjs` mounts the extracted real `LocalSandboxProvider` in a minimal Cordis context and prints JSON. Observed on this Windows host: real `describe()` available (`windows-acl`/`partial`); in that minimal context fs/shell/sandboxPolicy are not mounted, so assessment is unsatisfied (`AGENT_TEAMS_SANDBOX_SERVICE_MISSING`) and hardened `requireHostSandbox` fails closed; real `confine()` returns wrapped runner argv (`dsh-sandbox-windows-acl/lib/runner.js`, denialSignatures 4, runnerFailureRules 1). Actual confined child execution could **not** be verified from the extracted host tree: spawning the wrapped argv exited 127 with `windows-acl-run: Cannot find module 'koffi'` (native dependency absent from extracted packages and Desktop `app.asar.unpacked`). No outside file was created — the runner failed closed. This is an environment limitation, not evidence of working ACL enforcement; full Desktop/profile integration E2E belongs to the release/dogfood task.
- `node scripts/probe-real-host-security.mjs` (v0.3) still exits 0 with its original in-process approval and sandbox **stub** services; that sandbox part is not real-host evidence. The new probe above is the only real provider probe and reports its own limits.
- Not covered here: replacing DSH Desktop's approval UI/dialog or policy engine, OS-level network/firewall enforcement, secret value resolution/injection, tamper-proof audit against an actor who controls the entire state directory, and cross-machine distributed locking.