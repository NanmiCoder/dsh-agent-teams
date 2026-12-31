# Runtime observability contract (v0.4.0)

This document describes the shipped integration surface for correlated AgentTeams traces and durable usage budgets. It builds on the pure [trace store](trace-contract.md) and [usage budget ledger](usage-budget-contract.md) contracts; this layer wires those modules into a live plugin runtime, persists enforcement decisions, and exposes authenticated read-only HTTP views.

## 1. Scope and compatibility

- Observability is opt-in through the plugin configuration key `observability`. With no `observability` block, tracing is disabled and budgets are disabled: no trace directory, ledger, action journal, timers, or files are created, and legacy v0.2/v0.3 behavior is unchanged.
- Enabling `observability.traces.enabled` adds trace emission. Enabling `observability.budgets` (even `{}`) adds usage metering and budget polling. Enabling tracing does not turn on budgets, and enabling budgets does not turn on tracing.
- The integration is implemented in `src/runtime-observability.ts` (`RuntimeObservability`), `src/observability-routes.ts` (two GET handlers), and their wiring in `src/tools.ts` and `src/index.ts`. No existing tool name, task model, team file, or scheduler contract is changed.
- All trace, ledger, and action-journal state is local to each workspace state root. Nothing is uploaded.

## 2. Configuration

```jsonc
{
  "observability": {
    "traces": {
      "enabled": true,
      "dir": "traces",              // relative to each state root; safe path segments only
      "maxSegmentBytes": 4194304,  // store defaults apply when omitted
      "maxSegments": 16,
      "maxEventBytes": 65536,
      "maxQueryLimit": 500         // 1..100000; store enforces it
    },
    "budgets": {
      "budgets": [
        { "scope": "team", "id": "alpha", "maxTokens": 500000, "onWarning": ["notify"], "onExhausted": ["notify", "pause", "downgrade_model"], "downgradeModel": "economy-model" },
        { "scope": "project", "id": "default", "maxCostUsd": 25, "onExhausted": ["notify", "stop"] },
        { "scope": "day", "id": "default", "maxTokens": 2000000, "onWarning": ["notify"] }
      ],
      "modelRates": {
        "frontier-model": { "inputUsdPerMillion": 3, "outputUsdPerMillion": 15 },
        "economy-model": { "inputUsdPerMillion": 0.5, "outputUsdPerMillion": 1.5 }
      },
      "warningRatio": 0.8
    },
    "projectId": "default",
    "pollIntervalMs": 2000,
    "estimateCharsPerToken": 4
  }
}
```

The example above is illustrative and valid under the ledger grammar: `team` rule ids are team ids (here `alpha`), `project` rule ids are project ids (here the configured `projectId`), and `day` ids are `default` or a UTC `YYYY-MM-DD` date. The authoritative budget/rate-card grammar, bounds, and model-rate field names (`inputUsdPerMillion`, `outputUsdPerMillion`, and optional cache rates) are in [usage-budget-contract.md](usage-budget-contract.md). Runtime-specific rules:

- `observability` accepts only `traces`, `budgets`, `projectId`, `pollIntervalMs`, `estimateCharsPerToken`; unknown keys are rejected with `ObservabilityConfigError` (`invalid_config`).
- `traces` accepts only `enabled`, `dir`, `maxSegmentBytes` (1024..1073741824), `maxSegments` (1..10000), `maxEventBytes` (256..16777216), `maxQueryLimit` (1..100000). `dir` defaults to `traces`; it must be a relative POSIX-style path of at most 200 characters using `[A-Za-z0-9._-]` segments, with no empty, `.` or `..` segments, backslash, colon, or drive/root prefix.
- `pollIntervalMs` defaults to `2000`, range `200..3600000`. `estimateCharsPerToken` defaults to `4`, range `1..64`. `projectId` defaults to `default` and is used only for rules with `scope: "project"`.
- Budget configuration is validated with the ledger's own validator; invalid rules, caps, rates or `warningRatio` fail plugin configuration with `invalid_config` instead of silently disabling enforcement.
- A ledger already on disk is reopened with its original cap definitions. Changing a cap for the same rule is reported as `config_mismatch`; configuration cannot reset or raise an existing budget in place.

