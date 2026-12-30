# Runtime operations contract (v0.3.0, task t7)

Status: implemented and verified on Windows with Node v24.24.0 and Git 2.54.0.windows.1. This document describes the integration layer; the pure engine contracts remain in [resource-governor-contract.md](resource-governor-contract.md) and [worktree-isolation-contract.md](worktree-isolation-contract.md).

## 1. What is integrated, and what is not claimed

The plugin now owns a `RuntimeOperations` coordinator. It turns configured budget rules into governor state, consumes the host's real per-member token projections, periodically proposes and enforces member-scoped stops, provisions selected-member Git worktrees, and exposes explicit checkpoint / integration / cleanup / recovery operations through the plugin runtime and an authenticated HTTP route.

Worktree isolation means a different working directory and a plugin-generated branch. It is **not** an OS sandbox or an access-control boundary. All worktrees share the repository object database and refs; a process with arbitrary filesystem permissions can still write outside its cwd. Budget enforcement asks the existing guarded `stopMember` control to cancel the offending member. It is not an immediate hard-kill guarantee.

Only Windows was exercised. POSIX paths, case-insensitive filesystems other than Windows, older Git versions without `merge-tree --write-tree`, and a live end-to-end host child launch were not probed by this task. The automated tests exercise the real coordinator, real HTTP handler, real temporary Git repositories and a real registered plugin tool runtime. The host gateway/auth middleware itself belongs to existing routes and is not reimplemented here.

## 2. Plugin configuration

`Config` accepts three optional fields (all schema-loose and strictly validated by the runtime instead of a shell):

- `budgets?: ResourceGovernorConfig` passed to the governor. Omitted means unlimited; usage, estimates, stall timing and the unlimited status are still reported. Limits and exact cost rules are specified by the resource-governor contract. Cost is an estimate unless explicit `modelRates` price the effective model; there is no invented price table.
- `worktrees?: { enabled?: boolean; members?: string[] } & Omit<GitWorktreeEngineConfig, 'repositoryRoot'>`. `enabled` defaults to false. When enabled, omitted `members` selects every active member; `[]` selects none. The primary repository is the captain workspace, resolved per team; `repositoryRoot` is not configured globally. State/pool defaults and Git safety options come from the worktree engine contract.
- `operations?: { stateDir?: string; budgets?: ResourceGovernorConfig; worktrees?: RuntimeWorktreesConfig; pollIntervalMs?: number }`. Normally only `pollIntervalMs` is needed here: top-level `budgets` and `worktrees` are forwarded automatically. The default poll interval is 2000 ms; accepted range is 50..3,600,000 ms. Invalid budgets, worktree options or interval reject runtime construction.

Example:

```jsonc
{
  "budgets": {
    "warningRatio": 0.8,
    "teamDefaults": { "maxTokens": 200000, "maxWallTimeMs": 3600000, "stallTimeoutMs": 300000, "stallGraceMs": 60000 },
    "members": { "alice": { "maxTokens": 50000 } },
    "modelRates": { "example-model": { "inputUsdPerMillion": 1, "outputUsdPerMillion": 2 } }
  },
  "worktrees": { "enabled": true, "members": ["alice", "bob"] },
  "operations": { "pollIntervalMs": 2000 }
}
```

Budget limits use the governor's validation (`maxTokens`, `maxWallTimeMs`, `stallTimeoutMs`, `stallGraceMs`, and `maxCostUsd` only when explicit rates exist). Numeric rates above are illustrative, not vendor prices.

## 3. Wiring into the real plugin

`src/index.ts` forwards the three config fields into `registerAgentTeamsTools` and mounts the operations route. `registerAgentTeamsTools` in `src/tools.ts` constructs one coordinator and attaches it to the runtime's existing lifecycle: `operations.start()` on mount, `operations.dispose()` on unload. The interval is unref'd. No clean build or desktop install was performed by t7.

`AgentTeamsRuntime` gains these methods:

```ts
operationsSnapshot(input: { workspace: string; teamId: string; nowMs?: number; includeRemoved?: boolean }): Promise<OperationsRuntimeSnapshot>
checkpointWorktree(input: { workspace: string; teamId: string; worktreeId?: string; memberName?: string; message?: string }): Promise<CheckpointResult>
prepareWorktreeIntegration(input: { workspace: string; teamId: string; worktreeId?: string; memberName?: string; target: string; expectedTargetCommit?: string }): Promise<IntegrationPlan>
integrateWorktree(input: { workspace: string; teamId: string; worktreeId?: string; memberName?: string; target: string; expectedTargetCommit?: string; message?: string }): Promise<IntegrationResult>
cleanupWorktree(input: { workspace: string; teamId: string; worktreeId?: string; memberName?: string; force?: boolean }): Promise<CleanupResult>
recoverWorktrees(input: { workspace: string; teamId: string }): Promise<RecoveryReport>
```

