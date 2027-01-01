# Usage and budget ledger contract (AgentTeams v0.4)

Status: pure domain policy plus a durable local-state facade implemented in **src/usage-budget-ledger.ts**, with focused tests in **scripts/usage-budget-ledger.test.mjs**. Generated artifacts are **lib/usage-budget-ledger.js** and **lib/types/usage-budget-ledger.d.ts** only. No shared runtime glue, client, existing telemetry module or package export was changed by this task. Backend integration (t6) consumes the typed API below.

## 1. Scope and guarantees

The ledger records caller-reported provider token usage as estimates or actuals and evaluates scoped token and USD budgets. It uses only Node built-ins (`crypto`, `fs/promises`, `path`) plus shared token/rate types from `resource-governor.ts`. It never calls a provider, counts tokens itself or triggers a timer.

What it guarantees:

- One current record per request identity `(teamId, requestId)`. An actual replaces the matching estimate in place; totals are recomputed from current records, so retries, duplicate reports and replay cannot double count.
- The first accepted record fixes a request's accounting timestamp and UTC day. A later actual keeps that day and moves only `updatedAtMs`; a request never drifts between daily caps.
- Team and project usage is cumulative until the state is explicitly removed. Day scopes are separate UTC calendar days: `default` applies to every day and a `YYYY-MM-DD` rule overrides it for that date.
- Token and cost caps on team, project and day scopes, with exact comparisons at warning and exhaustion boundaries.
- Exact USD rate-card estimates from explicit per-model rates, computed with BigInt fixed-point decimal arithmetic. Values are never billed amounts.
- Deterministic evaluation at an explicit `nowMs`, and a monotonic logical clock advanced only by `tick`. Nothing reads the wall clock for policy decisions.
- Durable checksummed state, replaced atomically under an in-process queue and cross-process lock. Corrupt, tampered, mismatched or missing state fails closed and is never silently reset.

What it does NOT do:

- It does not collect usage, price models, reconcile invoices or claim that estimated tokens match provider billing. Callers supply token counts and explicit rates.
- Proposed actions are advisory data only. The ledger never pauses, stops, notifies, downgrades or switches a model. Runtime integration must execute only what policy permits and must treat `suggestedModel` as a suggestion.
- It is not an OS sandbox or encrypted store. The checksum detects accidental corruption or modification of the state document; it is not a signature, MAC or access control. Anyone who can write the state and its checksum can rewrite both.
- The lock is a local-filesystem advisory lock with mtime-based stale recovery, not a distributed lock for network filesystems. Wall-clock adjustments can make stale recovery early or late.
- State is one JSON document holding the whole request history. This module adds no retention pruning, archival or pagination; t6/ops must bound history if a deployment needs that. Scale is bounded by whole-file read/rewrite and atomic replacement.

## 2. Module exports

Import from backend source as **./usage-budget-ledger.ts** (the repository build rewrites this to **lib/usage-budget-ledger.js** / **lib/types/usage-budget-ledger.d.ts**). The emitted JS imports `./resource-governor.js`.

Constants:

- `USAGE_LEDGER_SCHEMA` (`agent-teams-usage-budget-ledger`), `USAGE_LEDGER_VERSION` (1), `USAGE_REPORT_SCHEMA` (`agent-teams-usage-budget-report`), `USAGE_REPORT_VERSION` (1).
- `USAGE_SOURCES` (`estimate`, `actual`), `USAGE_SCOPE_KINDS` (`team`, `project`, `day`), `USAGE_ACTION_KINDS` (`notify`, `pause`, `stop`, `downgrade_model`), `USAGE_BUDGET_REASONS` (`token`, `cost`), `USAGE_INCOMPLETE_REASONS` (`estimated_usage`, `unpriced_tokens`, `no_explicit_rates`).
- `USAGE_COST_KIND` (`rate_card_estimate`), `USAGE_COST_NOTICE` (`USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.`).
- `USAGE_DEFAULT_LOCK_TIMEOUT_MS` 10000, `USAGE_DEFAULT_LOCK_STALE_MS` 30000, `USAGE_DEFAULT_DAY_RULE_ID` (`default`), `USAGE_MAX_ID_LENGTH` 160, `USAGE_MAX_MODEL_LENGTH` 160.

