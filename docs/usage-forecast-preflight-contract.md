# Usage adapters, forecast and preflight — backend contract (v0.5.0)

This document describes the pure usage accounting adapters and the forecast/preflight engines added for AgentTeams v0.5.0, plus the read-only facade on the existing durable usage budget ledger. Source of truth:

- `src/usage-adapters.ts` — trusted host/provider payload normalization and provenance minting.
- `src/usage-forecast-preflight.ts` — pure forecasting, headroom and admission decision engines.
- `src/usage-budget-ledger.ts` — existing durable, locked ledger integration: optional attribution/provenance on stored requests, `recordActual`, `forecast` and `preflight`.
- `scripts/usage-forecast-preflight.test.mjs` — synthetic-fixture regression suite for the above; run with `node --test scripts/usage-forecast-preflight.test.mjs`.

## 0. Evidence boundary and non-goals

All adapter tests use hand-built payloads shaped like documented host/provider accounting. They prove normalization, rejection and provenance rules; they are **not** evidence that a real host session or provider transport emitted these events, nor that a provider bills a particular price. No live provider call is made and no network, filesystem or clock is read by either pure module.

Runtime wiring (host session event subscription, provider transport capture, model selection, recording estimates before dispatch, blocking a provider call) is **not part of this module task**. The adapters and engines are ready to be consumed by that wiring; until it is implemented and verified against real host/provider evidence, actual-usage recording and hard admission remain unwired. This document states the callable contract and the boundary the consumer must enforce.

No figure in this contract is an invoice, quote or billed amount. USD is always an explicit rate-card estimate (`kind: 'rate_card_estimate'`, `isBilled: false`). There is no provider price lookup, implicit/default price, currency conversion, invoice reconciliation or cost guarantee.

## 1. Trusted usage adapters (`src/usage-adapters.ts`)

Normalized usage is four disjoint non-negative safe-integer token categories: `{ input, output, cacheRead, cacheWrite }`. The ledger accepts actual usage only as a frozen observation minted by these adapters in the same module instance (`isNormalizedActualUsage(value)` checks a private `WeakSet`). A hand-built object, a `structuredClone`, or an object surviving JSON round-trip is rejected, even with identical fields. This is a minting guard, not cryptographic attestation: callers must pass payloads received from the host session stream or provider transport, never user text, model output or token estimates.

```ts
interface NormalizedActualUsage {
  readonly tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  readonly provenance: { authority: 'host' | 'provider'; event: UsageActualEvent; schemaVersion: 1 }
}
```

### 1.1 Host session adapter

`normalizeHostAssistantUsage(eventType, eventData): NormalizedActualUsage | undefined`

- Non-string or empty `eventType` → `UsageAdapterError('invalid_event', ..., 'eventType')`. Any event type other than `assistant/message` → `undefined` without inspecting `eventData`.
- For `assistant/message`, `eventData` must be a plain object. Absent or `undefined` `usage` → `undefined` (no observation; never a zero or estimate). A present usage object is validated strictly; malformed reported usage throws rather than silently falling back.
- Fields: required `inputTokens` (uncached input, already disjoint from cache), required `outputTokens`, optional `cacheReadTokens`, `cacheWriteTokens`, `totalTokens`, `reasoningTokens`. Counts must be non-negative safe integers; unknown fields are rejected.
- If `totalTokens` is present it must equal `inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens` (safe-integer sum). If `reasoningTokens` is present it must not exceed `outputTokens`; reasoning is informational, already inside output, and is **not added again**.
- Result tokens are exactly the four disjoint counts. Provenance is `{ authority: 'host', event: 'assistant/message', schemaVersion: 1 }`.

### 1.2 Provider adapter

`normalizeProviderUsageEvent(event): NormalizedActualUsage`

The event is the narrow projection `{ provider: 'openai' | 'anthropic', usage: <raw response usage> }`; no other keys or wrappers are accepted.

**OpenAI (`provider: 'openai'`)** — chat branch when `prompt_tokens` or `completion_tokens` is present (both required):