`operationsSnapshot` is read-only: budget view is `{ version: 1, teamId, generatedAtMs, budgets, worktrees }`; `budgets` is `{ configured, generatedAtMs, governance, enforcement }`; `worktrees` is `{ enabled, selection, selectedMembers, entries, recovery, enabledInRepository }`. Each worktree entry is `{ record, memberName, status, statusError? }`. `status` is `null` while cleanup is pending. `enforcement` reports interval, last tick time/error, executed action ids and action-specific errors. Snapshots never tick, settle or stop anyone. The periodic poll performs usage collection, ticking and enforcement. `RuntimeOperations.tickGovernance` and `budgetSnapshot` are public coordinator methods used by tests and available for embedding; they are not additional model tools.

### Worktree selection and dispatch

Only the scheduler's member `dispatchMember` path auto-provisions. The captain's cwd is never changed. For a fresh selected member, before LLM-route resolution/host spawn, `ensureMemberWorktree` captures the current base and provisions/reuses a `ready` record. The returned absolute `record.path` is passed as the final optional `worktreeCwd` argument to `spawnMember`; it reaches the host start request as optional `request.cwd` (`src/members.ts`, `src/harness-compat.ts`). The installed host subagent contract accepts optional child `cwd`; resolved/continuable sessions require an absolute directory. Unselected members and disabled worktree config omit `cwd` and keep the existing primary-directory behavior.

After the host assigns a child session id but before the first model step, the callback binds that id to the durable worktree workspace identity. After `writeTeam`, `onMemberSpawned` registers the member with its durable id and current task/attempt. If spawn or the durable registration fails, the existing guarded orphan cleanup runs; a ready worktree is retained rather than silently deleted. A warm/cold already-spawned member is never given a fresh checkout: a warm live agent must have a live cwd canonically equal to the durable ready record, otherwise dispatch fails with an explanation; a missing ready worktree for an existing spawned member is `member_worktree_missing` (retire and dispatch fresh). A retained provisioning/cleanup-pending/needs-attention record blocks a new dispatch for that member with `worktree_needs_attention` until explicit recovery/cleanup.

`ensureMemberWorktree` keys ownership by team id + member display name. The durable engine id/branch/path live in records; the host child id is recorded separately in the linked worktree's Git admin directory. `src/workspace-identity.ts` resolves any tool invocation whose cwd is a bound linked worktree back to the primary captain workspace, so `.agent-teams` team state stays canonical. The binding is in-memory plus `<linked-admin-dir>/agent-teams-workspace.json`, never in the checkout, so it does not dirty Git status. It is an identity bridge, not access control.

### Budget lifecycle and telemetry

- Registration/reset occurs on dispatch/spawn with the durable child id (a member with id `""` is not registered). New id registers epoch 0. A terminal status, changed attempt id, or changed open task id resets to a fresh budget epoch; a same-attempt redelivery/task metadata refresh does not. `lastAttempts` is in-memory, while the governor epoch/terminal state is durable, so a cold coordinator still resets terminal or changed-task epochs without counting new work as old usage.
- `readTokenTotals(memberId)` is wired in `src/tools.ts` to `readSessionTelemetry(ctx, id, { allowCold: false })?.tokenUsage`. The coordinator hashes no tokens itself. It maps cumulative host totals `uncachedInputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` into governor categories `input`, `output`, `cacheRead`, `cacheWrite`. Invalid/negative/non-safe-integer counters normalize to zero.
- The last cumulative totals per member are persisted in the budget sidecar. Each poll records only the positive delta; polling again with unchanged totals adds nothing. If any counter decreases, the new totals are treated as a reset session delta from that point. The effective model label is `activeModel || model || unknown` for rate lookup. Telemetry read failures warn and skip that poll; they do not fabricate usage.
- The scheduler calls `onMemberStatus(workspace, teamId, memberId, 'running' | 'idle')` when it observes genuine host status. `running` records both heartbeat and progress. `idle` with an open task is a parked attempt: only progress is recorded and the member stays nonterminal (paused work is not failed). `idle` with `member.stopping` settles `cancelled`; `idle` with no claimed/in-progress task settles `failed`, `cancelled` or `completed` from the latest assigned task. Polling alone never records progress or heartbeat.
- `stopMember` (including explicit user/model stop) canonicalizes the workspace, runs the existing guarded stop control, then calls `onMemberSettled(..., 'cancelled')`. The governor's stop callback calls that same `runtime.stopMember` with `requestId: 'budget-stop:' + action.id` and a reason listing exhausted reasons and summary. Only `action.target.memberId` is resolved and passed to `stopMember`; unrelated members are not stopped. Member ids/names are never interpolated into a shell.
- A successful stop settles that offending member `cancelled`; if the member is already gone, settlement still makes the proposal terminal. Before calling the handler the action id is recorded in the process-local `executedActions` set, so one epoch/action is attempted once per process. Handler failures go to `enforcement.actionErrors` and warnings; they are not retried automatically in that process. A successor coordinator can retry a nonterminal persisted governor action. Old terminal state cannot be revived by an unchanged poll.