## 3. Live wiring

`AgentTeamsRuntime` constructs one `RuntimeObservability` from the resolved plugin config and starts/disposes it with the plugin's `ctx.effect` lifecycle.

| Source | Wiring |
| --- | --- |
| Session events | The plugin root subscribes to host `session/event`; the listener passes `(session.id, event)` to `handleSessionEvent`. |
| Agent lifecycle | Host `agent/status` becomes a `status` trace (`agent-<status>`) for a session bound to a team. |
| Request settlement | Host `agent/request-error` and optional `agent/request-finish` waterfall listeners observe a failed/settled request and always delegate to `next()`. Hook failures are caught and logged at debug level; they never veto a request. |
| Durable team events | The existing team-event tap mirrors append events through `recordTeamEvent`; plugin-owned transitions call `recordRuntimeStatus` at member dispatch, dispatch failure, spawn, stop, pause, resume, and budget actions. |
| Usage | Recognized `assistant/message` and fallback `turn/end` events are recorded against the team ledger for the team owning the session. |
| Budget executors | `pauseTeam`, `stopTeam`, `downgradeModel`, and `notify` are supplied by `tools.ts`; `listRoots` enumerates workspace registry roots plus live agent working directories that contain teams. |

Under the inspected host `0.2.1-rc.2` event model, an untagged root `ctx.on` listener is admitted to scope-carried dispatches (the plugin context is unscoped). This was verified by source inspection of the installed `@deepseek-ai/cordis` and `@deepseek-ai/dsh-scope` packages and by unit tests with synthetic hooks, not by observing a live Desktop provider stream.

## 4. Trace event coverage

Every emitted record goes through `TraceStore.append` and is subject to its validation, size limits, metadata-only sanitization, secret redaction, and durable segment rotation. Trace timestamps are epoch milliseconds from the runtime clock.

### 4.1 Session-derived records

| Host event / condition | Trace `kind` | Status | Correlation | Metadata / notes |
| --- | --- | --- | --- | --- |
| `assistant/message` | `model` | `ok`, or `cancelled` when `interrupted: true` | `requestId = traceRequestIdForStep(sessionId, turn, step)` | `phase: message`, `usageSource: actual|estimate`, `outputChars`, estimate counts or actual usage fields. Charges the request once. |
| `assistant/attempt` | `model` | `error` | step `requestId` | `phase: attempt`, `usageSource: none`. A failed/cancelled attempt with no committed message is not charged here. |
| `turn/end` when no assistant message was committed for the open step | `model` | `cancelled` for aborted/interrupted, `error` for error/blocked, otherwise `ok` | step `requestId` | `phase: turn-end`, estimate with output 0; charges one fallback estimate. |
| `agent/request-error`, `agent/request-finish` | `model` | `error` | `requestId` from payload/current step | `phase: request-error|request-finish`, sanitized `errorCode`. Trace only, never a usage charge. |
| `agent/status` (bound session) | `status` | `ok` | team/member/task/attempt binding | `state: agent-<status>`, `phase: agent-status`. |
| `tool/call` | `tool` | `pending` | `spanId` = sanitized `callId` (or a generated `tool-…` id if absent); `requestId` and `parentSpanId` = current step request id, when a step is open | `phase: call`; raw arguments are never stored, only a string argument's character length feeds the estimate. |
| `tool/result` | `tool` | `ok`, or `error` when the result carries an error code | `spanId` derived from the result's call id when present (shared with the matching call); `requestId` of the step open at result time, when any | `phase: result`, optional `durationMs` when the matching call was observed, sanitized `errorCode`. Result content is never stored; its character length is added to pending input characters for a later estimate. |
| `llm/retry` | `retry` | `pending` | `requestId = traceRequestIdForStep(sessionId, turn, step)` | `phase: scheduled`, `retryIndex`, sanitized `errorCode` (default `retry`), optional `delayMs`, `maxRetries`, `retryId`. |
| `llm/retry-started` | `retry` | `ok` | same retry request id derivation | `phase: started` and the same optional retry fields; no extra usage charge. |
| `approval/asked` | `approval` | `pending` | `approvalId`, current step `requestId` when a step is open | `phase: asked`, optional `toolName`. |
| `approval/decided` | `approval` | `ok` approved, `error` denied, `cancelled` expired, `pending` otherwise | `approvalId`, current step `requestId` when a step is open | `phase: decided`, normalized `decision`, optional `durationMs` when the ask was observed. |