- Allowed usage keys: `prompt_tokens`, `completion_tokens`, `total_tokens`, `prompt_tokens_details`, `completion_tokens_details`.
- `prompt_tokens_details` may contain only `cached_tokens` (optional, default 0) and cannot exceed `prompt_tokens`. `completion_tokens_details` may contain only `reasoning_tokens` (optional) and cannot exceed `completion_tokens`; reasoning stays in output and is not re-added.
- `total_tokens`, if present, must equal `prompt_tokens + completion_tokens`. Normalized: `input = prompt_tokens - cached_tokens`, `output = completion_tokens`, `cacheRead = cached_tokens`, `cacheWrite = 0`. Event: `openai.chat.completions`.

**OpenAI (`provider: 'openai'`)** — Responses branch when the chat fields are absent and `input_tokens` or `output_tokens` is present (both required):

- Allowed usage keys: `input_tokens`, `output_tokens`, `total_tokens`, `input_tokens_details`, `output_tokens_details`.
- `input_tokens_details.cached_tokens` is optional, cannot exceed `input_tokens`; `output_tokens_details.reasoning_tokens` is optional and cannot exceed `output_tokens`.
- `total_tokens`, if present, must equal `input_tokens + output_tokens` (the reported input total includes cached input). Normalized: `input = input_tokens - cached_tokens`, `output = output_tokens`, `cacheRead = cached_tokens`, `cacheWrite = 0`. Event: `openai.responses`.
- If neither pair is present, or both branches are ambiguous in malformed input, validation rejects; events with prompt/completion fields use the chat branch.

**Anthropic (`provider: 'anthropic'`)**