### Budget persistence and corrupt-sidecar behavior

Each team has `<stateRoot>/<sanitizedTeamId>/operations-governance.json` (default stateRoot is `<primaryWorkspace>/.agent-teams`). It is version 1 `{ version, governor: ResourceGovernor.exportState(), telemetry: [{ memberId, totals }], updatedAtMs }`. Writes are serialized per coordinator, write a unique temp file then rename atomically. The canonical recovery checkpoint remains owned by t5; this sidecar is additive so restoring the governor does not require changing that schema.

On first access a missing sidecar creates a fresh governor. An existing sidecar is restored with the current validated budget config; invalid JSON, unsupported version/shape or a governor state incompatible with config fails closed as `RuntimeOperationsError` code `governance_state_corrupt`, status 409. The corrupt bytes are not overwritten. Unknown/missing teams are `team_not_found` 404. The sidecar records budgets and telemetry, not executed-action ids or worktree state; those have separate recovery semantics.

## 4. Worktree runtime behavior

`RuntimeOperations` wraps the repaired `GitWorktreeEngine` from t6/t15. It does not reimplement Git. The first worktree-enabled access for a primary workspace (dispatch, snapshot or operation) initializes the engine lazily once, then calls `recover()` and binds recovered ready owners as workspace aliases. It is not an eager filesystem scan at plugin load; no artifacts are created until a selected member is dispatched or a worktree operation is requested. If initialization/recovery fails, the cached attempt is removed and later access may retry; warnings surface through logger.

- Provisioning uses the selected member's stable owner key; a ready record is reused on later dispatch. Only a not-yet-spawned member can provision. Dirty user files in the primary checkout are never copied, reset, stashed or changed; the base is the captured commit. Git filters configured by an untrusted repository are neutralized as documented by the engine contract.
- `checkpointWorktree` delegates to the engine's explicit guarded checkpoint (clean tree is a no-op; conflicts refuse; messages validated). Integration never auto-checkpoints dirty work. Member-created commits on its owned branch remain available to the engine's diff/plan/integrate operations.
- `prepareWorktreeIntegration` plans against an explicit existing local branch and optional expected commit; `integrateWorktree` delegates guarded fast-forward/merge-only ref integration and records success. A checked-out target (including the primary branch) is refused; reviewed plan/handoff is the end of the automated path. Conflicts return the engine's `applied: false` conflict result without partial target/ref changes. Nothing pushes, tags or publishes.
- `cleanupWorktree` first refuses `member_active` (409) for a member that still has a live child id and is not removed, or is working/has an open claimed/in-progress task. Warm or stopped-retained children keep their cwd. After explicit member removal and quiescence, the engine's clean+merged guards still apply. `force: true` is never implied by the runtime: it must be supplied explicitly for that call and can discard dirty/uncommitted or unmerged plugin work; ownership/lock/unregistered-path guards still refuse. Removed tombstones stay readable with `includeRemoved: true`; default inventory hides them and still reports the last recovery summary.
- `recoverWorktrees` delegates once to the engine and refreshes bindings. Recovery never auto-forces dirty work: it adopts clean complete provisioning and ready health, reports issues, retries only a stored explicit cleanup authorization, and retains unmerged artifacts for decision. After recovery, the coordinator also forgets in-memory workspace aliases for every removed tombstone (including records recovered during lazy initialization), fixing stale cwd identity after a successful automatic cleanup. A worktree removed out-of-band and already absent/tombstoned reports `pathRemoved: false` honestly.

Complete state machine, force matrix, path/argv validation and error classes are in the worktree engine contract. Runtime validates operation-specific input shapes and adds `member_active`, `worktrees_disabled`, `worktree_not_found`, `member_not_found`, `invalid_request` errors.

## 5. Authenticated operations API

Path: `GET|POST /plugins/dsh-agent-teams/operations`, mounted via the plugin's authenticated web surface in `src/index.ts`; `createOperationsRoute` receives the existing `resolveTeamTarget`. A missing/foreign session-team target is 404 `team_not_found`. GET requires `sessionId` and `teamId`, optional `includeRemoved=true`, and returns the read-only combined snapshot. All responses are JSON with `cache-control: no-store`.

POST JSON requires `sessionId`, `teamId`, `action`:

| action | allowed action fields | runtime call |
| --- | --- | --- |
| `checkpoint` | `worktreeId` or `memberName`, optional `message` | `checkpointWorktree` |
| `plan_integration` | `worktreeId` or `memberName`, `target`, optional `expectedTargetCommit` | `prepareWorktreeIntegration` |
| `integrate` | same plus optional `message` | `integrateWorktree` |
| `cleanup` | `worktreeId` or `memberName`, optional boolean `force` | `cleanupWorktree` |
| `recover` | none | `recoverWorktrees` |

Unknown actions or unexpected fields are 400 `invalid_request`; `force` must be a JSON boolean. Errors are `{ error, code }`: runtime errors keep status (400/404/409), governor input errors map to 400 `invalid_input`, worktree input/config errors 400, `*not_found*` 404, Git command failure/unsupported Git 422, other ownership/dirty/unmerged/conflict/incomplete states 409. Unexpected failures warn and return only 500 `internal_error` without leaking stack/internals. Other methods are 405 with `allow: GET, POST`. Method/body-field validation is checked before any engine action.

## 6. Error and diagnostics summary

- `RuntimeOperationsError { code, status, message, cause? }`: validation/team/budget-corrupt and lifecycle guards listed above.
- `ResourceGovernorConfigError` / `ResourceGovernorInputError`: configuration or malformed telemetry/status input; the runtime maps the latter to HTTP 400.
- `WorktreeError` subclasses (input/config, not found, state, ownership, dirty, unmerged, provisioning, cleanup, integration, Git command/unsupported Git) retain their engine fields and map as described above. `runtime.recoverWorktrees` returns the engine report rather than throwing on individual retained issues.
- Logger warnings cover telemetry read failures, operations poll errors, budget stop refusal, and internal route errors. Budget `enforcement.actionErrors` and `lastTickError` are available to the GUI/API snapshot. Worktree refusal/start/complete/failure events remain in the engine's durable audit JSONL and optional observer.

## 7. Verification evidence

Test file `scripts/runtime-operations.test.mjs` imports built modules and uses real temporary Git repositories for worktree cases. Final run in the repository after all t7 source, built-module, test and documentation changes:

```text
$ node --test scripts/runtime-operations.test.mjs
ℹ tests 12
ℹ pass 12
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 28017.243
[node exit code 0]
$ pnpm typecheck
[exit code 0; server and client tsconfig --noEmit]
```

Earlier repeatability check before adding the final wiring smoke: three consecutive full runs of the then-11 tests each passed 11/11 with exit 0. One earlier run, immediately after the recovery-alias fix, transiently failed with ENOENT while listing the temporary fixture records directory between recovery completion and snapshot binding; it did not reproduce in the next full run, the three repeated full runs, or the final full run. The filesystem mutation audit of the pure engine found no removal of the records directory, so this is recorded as an unexplained one-off rather than declared fixed. See the task report for the exact stack context.

- Configuration/default honesty: invalid budget/worktree/poll options reject; disabled worktrees and omitted budgets report unlimited/estimate honestly; unknown team and invalid direct input error.
- Budget coordinator: warning at configured ratio, exhaustion proposes exactly one stable action for only the exceeding member, callback args and settlement, parked idle vs terminal idle, genuine progress/heartbeat timing, terminal silence, restart restore with unchanged cumulative totals charging nothing twice, changed totals charging only delta, changed attempt resetting the epoch and charging the new host totals once, corrupt sidecar fail-closed, and an actual unref'd background poll enforcing once.
- Authenticated operations handler: GET/POST validation, field allowlists, status/code mappings, no-store headers, unexpected-error redaction, direct real-runtime route requests exercising snapshots and snapshot read-only behavior.
- Real Git through the runtime: concurrent selected-member provisioning leaving dirty primary source/untracked files intact; explicit checkpoint; stale pin refusal; checked-out target refusal; clean fast-forward/merge; conflict with `applied:false` and no partial user/ref changes; active-member cleanup refusal even with force; merged clean cleanup; unmerged dirty guard and explicit force; tombstones; injected Git process failure retaining `cleanup_pending`; fresh coordinator automatic recovery of stored force authorization with stale alias removed, idempotent second recovery and tombstone cleanup. A wrapper logs argv and injects failures through the real engine's configured Git executable.
- Plugin runtime wiring smoke: `registerAgentTeamsTools` accepts the new config, returns the operations methods, confirms read-only snapshot does not invent members/artifacts, and refuses checkpoint/recovery when worktrees are disabled without initializing Git.

Limits of that evidence: the coordinator tests use deterministic clocks and in-memory token totals; the real host projection mapping is a thin adapter, not a live long-running model session. The plugin wiring smoke does not spawn a real child model or probe the desktop host gateway. Real multiple independent OS processes racing on the same sidecar were not stress-tested; writes are serialized in-process and rename-atomic. Worktree recovery/cleanup failure behavior is inherited from the separately verified pure engine and re-exercised here through injected process failure.