Step correlation uses the host's turn/step coordinates plus the session id, so the same turn/step maps to the same request id on replay or after a restart (the runtime does not itself persist per-step bookkeeping across process death). Per-session bookkeeping (current step, tracked tool calls and approval start times, accumulated input characters) is performed synchronously when the event arrives; trace writes are then serialized per session and per state root so ordering is preserved even when the host emits events back-to-back. A committed `assistant/message` marks the step recorded, which prevents `turn/end` from charging a second estimate. `turn/end` clears per-step transient state.

### 4.2 Durable team and runtime transitions

`recordTeamEvent` recognizes these host team events:

- `agent-teams/member-added`, `member-removed`, `team-created`, `team-resumed`, `team-halted`, `team-deleted`, `plan-discarded` produce `status` records with `state` equal to the event suffix (for example `member-added`, `team-halted`). Member name/role are carried as sanitized identifiers where provided.
- `agent-teams/task-created`, `task-updated`, `task-amended` produce `task` records with `taskId`, optional `memberId`/`attemptId`, `taskAction` (`created`, `claimed`, `started`, `completed`, `failed`, `cancelled`, `requeued`, `amended`), and safe metadata (`taskStatus`, `assignee`, `verdict`, `retryCount`, `retryCode`, amended `fields`). Task status maps to trace status `ok`/`pending`/`error`/`cancelled`.
- Message bodies, plans, task descriptions, and tool payloads are not copied into traces; only listed identifiers, statuses, counters, timing and character counts are recorded.

Plugin-owned `status` records include `member-dispatched`, `member-spawned`, `member-stopped`, `team-paused`, `team-resumed`, `budget-rearmed`, and one `budget-<kind>` record per attempted budget action. An applied action has trace status `ok`, an unapplied executor result has `skipped`, and an executor exception has `error`. Done/skipped budget records carry metadata `actionKind`, `budgetScope`, `budgetScopeId`, `budgetRuleId`, `budgetState`, `budgetReasons`, optional `detail` and `suggestedModel`; the error record carries `actionKind`, `budgetScope`, `budgetState`, and `detail`. Failures inside tracing are bounded to at most 100 diagnostics with codes `trace_store_unavailable`, `trace_append_failed`, `ledger_unavailable`, `usage_record_rejected`, `usage_record_failed`, `poll_failed`, `journal_corrupt`, `notify_failed`, and `action_failed`, and never throw into host pipelines.

### 4.3 What is intentionally not traced

- Streaming deltas, token-by-token output, user/system prompt text, tool arguments/results, approval prompt bodies, plan text, message contents, and arbitrary metadata are not recorded.
- Provider HTTP requests are not intercepted. Only host session events, host agent events, and durable AgentTeams transitions listed above are mapped. A custom host adapter or non-emitting tool that bypasses these hooks produces no record.
- `assistant/attempt` is visible as a failed model trace but has no usage payload in this host contract, so an attempt that produced no committed message is represented by the single fallback estimate (if any) at `turn/end`.

## 5. Usage metering

### 5.1 Actual provider usage

When `assistant/message` carries `usage` with non-negative safe-integer `inputTokens` and `outputTokens`, the runtime records `source: "actual"`. Optional `cacheReadTokens`, `cacheWriteTokens`, and `reasoningTokens` are accepted (default 0). The host's `TokenUsage` fields are disjoint: uncached input, output, cache read, and cache write are kept separate in the ledger, and total tokens are their sum. Raw provider usage fields are also copied to trace metadata after validation. `reasoningTokens`, when present, describes output already counted in `outputTokens`; it is not added again to the ledger total. The observed model/provider are taken from the message, event, or latest request/context.