Main API:

- **UsageBudgetLedger** - durable facade: `open(options)`, `record(input)`, `evaluate(nowMs)`, `tick(nowMs)`, `report(nowMs)`, `exportReport(nowMs)`, and the resolved `filePath`.
- **UsageBudgetLedgerError** - Error with `code` and optional `path` naming the offending field.
- **usageUtcDay(atMs)** - UTC `YYYY-MM-DD` for a valid timestamp (0 through 253402300799999 inclusive, integer). Invalid input throws `invalid_event`.
- **validateLedgerConfig(config)** - validates and normalizes without I/O; throws `invalid_config`. It does not mutate its input.
- Types/constants: `ModelRate`, `TokenCounts`, `TokenCategoryCounts`, `BudgetState` are shared from `resource-governor.ts`; ledger types include `UsageLedgerConfig`, `UsageBudgetRule`, `UsageBudgetCaps`, `UsageRecordInput`, `UsageRecordResult`, `UsageRequestRecord`, `UsageAggregate`, `UsageCostEstimate`, `UsageScopeBudgetView`, `UsageBudgetAction`, `UsageEvaluation`, `UsageReport`, `UsageDayReport`, `UsageModelReport`, `UsageBudgetLedgerOptions`, `UsageBudgetLedgerErrorCode` and related literal unions.

Errors (`UsageBudgetLedgerError.code`): `invalid_config`, `invalid_event`, `invalid_input`, `invalid_state`, `config_mismatch`, `lock_timeout`. Native filesystem errors other than tolerated `ENOENT` cases propagate unchanged.

## 3. Configuration

~~~ts
interface UsageLedgerConfig {
  budgets?: UsageBudgetRule[]
  modelRates?: Record<string, ModelRate>
  warningRatio?: number                 // 0 < ratio < 1, default 0.8
}
interface UsageBudgetRule {
  scope: 'team' | 'project' | 'day'
  id: string                            // team id, project id, 'default' or a real UTC date YYYY-MM-DD
  maxTokens?: number | null             // positive safe integer
  maxCostUsd?: number | null            // positive finite decimal USD; requires explicit modelRates
  onWarning?: UsageActionKind[]         // default ['notify']
  onExhausted?: UsageActionKind[]       // default ['notify', 'pause']
  downgradeModel?: string | null        // required when either list contains 'downgrade_model'
}
~~~

Normalization rules:

- `{}` is valid: no rates and no budgets, warning ratio 0.8. Unknown fields are rejected at every level; config must be a plain object.
- Each `modelRates` entry requires explicit non-negative finite `inputUsdPerMillion` and `outputUsdPerMillion`; `cacheReadUsdPerMillion` and `cacheWriteUsdPerMillion` are optional. Zero is a valid explicit rate. Model ids are trimmed text without control characters, at most 160 characters; rates are sorted by model id in stored state. `ratesConfigured` is true exactly when at least one model rate is present.
- A cost cap without any explicit model rate is `invalid_config`: no price is inferred. A rule must set at least one positive cap. `downgradeModel` is a trimmed id of at most 160 characters.
- Action lists accept only the four literal kinds, without duplicates, and are normalized to canonical order `notify`, `pause`, `stop`, `downgrade_model`. An explicitly empty list requests no action for that state.
- Rule identity is `(scope, id)` and must be unique. Stored rules are sorted by scope order `team`, `project`, `day`, then id.
- Configuration is immutable across reopen. `open({ filePath })` without `config` uses the persisted configuration. Supplying `config` is accepted only when its normalized form equals the persisted one (field/key insertion order and action-list order are immaterial); otherwise `config_mismatch` is thrown before any rewrite and existing caps are untouched. To change caps an operator must explicitly remove or replace the state file; there is no reset API.
- Options: only `filePath`, `config`, `lockTimeoutMs`, `lockStaleMs`. `filePath` must be non-empty text and is resolved to an absolute path. `lockTimeoutMs` is a non-negative safe integer; `lockStaleMs` is a safe integer >= 100. Invalid options/config throw `invalid_config` before touching the filesystem.