- Allowed usage keys: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens` — all counts non-negative safe integers. Input and output are required; cache fields default to 0. There is no `total_tokens` field; reasoning is already part of output and no reasoning detail key is accepted.
- Reported fields are disjoint. Normalized: `input = input_tokens`, `output = output_tokens`, `cacheRead = cache_read_input_tokens`, `cacheWrite = cache_creation_input_tokens`. Event: `anthropic.messages`.

All adapter failures are `UsageAdapterError` with `code: 'invalid_event' | 'invalid_usage'`, a message and optional `field` path. Unknown fields, negatives, fractions, non-finite values, strings and token totals beyond the safe integer range are rejected. `isUsageActualProvenance(value)` validates only the exact durable provenance shape `{authority,event,schemaVersion:1}` and allowed authority/event pairing; it is used when reading stored records, not to mint observations.

## 2. Ledger integration and actual reconciliation

`UsageBudgetLedger` remains the durable locked authority. Existing state files remain readable. New optional request attribution (`memberId`) and actual provenance are additive; fields are omitted when absent, so legacy request views and checksums are preserved.

- `record(input)` records an `estimate` or a manual `actual` as before. Estimates are caller-supplied token counts and remain flagged as estimated in forecasts.
- `recordActual(input)` accepts `{ requestId, model, atMs, teamId, projectId?, memberId?, usage: NormalizedActualUsage }`. `usage` must satisfy `isNormalizedActualUsage`; a plain look-alike is rejected. It performs reconciliation in one durable locked pass: a matching estimate is replaced in place by the actual (`code:'reconciled'`), retaining the estimate's accounting timestamp (`atMs`) and attribution so totals never double-count or cross UTC day boundaries. A late estimate arriving after an actual leaves the actual unchanged (`accepted:false, code:'ignored'`). Replaying the same actual is idempotent (`duplicate:true` with the existing request unchanged). Attribution conflicts (projectId, or two differing memberIds) and a different actual for an already actualized request return `accepted:false, code:'conflict'` without mutation. Without an estimate the actual is recorded directly. Manual legacy actuals still carry no provenance.
- Actual provenance is persisted as lineage metadata and re-validated on read. It is not a signature and does not make a price authoritative.
- Prices come only from explicitly configured `modelRates`, keyed by the exact `request.model` string recorded for that request. No provider lookup, prefix matching or automatic `provider/model` inference happens in ledger or forecast; wiring must record a model string that matches the configured rate key. `inputUsdPerMillion` and `outputUsdPerMillion` are required per rate; cache rates are optional. A token category with no configured rate is **unpriced**, never free. With no rates configured, USD is `null` and `ratesConfigured`/`no_explicit_rates` say so. Cost caps require explicit `modelRates` (the ledger rejects a cost cap without them).

## 3. Forecast engine

`forecastUsage(snapshot, options?)` is pure. Callers normally use `await ledger.forecast(nowMs, options?)`, which validates `nowMs` (non-negative safe integer epoch ms within the valid time range), takes the durable lock, reads/verifies current state, builds a snapshot and evaluates without advancing the ledger clock or writing state. Missing/corrupt/invalid state rejects with `UsageBudgetLedgerError` (`invalid_state`, etc.) and is never auto-reset. A busy lock rejects with `lock_timeout`.

Options are a plain object with only optional `windowMs` and `horizonMs`, each a positive safe integer; defaults are both `86_400_000` ms (24 h). Unknown or invalid options throw `UsageForecastError` with `code: 'invalid_options'` and `field`. Output schema is `agent-teams-usage-forecast`, version 1; `basis` is `USAGE_FORECAST_NOTICE` and `costNotice` is `USAGE_COST_NOTICE`.

### 3.1 Window and observed aggregates

The recent window is a strict half-open interval: a request is recent when `nowMs - windowMs < atMs <= nowMs`. Older requests are excluded from recent totals/groups and burn rate; future-dated requests (`atMs > now`) are also excluded. Recent buckets group by `memberId`, `teamId`, `projectId`, or UTC `day`; keys sort ascending with the unattributed `null` member/project bucket last. `totals` is the aggregate of the recent window (dimension `total`), not of all history.

Each aggregate (`observed`) reports request counts (`requestCount`, `actualRequestCount`, `estimatedRequestCount`), `totalTokens`, `tokensByCategory`, `tokensFromActual`, `tokensFromEstimate`, priced/unpriced tokens and a cost estimate:

- With explicit rates configured, `cost.exactUsd` is the exact decimal sum of priced request costs (priced tokens only); with no rates it is `null` and `valueUsd` is `null`. Strings preserve exact decimal values; `valueUsd` is a finite-number convenience.
- `cost.complete` is true only when rates are configured, there are no estimated requests and no unpriced tokens. `cost.lowerBound` is true when rates are configured and any included tokens lack an explicit rate, or when no rates exist and tokens exist.
- `cost.incompleteReasons` is ordered: `estimated_usage` when any estimates are included, `unpriced_tokens` when rates are configured but some included tokens lack a rate, `no_explicit_rates` when rates are not configured.

### 3.2 Projection and burn rate

Let `W = windowMs`, `H = horizonMs`, `R` = recent aggregate for the bucket. Linear extrapolation assumes the recent average rate continues:

- `tokensPerHour = roundHalfUp(exact, R.totalTokens * 3_600_000 / W, 6)` — display string with up to 6 decimals.
- `costUsdPerHour = null` without explicit rates; otherwise the same 6-decimal half-up rounding of `R.cost.exactUsd * 3_600_000 / W`.
- `projectedTokens = ceil(R.totalTokens * H / W)` as an exact decimal integer string; `projectedTokensValue` is its numeric value only if finite and within the safe integer range, else `null`.
- `projectedCost.exactUsd = ceilTo6(R.cost.exactUsd * H / W)` (fully rounded **up** to at most 6 decimal places) when explicit rates exist, else `null`. Its `unpricedTokens` is `ceil(R.unpricedTokens * H / W)`; `complete`/`lowerBound` carry the observed cost's flags; `kind`, `isBilled` and `currency` as above.
- Bucket-level projections (including `totals`) project only the recent window forward; they are not the historical current total plus a projection. Scope projections below are cumulative.

### 3.3 Scope headroom (`forecast.scopes`)

One entry is produced per configured budget rule for team and project scopes, plus only the effective day rule: the rule with `scope:'day', id === activeDay` if present, otherwise the `default` day rule. Other historical/future day rules are not listed. Team/project entries use the rule id as `scopeId`; the day entry uses the active UTC day (YYYY-MM-DD) as `scopeId` and preserves the chosen rule's `ruleId` in `ruleId`. Input order is preserved.

For each scope:

- `current` aggregates all recorded requests applicable to that scope (not only recent): matching `teamId`, matching non-null `projectId`, or matching UTC `day`. It reports tokens, exact priced USD (or null), unpriced tokens, estimated request count and `lowerBound`.
- Effective horizon is `H` for team/project scopes. For the day scope it is `min(H, max(1, ms until the end of that UTC day at nowMs))`, so projections never extend credit past the active day.
- `projectedAdditional` extrapolates the scope's recent requests over the effective horizon with the same ceiling rules (tokens and unpriced tokens up, USD up to 6 decimals).
- `projected.tokens = current.tokens + projectedAdditional.tokens`, `projected.costUsdExact = current.cost + projectedAdditional.cost` when cost is known, and `projected.unpricedTokens` is the sum. With rates configured but some current or projected tokens unpriced, USD is a priced subtotal only (a lower bound); without explicit rates, cost is null. The scope's projected `lowerBound` is true when rates are configured and some current/projected tokens lack a rate, or when no rates exist and projected tokens are positive. Estimated (not yet actual) usage also makes cost incomplete, even when not a lower bound.
- Budget assessment uses exact arithmetic: a measure is `exhausted` when usage `>= cap` (tokens or cost), otherwise `warning` when usage `>= warningRatio * cap` for any capped measure, else `ok`. `currentState/currentExhaustedReasons/currentWarningReasons` assess current usage; `projectedState/...` assess current plus projected additional. Reasons are ordered `token`, then `cost`.
- `remainingBudget` is cap minus **current** usage clamped at 0 (string tokens or tokens decimal integer string, exact USD string); `projectedRemainingBudget` is cap minus projected total clamped at 0. Unbounded measures are `null`.
- `costLowerBound` is true when current or projected/recent unpriced usage makes the USD figures lower bounds.

## 4. Preflight engine

`decideUsagePreflight(snapshot, request, options?)` is pure and builds on `forecastUsage` with the same options. `await ledger.preflight(request, nowMs, options?)` is the read-only locked facade: it validates `nowMs` (`UsageBudgetLedgerError` `invalid_input`), options and request (`UsageForecastError` propagates to the caller) **before** entering the fail-closed path, then reads/verifies state under the ledger lock without advancing the clock. On any `UsageBudgetLedgerError` (corrupt/tampered state, missing state file, config mismatch, lock timeout) or filesystem errno while reading, it returns `blockedUsagePreflight(...)` with `code/verdict 'block'/'state_unavailable'`, `allowed:false`, `scopes:[]`, null remaining budgets and message `usage ledger unavailable; refusing admission: <code>: <detail>`. It never repairs, resets or overwrites state and releases its own lock. The read-only call does not reserve budget.

### 4.1 Request validation

`UsagePreflightRequest` allowed keys only:

- `teamId` (required), `projectId?`, `memberId?`, `model` (required): non-empty trimmed strings, at most 160 characters, no control characters. Optional ids may be omitted or `null`; they appear as `null` in the decision. `projectId` never adds the unattributed bucket; it selects a matching project rule only.
- `requestTokens?`: plain object with only token category keys `input`, `output`, `cacheRead`, `cacheWrite`; each provided count a non-negative safe integer, and the sum must be a safe integer. An unknown category (e.g. `reasoning`) or invalid count rejects.
- Unknown request fields reject. Validation errors have `code:'invalid_request'` and `field` set to the offending path where applicable. `nowMs = 0` is a valid epoch timestamp; negatives, fractions, non-numbers, non-finite values and out-of-range values are rejected.

### 4.2 Decision

Output schema `agent-teams-usage-preflight`, version 1, with `verdict: 'allow' | 'warn' | 'block'`, `allowed = verdict !== 'block'`, `code` = `'ok'` or the code of the first reason, and ordered `reasons`. `evaluatedAtMs`, `activeDay`, request attribution/model, `windowMs`, `horizonMs`, notices, overall `remainingBudget` and per-scope views are included.

Relevant scopes are, in forecast order: the rule for the request's `teamId`; the rule for `projectId` when provided; and the effective day rule for the active day when configured. Unrelated teams/projects are not inspected. Each scope view reports current `state`, `exhaustedReasons`, `warningReasons`, `remainingBudget`, the forecast block (`horizonMs`, projected tokens/cost/unpriced tokens, `costLowerBound`, projected state/reasons/remaining), and `requested` only when `requestTokens` was supplied.

Request pricing uses explicit rates for the exact request `model`: `costUsdExact` is `'0'` with zero priced/unpriced tokens for an empty/zero request estimate, a priced subtotal when the model rate exists (categories without rates become unpriced), and `null` with all requested tokens unpriced when no rate exists for that model. Requested view: `tokens`, `pricedTokens`, `unpricedTokens`, `costUsdExact`, `tokenCapExceeded` (`null` if scope has no token cap; true only when current tokens + request total **exceed** cap), `costCapExceeded` (`null` if scope has no cost cap; true only when current priced cost + requested priced cost **exceed** cap). Equality with a cap is not an exceedance; current `exhausted` state still blocks.

Per relevant scope, blocks are appended in this order:

1. `request_exceeds_token_cap` — request token estimate would push current + requested tokens above the scope token cap.
2. `unpriceable_cost` — scope has a cost cap and either current tokens or requested tokens include unpriced categories (with or without `requestTokens`), so the cap cannot be proven.
3. `request_exceeds_cost_cap` — current priced cost plus requested priced cost exceeds the scope cost cap.
4. `budget_exhausted` — once per current exhausted reason (`token`, then `cost`).

Warnings are appended after all blocks, per scope: `budget_warning` when current state is warning; if current is not exhausted, `projected_budget_exhausted` when projected state is exhausted, otherwise `projected_budget_warning` only when projected is warning and current is not warning. A currently exhausted scope therefore blocks without adding redundant future warnings; a current warning that is projected to exhaust adds both `budget_warning` and `projected_budget_exhausted`. Verdict is block if any block, else warn if any warning, else allow. `code` is the first reason code only; consumers must inspect all `reasons`. Overall `remainingBudget` is the smallest immediate headroom across relevant scopes independently for tokens and cost (null unbounded); cost figures remain lower bounds where unpriced usage exists. Optional `warn` decisions are advisory and allowed; `block` decisions are never allowed.

Pure-engine invalid request/options throw `UsageForecastError` (`invalid_request` or `invalid_options`, with optional `field`). The read-only ledger facade turns only ledger/state availability failures into `state_unavailable`; malformed caller input is still an exception, not an admission decision.

### 4.3 Enforcement boundary for runtime consumers

Preflight is an **advisory, non-reserving snapshot**, not an atomic gate. The lock is held only while reading; another writer can consume the budget after it returns. The existing ledger records usage and evaluates caps but, by itself, does not stop an arbitrary provider call. Hard enforcement therefore requires runtime wiring: the admission path must serialize preflight/estimate recording with provider dispatch (for example a single-flight gate around check, estimate record and dispatch), and must fail closed on a `block` decision, on `state_unavailable`, or on any thrown ledger error/timeout. `warn` may proceed only under the product's explicit warning policy. A caller that ignores a block or performs dispatch outside the serialized gate is not enforcing these caps. Actual usage should be recorded through the adapters' minted observation once provider/host accounting arrives; until runtime wiring exists these APIs are not an installed enforcement guarantee.

## 5. Verification and residual limits

Regression suite `scripts/usage-forecast-preflight.test.mjs` (10 tests, synthetic fixtures only) covers: adapter mappings/rejections and minted provenance; actual reconciliation, duplicate/conflict handling, late estimates/actuals and persistence across reopen; forecast aggregates/groups/burn rate/projections/headroom with exact values, daily horizon rollover, unpriced/no-rate lower bounds; preflight allow/warn/block boundaries for request token/cost caps, unpriceable history/requests, projection warnings/exhaustion and equality boundaries; malformed option/request validation with no lock or state mutation; and fail-closed corrupt, missing and contended-lock reads. Existing `scripts/usage-budget-ledger.test.mjs` must remain green.

Limits intentionally not solved here:

- No real host/provider wiring or live billing validation in this task; adapter inputs are synthetic fixtures. Real event-shape mismatches would surface at wiring time and must be verified with real host/provider evidence, failing closed on malformed usage.
- Linear extrapolation of a recent window is a planning estimate, not a prediction of future work; zero recent usage projects zero additional usage. Costs are explicit rate-card approximations only.
- Forecast scope rules cover team/project and one active day rule; there is no cross-team or global combined cap in this engine. Unattributed member/project requests appear in `null` group buckets.
- Forecast options affect projection window/horizon; day-scoped effective horizon is additionally clamped to the active UTC day. Forecasts are computed from the ledger clock parameter passed by the caller; the read-only calls do not advance that clock.
- Preflight does not reserve tokens or money, does not serialize itself with future provider calls, does not estimate output tokens by itself unless `requestTokens` is supplied, and cannot prove a cost cap when any relevant tokens are unpriced (it fails closed). Lock/state unavailability yields `state_unavailable`; invalid caller input throws.
- Manual actual records have no cryptographic proof of origin; minted provenance only enforces in-process adapter origin, and persisted provenance records additive lineage, not attestation.