Actual usage is authoritative only as reported by the adapter. The runtime does not estimate cache tokens beyond a missing `usage` block, and it never claims a value is billed cost: ledger cost is always a rate-card estimate and is absent/unpriced for models without configured rates (see the ledger contract).

### 5.2 Estimate fallback

When the event exposes no usable `usage`, the runtime estimates tokens from characters:

- `plannedInputChars` for a step is snapshotted at `step/start` from pending input characters accumulated since the previous step start (or session start): user-message structured content plus any intervening tool activity below. Pending input is then cleared and refilled by later events.
- During a step, a string `tool/call` argument contributes its raw string length and a `tool/result` contributes the structured content length. `turn/end` clears pending input. Thus tool characters observed in one step are planned input for a later step, not retroactively for the step already open.
- input = `ceil(plannedInputChars / estimateCharsPerToken)`; output = `ceil(messageContentChars / estimateCharsPerToken)`, where `messageContentChars` is counted from the committed assistant message's structured fields. Each accumulator is capped at 20,000,000 characters to bound memory.
- The number of characters is counted from string fields (`content`, `text`, `thinking`, `reasoning` and similar nested text) over at most six levels; the text itself is discarded immediately. Estimate traces carry `usageSource: "estimate"` and `estimatedInputTokens`/`estimatedOutputTokens`; the metadata label makes the fallback explicit.

### 5.3 Reconciliation and no-reset rules

Both actual and estimated usage are recorded under the step's stable `requestId` into `usage-budget-ledger.json` via the ledger's normal record path. The ledger owns reconciliation:

- an estimate followed by an actual for the same request replaces the estimate with the actual amount (`reconciled`), never adds both;
- a duplicate actual is rejected as a duplicate and not charged again;
- a late estimate after an actual is ignored;
- a rejected record surfaces a `usage_record_rejected` diagnostic; successful records (including replacement) do not create diagnostics. Ledger record exceptions surface `usage_record_failed`, ledger-open failures `ledger_unavailable`, and ledger failures fail closed for enforcement and never trigger a reset.

In the live event path, an `assistant/message` carrying actual usage records the actual directly. If it carries no usable usage, it records one estimate for that step's request id. A `turn/end` fallback estimate is for that turn's open step only. A later assistant message belongs to a new host turn/step and therefore a new request id; it does not replace the earlier fallback. The ledger's estimate-to-actual replacement applies when both reports carry the same identity, as tested directly against the ledger and runtime record path.

There is no reset/zero route, tool, or hook in this integration. Reopening state roots, reloading the plugin, and explicitly resuming a paused team all reopen the existing ledger and its accumulated usage.

## 6. Budget evaluation and enforcement

The runtime polls each discovered state root on the configured interval (and tests can call `pollBudgets(atMs)` directly). Polling is single-flight: a concurrent or re-entrant poll returns `{ ran: false, reason: 'poll_in_progress' }`; disabled/disposed runtimes return `disabled`/`disposed`.

Each poll:

1. Opens/reopens that workspace's `usage-budget-ledger.json` and calls `ledger.tick(now)`. The ledger computes team/project/day scopes, warning and exhausted thresholds, and deduplicated pending actions.
2. Restricts actions to scopes that are currently active, and applies each rule only to teams it targets: a `team` rule only to its team id, a `project` rule only to teams whose effective project id matches (per-team override or `observability.projectId`), and a `day` rule to all non-staged teams in that state root. Staged teams and teams with `halted: true` are skipped.
3. Reads the durable action journal `usage-budget-actions.json` in the state root and executes journal-eligible actions through the injected executors.

### 6.1 Action executors