## 4. Recording usage

`record(input)` validates before taking the lock. Invalid input throws `invalid_event` without mutation.

- Allowed input keys only: `requestId`, `source`, `model`, `atMs`, `tokens`, `teamId`, `projectId`. Unknown top-level fields such as raw prompts or provider payloads are rejected rather than stored.
- `requestId`, `teamId`, `model`: non-empty trimmed text without control characters, at most 160 characters. `projectId`: omitted/`null`, or the same kind of text. `source`: `estimate` or `actual`. `atMs`: integer epoch ms from 0 through 253402300799999.
- `tokens` is a plain object using only categories `input`, `output`, `cacheRead`, `cacheWrite`. Each supplied count is a non-negative safe integer; omitted categories are zero, including an empty object. Unknown categories, negatives, fractions, non-finite numbers, strings, missing `tokens`, and totals beyond `Number.MAX_SAFE_INTEGER` are rejected.

Result codes for a valid input (existing request is always returned as the current record):

| Existing record | Incoming | Result |
| --- | --- | --- |
| none | estimate or actual | `recorded`, `accepted: true`, new current record |
| any | any with a different `projectId` (including null vs non-null) | `conflict`, not accepted; attribution never moves between project scopes |
| estimate | actual, same project | `reconciled`, `accepted: true`; incoming model/tokens replace the estimate, `source` becomes `actual`, accounting `atMs` stays the first record's, `updatedAtMs` becomes incoming `atMs` |
| estimate | estimate with same model and all four counts | `duplicate`, `duplicate: true`, unchanged |
| estimate | estimate with different model/tokens | `conflict`, first estimate kept |
| actual | estimate | `ignored`, actual stays authoritative |
| actual | actual with same model and all four counts | `duplicate`, `duplicate: true`, unchanged (even if incoming `atMs` differs) |
| actual | actual with different model/tokens | `conflict`, recorded actual stays authoritative |

Only `recorded` and `reconciled` change state and return `accepted: true`. `duplicate: true` is set only for `duplicate`; `conflict` and `ignored` carry a `message`. The operation is idempotent under retry, including concurrent retries and retries after restart. Recording does not advance the logical clock or a cap; caps are recomputed from the single current record per request.

## 5. Aggregates and USD estimates

`UsageAggregate` reports `requestCount`, `actualRequestCount`, `estimatedRequestCount`, `totalTokens`, `tokensByCategory`, `tokensFromActual`, `tokensFromEstimate`, `pricedTokens`, `unpricedTokens`, and `cost`. Estimated tokens count toward totals while still labelled; `tokensFromEstimate` is the total of requests whose current source is still `estimate`.

`cost` always has `kind: 'rate_card_estimate'`, `isBilled: false`, `currency: 'USD'`, and `costNotice` appears on the report. For each request category, the explicit rate for that request's current model prices the token count; a missing model rate or a missing optional cache rate makes those tokens unpriced. A configured zero rate is priced at zero. Unpriced tokens are never assigned an invented price or included in the USD sum.

USD is summed as exact decimal fixed point scaled to at least six fractional digits plus the rate/cap decimal precision, then rendered as a trimmed decimal string in `exactUsd`; `valueUsd` is its numeric form, or null if not a finite number. When `ratesConfigured` is false, `exactUsd` and `valueUsd` are null. When rates exist, an empty ledger (or free-model usage) yields exact `'0'` and `complete: true`.

`complete` is true only when explicit rates exist, every consumed token category was priced, and no request remains an estimate. `lowerBound` is true when rates exist and at least one token is unpriced; without any explicit rates it is true whenever tokens exist. `incompleteReasons` is ordered: `estimated_usage`, then `unpriced_tokens` (only when rates are configured), then `no_explicit_rates`. Estimates and lower bounds are deliberately visible, never rounded up into a complete total.

## 6. Scopes, thresholds and actions