| Action | Runtime behavior |
| --- | --- |
| `notify` | Always records an in-memory notice (latest 50, surfaced in status). If a notifier is provided, it is awaited and logs a warning; a notifier failure is diagnosed as `notify_failed` but the notice itself counts as applied. |
| `pause` | Calls the runtime's team pause path, which advances runtime control to paused through the existing durable pause mechanism and pauses running work. If the team is already paused, partial, or pausing the action is accepted as `already_suspended`. Without an executor the outcome is `skipped`/`executor_unavailable`. |
| `stop` | If the captain is live, uses the existing team work-halt path; otherwise atomically halts the durable team state (setting `halted`, cancelling unfinished tasks) and cancels still-live member agents. Already halted reports `already_halted`. Missing executor is skipped. |
| `downgrade_model` | Requires an action `suggestedModel` from the ledger's evaluation of the rule's `downgradeModel`, an executor, a team that is not halted, effective runtime control status exactly `paused` or `partial`, and at least one non-removed member. The runtime tries each active member's current provider first (then other providers already in use) through `ctx.llm.resolveCallConfig` for that suggested model. If any active member cannot resolve a provider, the outcome is skipped (`downgrade_model_unavailable:<model>`). Otherwise it calls the existing budget runtime `switchModels` path. Applied is true only when that call returns `ok: true` (`detail: downgraded_members=<n>`); a non-ready runtime, halted team, running team (`team_not_paused:<status>`), missing member, switch failure, or thrown error leaves the outcome skipped/failed with its detail. A skipped outcome remains journal-eligible for retry on a later poll. |

An executor exception is caught, produces an `action_failed` diagnostic and an error status trace, and journals the action `failed`. Notification/status reporting around an action is isolated from the host scheduler and task loop.

### 6.2 Durable action journal and idempotency

`usage-budget-actions.json` has schema `agent-teams-usage-budget-action-journal`, version 1, per-team `{ epoch, latched, actions, updatedAtMs }`. Each action id mirrors the ledger's deterministic action id. The journal is rewritten atomically (temp file + rename) after a journal re-arm and after every executed action outcome.

- An action journaled `done` or `failed` is never retried in the current epoch: a repeated ledger action cannot double-notify, double-pause, or double-stop. A `done` pause or stop also sets `latched: true` for that team.
- An action journaled `skipped` (executor unavailable, downgrade while running/no model, not paused) did not apply and remains eligible for retry on the next poll. Repeated skipped records are visible as status traces.
- A latched team is not actioned again while it remains suspended. The poll skips staged teams and teams with durable `halted: true` before any actioning. If a latched team is instead observed with effective runtime control status `running` (for example after an operator explicitly resumes it), the next poll advances only that team's journal to a new epoch with an empty action map and clears the latch, emitting a `budget-rearmed` status trace with `reason: explicit-resume`. This re-arms enforcement if the same still-exhausted durable budget applies again; it does not reset or forgive usage, caps, or ledger state.
- A restart reloads the ledger and journal from disk. A previously latched pause/stop therefore does not execute again after restart; an explicitly resumed team re-arms from the persisted suspended/running control state rather than from process memory.
- If the action journal is malformed or invalid, enforcement for that state root fails closed (`journal_corrupt` diagnostic, no actions executed) rather than risking duplicate stops. Ledger invalid-state/config-mismatch/lock faults likewise surface diagnostics and leave state untouched.

## 7. Authenticated HTTP read surface

Two exact routes are registered on the same authenticated web server wrapper used by the rest of the plugin:

- `GET /plugins/dsh-agent-teams/observability` — scoped status/traces/budget views.
- `GET /plugins/dsh-agent-teams/observability/export` — downloadable canonical trace bundle or budget report.

Both are `GET` only; other methods return `405 { error: 'method not allowed', code: 'method_not_allowed' }` with `allow: GET`. Every response uses `cache-control: no-store` and JSON content type. Authentication and owner authorization are enforced before either handler by the shared `authenticatedWebRoutes(rawWebServer, () => ctx.get('connection'))` wrapper. It answers `401 unauthorized` when authentication rejects or is invalid or the caller's signal is aborted, `403 forbidden` for an authenticated non-owner principal, and `503 authentication unavailable` when the host authentication gate is absent or fails closed as unavailable. Routing additionally requires the caller's `sessionId` to own the target team: the live captain session, or (for a cold captain) a persisted team whose `captainSessionId` matches. Non-captains receive `404 team_not_found` and cannot read another team's trace or budget data by guessing `teamId`.

### 7.1 Common query parameters

Both endpoints require trimmed `sessionId` (at most 256 characters) and `teamId` (at most 160 characters). Missing values return `400 invalid_request` (`sessionId and teamId are required`).

### 7.2 Read view (`/observability`)

`view` defaults to `overview` and must be one of `overview`, `status`, `traces`, `budget`. Responses include `schema: "agent-teams-runtime-observability"`, `version: 1`, `generatedAtMs`, `teamId`, and the resolved `stateRoot`.

- `view=status` returns `status`: tracing config, budget runtime state (enabled, projectId, pollIntervalMs, running, lastPollAtMs, lastPollError, per-root evaluation summaries/action ids), diagnostics, and notices.
- `view=traces` returns `traces: { enabled, records, nextCursor, hasMore, diagnostics }`. Records are read from the team's state-root trace store; disabled tracing returns an empty disabled page.
- `view=budget` returns `budget: { enabled: false }` when budgets are disabled, otherwise `{ enabled: true, ... }` with the ledger's durable report for the state root (scopes, rules, usage, state, estimated cost/lower-bound markers, pending actions). The report is read-only; viewing it never ticks or mutates the ledger.
- `view=overview` (default) combines `status`, `traces`, and `budget`. Diagnostics are limited to those with no state root or the resolved root; notices are limited to the resolved root.

Trace filters (comma-separated lists accept at most 32 values, first query parameter only): `kinds` from `model|tool|retry|approval|task|budget|status`, `statuses` from `ok|error|cancelled|pending|skipped`, text equality filters `memberId`, `taskId`, `attemptId`, `requestId`, `spanId`, `parentSpanId` (each at most 256 characters), inclusive epoch-ms bounds `from` and `to`, `afterSeq`, `limit` (route accepts 1..1000; if the trace store's configured `maxQueryLimit` is smaller, the store rejects a larger limit as `400 invalid_query`), and opaque `cursor` (bounded by the route's 256-character text-parameter limit). The request's `teamId` is always forced onto the query so a crafted filter cannot widen scope to another team. Trace store query validation remains authoritative for cursor/limit semantics.

### 7.3 Export (`/observability/export`)

`format` defaults to `traces` and must be `traces` or `budget`.

- `format=traces` parses and validates the same trace filter syntax, but only the non-pagination filters are passed to export (`limit` and `cursor`, if supplied and valid, do not paginate an export). It returns the store's canonical `agent-teams-trace-bundle` JSON (schema, version, digest, event count, first/last seq, ordered events), with `content-disposition: attachment; filename="agent-teams-<safeTeamId>-trace-bundle.json"`, `x-agent-teams-trace-events: <eventCount>`, and `x-agent-teams-trace-schema-version: 1`. The safe filename uses only `[A-Za-z0-9._-]`, truncated to 120 characters. Disabled tracing returns `404 trace_export_unavailable`.
- `format=budget` returns the ledger's canonical exported report text with `content-disposition: attachment; filename="agent-teams-<safeTeamId>-budget-report.json"`. Disabled budgets return `404 budget_export_unavailable`.
- A trace bundle digest is a SHA-256 integrity/detection value over the exported content, not a signature or proof of origin. Both exports are read-only.

### 7.4 Error model

Errors are JSON `{ error, code }`. The handlers return validation messages or fixed messages, not stack traces; unexpected failures are reduced to a fixed message, and ledger failures use a fixed message instead of the raw ledger error:

- `400 invalid_request`: malformed/missing parameters, unsupported view/format/filter value, wrong list shape/length, oversized text parameter or limit.
- `404 team_not_found`: caller is not the owning captain or the team/root cannot be resolved for that caller. `404 trace_export_unavailable` / `404 budget_export_unavailable`: corresponding feature disabled.
- Trace-store errors: `400` with the original code for `invalid_query` or `invalid_bundle`; `503 lock_timeout` when its local lock cannot be acquired; `409` with the original store code for other store conflicts.
- Ledger errors: `400 budget_invalid_input` for invalid input; `503 budget_lock_timeout` when its local lock cannot be acquired; `409 budget_<code>` for other ledger faults including invalid state, config mismatch and integrity failures. The ledger message is fixed: `durable budget state is unavailable (<code>); state was left untouched`.
- `500 internal_error` with error message `observability request failed`: unexpected failure. The server logs a warning with the mapped code for `internal_error` and `budget_*` failures only; the response does not include the underlying error details.