- Every configured team or project rule is active on every evaluation and sees all current requests with that attribution, across all days.
- A day rule is evaluated only for the active day, `activeDay = UTC date of the effective nowMs`. If a rule exists for that exact date it overrides the `default` day rule. Other dates' specific rules do not appear in `evaluate().scopes` or produce actions.
- Each scope view has `scope`, `scopeId` (team id, project id, or evaluated UTC date), `ruleId` (configured id, which is `default` for a recurring day rule), `active: true`, `budget` (`maxTokens`, `maxCostUsd`, `maxCostUsdExact`, `warningRatio`), `state`, `reasons`, `exhaustedReasons`, `warningReasons`, and its `usage` aggregate.
- Per measure: if usage is at or above the cap, that measure is exhausted; otherwise if usage is at least `warningRatio * cap`, it is warning. Token comparison is exact integer/BigInt; cost comparison uses the fixed-point cost of priced tokens only, so unpriced tokens cannot exhaust or warn a cost cap. Token caps count all tokens, priced or not. Equality at a boundary is inclusive. Floating-point arithmetic is never used for the comparison.
- A scope is `exhausted` if any measure is exhausted, otherwise `warning` if any measure is in warning, otherwise `ok`. `reasons` contains only the reasons for the current state, in order `token`, `cost`. `exhaustedReasons` and `warningReasons` retain both measures' status independently.
- Evaluation `state` is the worst state among active scopes (`ok` if there are none); `summary` counts active scopes by state.
- For each non-ok active scope, actions come from `onExhausted` when exhausted or `onWarning` when warning, in canonical kind order. Each action has `id` = `usage-budget:<scope>:<scopeId>:<ruleId>:<state>:<kind>`, plus `kind`, `scope`, `scopeId`, `ruleId`, `state`, `reasons`, `evaluatedAtMs` (effective now), `suggestedModel` (the configured downgrade model only for `downgrade_model`, otherwise null) and an informational `summary` containing state, reasons and the measured cap figures. The id is stable across ticks for the same rule, scope/date, state and kind.

## 7. Time, evaluation and reports

All policy time is explicit. Persisted state holds a monotonic logical clock `clockMs`, initially 0. For a call with `nowMs`: `previousNowMs` is the stored clock, `nowMs` (effective) is `max(previousNowMs, requestedNowMs)`, and `clockAdjusted` is true exactly when `requestedNowMs < previousNowMs`. The active UTC day is derived from the effective time.

- `evaluate(nowMs)` returns `requestedNowMs`, `previousNowMs`, `nowMs`, `clockAdjusted`, `activeDay`, `state`, `summary`, `scopes`, `actions`. It never writes, even when the request is ahead of the stored clock or backward.
- `tick(nowMs)` returns the same evaluation and advances/persists `clockMs` to the effective time only when it increased. A backward tick clamps and rewrites nothing. Recording does not tick; opening does not tick.
- `report(nowMs)` is read-only and derives its evaluation with the same clock rule. It adds schema/version, `generatedAtMs` (effective now), `costNotice`, `totals` (all current requests), `activeScopes`, `days`, `models`, `requests`, `actions`; evaluation-only `nowMs`/`previousNowMs` are not fields of the report.
- `days` is sorted by date and covers the union of accounting days present in requests, every specific-date day rule, and the active day when a default day rule exists. Each entry has `day`, `active` (whether it is the active day), `usage` for requests accounted on that day, and `budget` (effective day-rule status with its `active` flag reflecting `day === activeDay`) or null when no day rule applies.
- `models` covers models present in current requests, sorted by id, each with its own aggregate. `requests` are sorted by `atMs`, then `teamId`, then `requestId`, and include derived `day` and `totalTokens`. Estimates remain visible as estimates.
- `exportReport(nowMs)` is `JSON.stringify(report) + '\n'`: one canonical line with one trailing newline. For the same ledger state and effective time it is byte-identical regardless of insertion order, file location or reopen. It contains no wall-clock reading, random value, absolute path or host identity.

## 8. Durable state, locking and failure behavior