## 8. Limits and honest evidence scope

- Verification for this layer is automated in-process evidence (`scripts/runtime-observability.test.mjs`, 17 tests) using real `TraceStore`/`UsageBudgetLedger` files in temporary state roots, injected clocks, synthetic host session events, and mock pause/stop/model executors. It proves correlation, persistence/reload, estimate/actual reconciliation, single-flight enforcement, latches/re-arm, route auth/validation/error mapping, and privacy against those harnesses. It is not real Desktop dogfood evidence and does not prove a specific provider reports `usage`.
- Actual provider usage is available only when the installed host emits `assistant/message` with a valid `usage` block. Otherwise the ledger contains explicitly labeled character-based estimates. Adapters that fold cache into totals are normalized by the host; this layer does not re-derive provider wire accounting.
- Enforcement latency is bounded by the poll interval plus executor time; a team can consume tokens between polls before a stop/pause takes effect. Hard pre-request gating is not implemented in this layer; it is a post-usage control loop.
- Trace identifier binding for session events is resolved from persisted team state (captain session id, member ids, active/pending assigned task) with a one-second cache that is invalidated on observed team transitions. An event arriving before a member is added or a task is assigned has no binding and is skipped. Member binding prefers an `in_progress`/`claimed` task then a `pending` task for that member.
- Trace memory bookkeeping is bounded: last 1024 sessions, last 256 tracked tool calls/approvals per session, 100 diagnostics, 50 notices. Providers or tools that bypass host events, or process crashes before the asynchronous `assistant/message` handler durably records usage, cannot be accounted for.
- `downgrade_model` is a supported action only when the ledger returns a suggested model, the team is not halted and its effective runtime control is `paused` or `partial`, at least one non-removed member exists, and the host LLM service resolves the suggested model for every such member. Resolution/switching goes through `ctx.llm.resolveCallConfig` and the existing budget runtime `switchModels` path; executor outcomes are recorded honestly as `done` only for `switched.ok === true`, otherwise `skipped`, or `failed` on a thrown exception. Runtime tests use injected executors and do not prove a real provider model switch.
- Durable action-journal writes are atomic renames but are not a distributed transaction with the executor. If the process dies after an executor side effect (for example a pause, stop, model switch, or notification) but before the journal write, the next poll can re-issue that action. The pause/stop paths treat already-suspended/already-halted state as applied; a model switch can be re-issued for the same suggested model; a notification can repeat. Enforcement is therefore at-least-once around crashes, not exactly-once. Action journal and ledger are local files; advisory locks are local-host, not cross-machine.
- Trace export is an integrity-checked JSON bundle, not a cryptographic authenticity guarantee.

## 9. Verification commands

From the plugin repository root (Windows):

```powershell
node --test scripts/runtime-observability.test.mjs
npx tsc -p tsconfig.json --noEmit
```

Related pure-module suites: `node --test scripts/trace-store.test.mjs scripts/usage-budget-ledger.test.mjs`. The server build is `npx tsc -p tsconfig.json`, which emits `lib/*.js` and `lib/types/*.d.ts` from `src/`.

Observed verification for this integration (local Windows Node test harness, not real Desktop evidence):

| Command | Result |
| --- | --- |
| `node --test scripts/runtime-observability.test.mjs scripts/trace-store.test.mjs scripts/usage-budget-ledger.test.mjs scripts/runtime-control.test.mjs` | exit 0; 70 tests, 70 pass, 0 fail (includes all 17 runtime-observability tests) |
| `node --test scripts/runtime-operations.test.mjs scripts/agent-controls-integration.test.mjs scripts/agent-controls.test.mjs scripts/issue-366.test.mjs` | exit 0; 27 tests, 27 pass, 0 fail |
| `npx tsc -p tsconfig.json --noEmit` | exit 0 (only npm config warnings) |