- `UsageBudgetLedger.open(options)` validates options/config first. It creates the parent directory and acquires the lock. If the state file is absent it writes a fresh checksummed state with `clockMs: 0`, no requests and the supplied config (or `{}` when omitted). If present it verifies and loads it; a supplied config must match. Reopen never resets caps or advances the clock.
- The state document is JSON with `schema`, `version`, `checksum: { algorithm: 'sha256', value }`, and `state: { clockMs, config, requests }`. The checksum is SHA-256 over canonical JSON of the normalized state (fixed config key order, sorted rates/rules/requests). Tampered bytes, a wrong schema/version, malformed checksum, unknown or missing envelope/state/request fields, duplicate stored identities and invalid stored counts/sources throw `invalid_state`.
- Writes build the full document, write it to a unique sibling temp file with exclusive create, fsync the file, close it, then rename over the target. Failed writes clean their temp file; leftover temp debris is ignored by readers. Read-only operations never rewrite the state.
- Every facade call re-reads persisted state under the lock, so separate handles and processes observe the latest committed state; no stale in-memory cache exists. `record` invalid input is rejected before locking. If an opened ledger's state file disappears, later operations throw `invalid_state` and refuse to recreate it implicitly.
- Serialization is a per-resolved-path in-process promise queue plus an exclusive lock file `.<basename>.lock` beside the state, containing `{ pid, token, at }`. It is created with exclusive open and fsynced. Release removes it only when its token still matches; a changed/unreadable lock is left for stale recovery. Contenders retry with short bounded backoff until `lockTimeoutMs`, then throw `lock_timeout`. Read-only calls also take the lock and can time out.
- A lock whose mtime is older than `lockStaleMs` is removed and acquisition retries, even if its contents are malformed. Fresh locks are never stolen. This recovers crashed owners at the cost of relying on wall-clock mtime: a live owner paused longer than the stale threshold can lose the lock. Defaults are 10 s timeout and 30 s stale threshold.
- There is no journal or multi-file rollback: the single checksummed rename is the commit point. A caller that receives `invalid_state`, `config_mismatch` or `lock_timeout` must fail closed for budget decisions and surface the fault; it must not delete state to 'repair' caps.

## 9. Focused verification

Source and emitted-lib runs on Windows, Node v24.24.0:

| Check | Result |
| --- | --- |
| `node --test scripts/usage-budget-ledger.test.mjs` | 17 tests, 17 pass, 0 fail |
| emitted targeted compile (`tsc src/usage-budget-ledger.ts ... --outDir lib --rootDir src --declaration --declarationDir lib/types --rewriteRelativeImportExtensions`) | exit 0 |
| `$env:USAGE_TEST_TARGET='lib'; node --test scripts/usage-budget-ledger.test.mjs` | 17 tests, 17 pass, 0 fail; child-process workers import emitted JS |
| targeted `tsc src/usage-budget-ledger.ts ... --noEmit` strict typecheck | exit 0 |

The suite covers validation of UTC days/events/configs/options; estimate-to-actual replacement without double counting; actual-first, duplicate, conflict, attribution mismatch and team isolation; exact decimal cost arithmetic, free/priced/unpriced tokens, missing optional cache rates and no-rate stores; cost-cap lower bounds, tiny fixed-point amounts, token/cost warning and exhaustion boundaries; configurable canonical actions and downgrade suggestions; team/project/day scopes and overrides; UTC rollover and logical clock behavior; late actuals pinned to the estimate day; restart, config mismatch, corrupt/tampered state and temp debris; concurrent handles, concurrent retries and concurrent ticks; three separate OS processes serialized through the lock; lock timeout, fresh foreign lock preservation, stale and stale-malformed lock recovery; deterministic, byte-identical canonical reports and export.

Verification is targeted module verification only: no full clean build, full repository suite, real backend wiring or Desktop UI dogfood was run or claimed by this task. Logs from the final runs are in `%TEMP%\usage-src-test.txt` and `%TEMP%\usage-lib-test.txt` on the build machine (not repository deliverables).
