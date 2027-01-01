# Team insights contract (AgentTeams v0.4)

Status: pure analysis plus a small durable local-report store, implemented in **src/team-insights.ts** with focused tests in **scripts/team-insights.test.mjs**. Generated artifacts are **lib/team-insights.js** and **lib/types/team-insights.d.ts** only. No shared runtime glue, backend route, client view, package export or existing module was changed by this task. Wiring insights into the backend/runtime belongs to downstream integration tasks.

## 1. Scope, ownership and non-goals

The module turns caller-supplied team snapshots, optional trace events and an optional usage-budget report into a deterministic, read-only insights report. It also serializes that report into a checksummed envelope and can persist the latest envelope locally. Runtime dependencies are Node built-ins (`node:crypto`, `node:fs/promises`, `node:path`), `redactTraceString` from `trace-store.ts`, and shared token types from `resource-governor.ts`.

Guarantees:

- The builder is pure with respect to application state: it reads no team/template/budget/gate files and changes no orchestration state. Only `InsightsStore.save()` writes, and it writes only its own report envelope and transient lock/temp files.
- Reports are advisory and observational. Recommendations are text plus structured evidence, always marked `advisory: true` and `requiresReview: true`; nothing switches models, changes staffing, removes a gate or splits a task.
- Same input content and same `generatedAtMs` produce byte-identical JSON. Inputs are not mutated. Sorting is explicit for runs, cohorts, failure kinds, requests, caveats and recommendations.
- Raw team, member and task identities and raw prompts, outputs, errors and metadata do not enter the report. Only sanitized/truncated labels, hashed run identifiers, numeric aggregates and a fixed failure vocabulary are emitted. See section 6 for the limits of that privacy guarantee.
- Cost is always a non-billed USD rate-card estimate with explicit completeness/lower-bound evidence. Estimated requests, unpriced tokens and missing rates are never presented as a complete bill or actual-only total.
- Small cohorts keep raw counts and token totals, but derived rates and means are withheld as `null` below `minSamples` and accompanied by caveats.
- Persistence is versioned, checksummed, revisioned and atomic. Existing corrupt storage fails closed and is not overwritten.

Non-goals and limits:

- No backend route, scheduler, automatic report generation, UI rendering, cookie/session handling, authorization or access control. A caller decides who may read the report or store directory.
- No collection: callers provide snapshots/traces/usage. Do not pass a raw usage-ledger state document as `usage`; pass the validated report shape emitted by the ledger (`schema: agent-teams-usage-budget-report`, `version: 1`, `requests`).
- No causation claim: cohort differences may reflect task difficulty, team mix, model selection or gate policy. No statistical significance test or confidence interval is computed.
- No full billing reconciliation, provider price lookup, currency conversion or actual invoice matching. Rates are caller-supplied USD per million tokens and must match the raw model names used by the ledger requests.
- The report is not encrypted or access-controlled. Its digest is an accidental-integrity checksum, not an authenticated signature.
- The store keeps one latest report, not history. There is no retention policy, pruning, compaction, history query, multi-report index or cross-machine lock. The whole report is built in memory and rewritten as one file; it is not designed for unbounded histories.
- Targeted module tests are not a full repository build or end-to-end Desktop run. See section 10.

## 2. Exports and error model

Import from backend source as `./team-insights.ts`; the emitted JS imports `./trace-store.js` and declarations reference `./resource-governor.ts` types. The module exports:

- Constants: `INSIGHTS_SCHEMA` (`agent-teams-insights`), `INSIGHTS_VERSION` (1), `INSIGHTS_RECORD_SCHEMA` (`agent-teams-insights-record`), `INSIGHTS_RECORD_VERSION` (1), `INSIGHTS_DEFAULT_MIN_SAMPLES` (5), `INSIGHTS_DEFAULT_MAX_RECORD_BYTES` (16777216, i.e. 16 MiB), `INSIGHTS_MAX_TIME_MS` (253402300799999, the last millisecond of year 9999 UTC), `INSIGHTS_COST_KIND` (`rate_card_estimate`), `INSIGHTS_COST_CURRENCY` (`USD`).
- `INSIGHTS_RECOMMENDATION_THRESHOLDS`, frozen: `modelCompletionGap: 0.2`, `lowRoleCompletionRate: 0.75`, `longRunMeanMs: 1800000` (30 minutes).
- `InsightsError extends Error` with `code` and optional `path`. Message is prefixed with `path + ': '` when a path is supplied. Codes: `invalid_input` (bad builder/usage/rates/report arguments), `invalid_config` (bad `InsightsStore` constructor options), `corrupt_store` (malformed/damaged/oversize persisted record), `lock_timeout`. Native filesystem errors other than handled `ENOENT` races propagate unchanged.
- `buildTeamInsights(input: InsightsInput): InsightsReport` - pure report builder.
- `serializeInsightsRecord(report, { revision, savedAtMs }): string` - validates the report's top-level shape and metadata, then returns compact JSON plus a trailing newline.
- `parseInsightsRecord(input: string | Uint8Array): StoredInsightsRecord` - strict envelope parser/checksum verifier; any failure is `corrupt_store`.
- `InsightsStore` - `new InsightsStore({ dir, maxRecordBytes?, lockTimeoutMs?, lockStaleMs? })`; readonly `dir` (resolved) and `filePath` (`dir/insights.json`); methods `readRecord()`, `read()`, `revision()`, `save(report, savedAtMs?)`.

Types: `InsightsInput`, `InsightsTraceEventLike`, `InsightsSnapshotEnvelope`, `InsightsReport`, `InsightsSummary`, `InsightsCohorts`, `InsightsTemplateCohort`, `InsightsRoleCohort`, `InsightsModelCohort`, `InsightsCohortMetrics`, `InsightsRunSummary`, `InsightsTokenSummary`, `InsightsCostEvidence`, `InsightsCostReason`, `InsightsOutcome`, `InsightsOutcomeSummary`, `InsightsTaskCounts`, `InsightsWallSummary`, `InsightsRetrySummary`, `InsightsApprovalSummary`, `InsightsFailureKindCount`, `InsightsMemberSummary`, `InsightsRecommendation`, `InsightsRecommendationKind`, `InsightsRecommendationPriority`, `InsightsRecommendationEvidence`, `InsightsEvidenceCounts`, `InsightsCaveat`, `StoredInsightsRecord`, `InsightsStoreOptions`, `InsightsSaveResult`, `InsightsErrorCode`.

`InsightsReport` always has `schema`, `version`, integer `generatedAtMs`, `readOnly: true`, `advisoryOnly: true`, `config: { minSamples }`, `summary`, `cohorts: { templates, roles, models }`, `runs`, `recommendations`, `caveats` (ordered `{ code, message }` objects).

## 3. Builder input and validation

`InsightsInput`: `snapshots: unknown[]` is required; `traces?: InsightsTraceEventLike[] | null`; `usage?: unknown`; `modelRates?: Record<string, unknown> | null`; `minSamples?: number` (positive safe integer, default 5); `generatedAtMs?: number` (integer epoch ms from 0 through `INSIGHTS_MAX_TIME_MS`, default `Date.now()`). A plain input object with a non-array `snapshots` or non-array non-null `traces`, invalid `minSamples`/`generatedAtMs`, malformed rates or a malformed usage *envelope* throws `invalid_input`. Malformed individual snapshots and malformed individual usage requests are counted and excluded rather than throwing. Numeric aggregation overflow also yields `invalid_input`.

### Snapshots

A snapshot may be a raw team state (`members`/`tasks` at top level) or an envelope `{ team: TeamState, archived?: boolean }` when `team` is present and neither `members` nor `tasks` is at top level. A non-boolean `archived` on an envelope is malformed.

Recognized fields:

- Team: readable `id` (non-empty string, at most 256 chars, no ASCII control chars), integer `createdAt` in range, optional `phase` only `staged` or `running`, `members` and `tasks` arrays, optional `profile.name` for the template label. Other fields are ignored, not copied.
- Member: readable unique `id`; optional string `role`; `status` in `idle`, `working`, `removed`; optional model names from string `model` and `activeModel` (trimmed non-empty, deduplicated per member). Raw model names are used only for role-unique attribution and exact rate lookup.
- Task: readable unique `id`; `status` in `pending`, `claimed`, `in_progress`, `completed`, `failed`, `cancelled`; valid integer `createdAt` and `updatedAt`; optional `retryCount` non-negative safe integer (else treated as 0) and optional `attempt` positive safe integer (else treated as 1). `retrySignals = max(retryCount, attempt - 1)`. Optional non-empty trimmed `retryCode` is classified only, never emitted.

Exclusions (incremented in `summary.excluded`):

- `stagedOrEmpty`: `phase === 'staged'`, or zero tasks after validation.
- `inFlight`: a live (not archived) snapshot that is neither all-completed nor all-terminal. A failed live run with unfinished pending work is excluded as in flight; archived runs may be incomplete.
- `malformed`: any failed shape/type/range/uniqueness check above, a non-object, or a bad envelope.
- `duplicateTeam`: valid candidates sharing raw team id. One representative is chosen: archived before live, then larger `createdAt`, then lexicographically smaller SHA-256 of the normalized snapshot JSON. Others are excluded. Traces and requests are attached only to the chosen raw team id.

`origin` is `archived` when `archived === true`, else `live`. `template` is `profile.name` redacted/sanitized, fallback `custom`, max 64 code points. Role labels use the same rule, fallback `unassigned`, max 64.

### Run outcome, duration and retries

- `outcome`: `completed` when every task is completed; otherwise `failed` when any task failed; otherwise `cancelled` when every task is terminal and not all completed (i.e. all cancelled); otherwise `incomplete`. `success` is true only for `completed`. An archived run with a failed task is `failed` even if other tasks remain open; without a failed task and with open work it is `incomplete`.
- `wallMs`: start is team `createdAt`; end is the latest task `updatedAt` (team `createdAt` fallback only when no tasks, though empty tasks are excluded). If end is before start, `timestampSkew: true` and `wallMs: 0`; duration is never negative.
- `snapshotRetrySignals`: sum of task `retrySignals`. `traceRetryEvents`: count of accepted trace retry events. `observedRetrySignals` adds both; they may describe the same retry and are not deduplicated. `retriesPerRun` is rounded to six decimals and is `null` outside a qualifying cohort. In a per-run summary it is therefore normally `null` at default `minSamples: 5` and equals `observedRetrySignals` only when `minSamples` is 1.
- Task counts: `total`, `completed`, `failed`, `cancelled`, and `open` for pending/claimed/in_progress.

### Trace evidence

`traces` defaults to an empty list. An event is considered for an included run only when its `teamId` matches the already selected run; events for unmatched teams or excluded/duplicate snapshots increment `evidence.trace.ignoredUnmatchedOrExcluded`. For a selected team, an event must be a plain object with a valid `teamId`, `kind` in `model`, `tool`, `approval`, `retry`, `task`, `status`; otherwise it increments `rejected`. Accepted events increment the run's `traceEventCount`; other fields are consumed only as below.

- `approval`: `decision` approved increments approved; denied increments denied and failure kind `approval_denied`; expired increments expired and `approval_expired`; pending or absent increments pending; any other value increments `other`. Only denied/expired produce failure kinds.
- `retry`: increments trace retries and `observedRetrySignals`; a non-empty string `errorCode` is mapped to the fixed failure vocabulary. It does not increment snapshot retry signals.
- `model`: non-empty string `model` of at most 256 chars marks the model as present in the run's model cohort. `status === 'error'` adds a classified `errorCode`, or `model_error` when absent.
- Any other kind with `status === 'error'`: `tool` falls back to `tool_error`; other kinds fall back to `other_error`; a supplied non-empty `errorCode` is classified instead. Caller-supplied `errorCode` classification order is rate limit/quota/429 -> `rate_limit`; timeout/deadline -> `timeout`; auth/401/403 -> `auth`; approval -> `approval`; validation/schema/parse/malformed -> `validation`; network/ECONN/socket/DNS/fetch -> `network`; cancel -> `cancelled`; tool -> `tool_error`; model/overload/provider/upstream/5xx -> `model_error`; otherwise `other_error`.
- Snapshot-derived failure kinds: every failed task adds `task_failed`; every cancelled task adds `task_cancelled`; every task with a non-empty `retryCode` also adds its classified kind. Counts across sources/categories can overlap. `failureKinds` is sorted by count descending, then kind lexicographically. Raw codes and messages never appear.
- `summary.evidence.trace`: `seen`, `countedForIncludedRuns`, `ignoredUnmatchedOrExcluded`, `rejected`, `runsWithoutTrace` (included runs with zero accepted trace events). Missing trace evidence makes retry/approval/failure-kind counts potential undercounts; indexes/rotation are external.

### Usage evidence and model rates

`usage` absent/null means `provided: false` and no requests. Otherwise it must be a plain object with `schema === 'agent-teams-usage-budget-report'`, `version === 1`, and an array `requests`; otherwise `invalid_input`. Each request is validated independently: readable `teamId`/`requestId`, `source` in `actual`/`estimate`, non-empty trimmed `model` at most 256 chars (raw string preserved for matching), integer `atMs` in range, plain `tokens` with non-negative safe-integer `input`, `output`, `cacheRead`, `cacheWrite`, and `totalTokens` equal to their safe sum. Unknown extra request fields are ignored. Invalid records increment `rejected`.

Accepted requests are deduplicated by raw `(teamId, requestId)` key:

- Every repeat increments `duplicateRequests`, including an identical repeat. An identical repeat leaves the first record in place and is not rejected.
- If any field differs from the first record (`source`, `model`, `atMs`, `totalTokens`, or any token category), that key is conflicting. After scanning, all records for every conflicting key are dropped, and each conflicting key adds one to `rejected` (in addition to individually invalid records).
- Surviving requests are sorted by `atMs`, raw `teamId`, raw `requestId`, then matched by raw `teamId` to the chosen run. Requests for excluded/unmatched teams increment `ignoredUnmatchedOrExcluded`; matched ones increment `requestsIncluded`. A team has at most one included run after deduplication.
- `summary.evidence.usage`: `provided`, `requestsSeen` (raw array length), `requestsIncluded`, `ignoredUnmatchedOrExcluded`, `rejected`, `duplicateRequests`, `runsWithoutUsage`, `roleAttributedRequests`, `roleUnattributedRequests`.

`modelRates` absent/null means no rates configured. Otherwise it must be a plain object mapping raw model names (non-empty) to plain objects. Allowed keys are exactly `inputUsdPerMillion`, `outputUsdPerMillion`, optional `cacheReadUsdPerMillion`, optional `cacheWriteUsdPerMillion`; unknown keys or non-plain rates throw `invalid_input`. Input and output are required; every supplied rate must be a finite non-negative number. Rate names are matched exactly against raw request model names; they are never emitted. Rates configured with an empty map count as configured (`ratesConfigured: true`) but price nothing.

## 4. Cost and token honesty

Every token/cost scope uses the same computation as the usage ledger's rate-card arithmetic, implemented locally with decimal strings and BigInt fixed point:

- `requestCount`, `actualRequestCount`, `estimatedRequestCount`; tokens by category; `totalTokens`; `tokensFromActual`/`tokensFromEstimate`; `pricedTokens` (category token counts with an explicit rate) and `unpricedTokens` (missing entire model rate or missing cache category rate).
- For each priced category: `count * rate units * 10^(costScale - 6 - rateScale)`, where `rateScale` is the decimal scale of that rate and `costScale = max(rate decimal scales) + 6`. This converts USD per million tokens exactly without floating-point arithmetic.
- With rates configured, `exactUsd` is the trimmed exact decimal string from BigInt units and `valueUsd` is its finite JavaScript number rendering (otherwise null only if that number is non-finite). Without explicit rates, both are null even if tokens exist or are free.
- Cost object fields: `kind: 'rate_card_estimate'`, `isBilled: false`, `currency: 'USD'`, `valueUsd`, `exactUsd`, `ratesConfigured`, `complete`, `lowerBound`, `incompleteReasons`, `unpricedTokens`, `pricedTokens`, `estimatedRequestCount`, `actualRequestCount`.
- `incompleteReasons` order: `estimated_usage` when estimated request count is above zero; `unpriced_tokens` only when rates are configured and unpriced tokens exist; `no_explicit_rates` whenever no rates are configured (including an empty request list).
- `lowerBound = ratesConfigured ? unpricedTokens > 0 : totalTokens > 0`. `complete = ratesConfigured && estimatedRequestCount === 0 && unpricedTokens === 0`. Thus an empty request list with explicit rates is exact `'0'` and complete; estimated tokens keep cost incomplete even if priced; unpriced tokens make a configured-rate value only a lower bound.
- Costs are never bills. Free models need explicit zero rates to be complete; otherwise they are unpriced. `valueUsd`/`exactUsd` are sums for requests only within that scope (a model cohort prices only requests carrying that model label; a role prices only attributed requests), while run/task/retry/approval metrics for role/model cohorts describe whole runs containing that label. Do not sum overlapping cohorts or treat model-cohort token totals as total team cost.

## 5. Aggregation, cohorts, evidence and recommendations

Every included run is emitted in `runs` sorted by `runId`: `run-` plus first 16 lowercase hex chars of `sha256('agent-teams-insights-run-v1' + NUL + rawTeamId)`. This is a stable pseudonym, not reversible encryption and not a strong anonymizer for guessable ids. Run summaries contain `runId`, sanitized `template`, `origin`, `outcome`, `success`, `wallMs`, `timestampSkew`, counts/retries/approvals/failure kinds/tokens, `traceEventCount`, `usageRequestCount`, and cohort/run caveats (no raw ids).

`summary` is overall over all included runs and all included requests: snapshot inclusion/exclusion counts, outcomes, runs, completion rate, tasks, task completion rate, wall duration, retries, approvals, failure kinds, tokens and evidence counts. Counts report `roundRatio = Math.round((numerator / denominator) * 1e6) / 1e6`; mean wall duration rounds milliseconds to three decimals; median of an even count is the arithmetic mean of the two middle durations.

Cohorts:

- `cohorts.templates` groups included runs by sanitized template label, sorted label ascending. Metrics cover whole runs and all their requests.
- `cohorts.roles` groups by sanitized role label. A run belongs to each role present among its members; member `observations` counts member entries in those runs, split by current member status `idle`/`working`/`removed`. Requests are credited to a role only when the request's raw model maps to exactly one role among the run's selected members' configured `model` and `activeModel` values. A model shared by different roles or unknown in that run credits no role. `usageAttribution.attributedRequests` and token/cost metrics cover attributed requests only; `unattributedTeamRequests` is all requests in role-containing runs minus attributed ones. The role caveat list always includes `role_usage_attributed_only`. Report-level `evidence.usage.roleUnattributedRequests` counts all included requests not attributed to any role.
- `cohorts.models` groups by sanitized redacted model label, fallback `unknown`, max 80 code points. A run belongs to a model label when a member configured that model, an included usage request carried it, or an accepted model trace event reported it. Non-token metrics cover whole runs containing the label; token/cost metrics cover only included requests whose sanitized model label matches. Redaction can merge distinct raw names under one label; cohorts are observational aggregates, not isolated model benchmarks. Raw names are still used separately for rate lookup and role attribution.

`cohorts.*` are sorted by label ascending. Template, role and model cohorts overlap: one run, its tasks and its requests can appear in multiple cohorts, and role plus model attribution is not jointly additive. Report caveat `cohorts_overlap_not_additive` appears whenever a role or model cohort exists.

### Sample size

`minSamples` (default 5) is positive and independently gates the overall summary and each cohort. Every row always carries raw counts, sums and token totals. For a group with `runs < minSamples` (or zero runs): `meetsMinSamples: false`, `completionRate: null`, `taskCompletionRate: null` (also null at zero tasks), `wallMs.meanMs` and `medianMs: null`, and `retries.retriesPerRun: null`; raw outcomes, tasks, `wallMs.totalMs`, retry counts, approvals, failure kinds, tokens and cost remain present. `retriesPerRun` requires `runs > 0 && runs >= minSamples`. Rates are withheld below the threshold, so no recommendations are based on under-sampled cohorts.

### Recommendations

Recommendations are deterministic suggestions only, each `advisory: true`, `requiresReview: true`, with `id = 'ins_' + first 16 hex of sha256(JSON.stringify({ kind, target, evidence }))`, `target`, human-readable `summary`, structured `evidence`, and ordered `caveats`. Sorting is priority high -> medium -> low, then kind `model_switch`, `role_staffing`, `gate_review`, `task_split`, then target dimension, label and id.

1. **`model_switch`** (target dimension `model`, label lowest-rate qualifying model). Consider only model cohorts with `meetsMinSamples` and non-null completion rate. Select best/worst by rate descending, observed retries ascending, runs descending, label ascending; compare first and last distinct models. Emit when `bestRate - worstRate >= 0.2` (with 1e-12 numeric tolerance). Priority `high` when gap >= 0.4, else `medium`. Evidence: worst `runs`, worst `completionRate`, `other: { label: bestModel, runs, completionRate }`, and worst `retries` (observed signals). Caveats: `observational_not_causal`, plus `cost_incomplete_or_unpriced` if either model's cost is incomplete. Summary suggests a bounded trial and comparison on the caller's own workload, not an automatic model switch.
2. **`role_staffing`** (dimension `role`): for each role with `meetsMinSamples` and non-null completion rate strictly below `0.75` (tolerance 1e-12). Priority `high` when rate <= 0.5, else `medium`. Evidence: runs, completion rate, observed retry signals, failed tasks, cancelled tasks (all run-level). Caveats: observational. Suggest staffing/ownership clarification only after checking task mix.
3. **`gate_review`** (dimension `template`): for each template with `meetsMinSamples` and at least one denied or expired approval in accepted traces. Priority `medium`. Evidence: runs, completion rate, denied and expired approval counts. Caveat: observational. Suggests reviewing approval criteria/guidance/wait thresholds while keeping the gate; never removes a gate.
4. **`task_split`** (dimension `template`): for each template with `meetsMinSamples`, non-null mean wall time at least `1800000 ms`, and at least one observed retry signal or failed or cancelled task. Priority `low`. Evidence: runs, completion rate, mean wall ms, observed retries, failed tasks, cancelled tasks. Caveat: observational. Suggests splitting large deliverables into smaller independently verifiable tasks.

All recommendation text uses sanitized cohort labels, percentages rounded to one decimal and durations rounded for display; thresholds are fixed heuristics, not learned or causal conclusions. Zero qualifying triggers yields `recommendations: []`.

### Caveats

Caveats are `{ code, message }` objects in fixed order: `no_eligible_runs`, `small_samples`, `archived_incomplete_included`, `missing_trace_evidence`, `missing_usage_evidence`, `estimated_usage_present`, `cost_incomplete_or_unpriced`, `role_usage_unattributed`, `role_usage_attributed_only`, `cohorts_overlap_not_additive`, `retry_sources_may_overlap`, `timestamp_skew_clamped`, `observational_not_causal`.

Report-level triggers: `no_eligible_runs` when zero runs included; `small_samples` when any included template/role/model cohort is below `minSamples` (no runs yields only no-eligible); `archived_incomplete_included` when any run outcome is `incomplete`; `missing_trace_evidence` when any run accepted zero trace events; `missing_usage_evidence` when runs exist and usage requests are empty or any run has no requests; `estimated_usage_present` when overall estimated request count > 0; `cost_incomplete_or_unpriced` when runs exist and overall cost is not complete; `role_usage_unattributed` when any included request was not attributed to a role; `cohorts_overlap_not_additive` when role or model cohorts exist; `retry_sources_may_overlap` when both trace retry events and snapshot retry signals are positive overall; `timestamp_skew_clamped` when any included run had skew; `observational_not_causal` when runs exist. An empty eligible report still carries fixed zero/empty totals and the cost shape for the supplied rates.

Cohort caveats: `small_samples`, missing trace/usage evidence, estimated usage, incomplete cost; roles also always carry `role_usage_attributed_only`. Cohort lists do not add `observational_not_causal`; that appears at report level and on each recommendation. Run caveats: missing trace, missing usage, estimated usage, incomplete cost, timestamp skew. The full prose messages are exported only inside emitted `{ code, message }` caveat objects; raw exception text is never embedded.

## 6. Privacy and redaction

The builder extracts only allowlisted facts. It does not copy raw team ids, member ids/names, task ids/titles/descriptions/subjects, prompts, outputs, errors, retry codes, trace metadata, request ids or raw model strings into report fields.

- User-facing labels (`template` from `profile.name`, `role` from member role, `model` from model/trace/usage names) pass through `redactTraceString` from the trace module (secret assignments, bearer/basic tokens, URL credentials, known key formats and PEM blocks are redacted or replaced), then ASCII control characters and whitespace runs are collapsed to single spaces, trimmed, and code-point-truncated to the limits: template/role 64 code points ending `...`; model 80 code points ending `...`. Empty labels use `custom`, `unassigned`, `unknown` respectively.
- Secrets present inside label text are redacted, but non-secret label text (for example a role phrase or a non-secret project name) remains visible. Redaction is not a guarantee against identifying or sensitive non-credential text; callers should supply role/template/model names that are appropriate to retain in reports. Secret key names/separators may remain around `[REDACTED]` values.
- Raw ids used for correlation are hashed into opaque `run-<16 hex>` pseudonyms. Low-entropy ids can be guessed by hashing candidates; this is pseudonymization, not encryption or anonymity. Request/member/task ids are not emitted even in hashed form.
- Raw model names drive exact rate lookup and unique-role attribution; only redacted labels are emitted. Raw error/retry codes drive classification into the fixed vocabulary only. Usage request and trace team ids drive matching only.
- Numeric aggregates, timestamps, counts and recommendation evidence remain in the report; privacy filtering does not suppress operational metadata. Aggregate reports of tiny groups can still reveal facts about those groups; `minSamples` suppresses derived rates/means and recommendations but raw counts and totals intentionally remain for transparency.
- Recommendation IDs and run IDs and the envelope digest are SHA-256 values, not secrecy mechanisms. Input data is not encrypted at rest by this module.

## 7. Determinism and serialization

`buildTeamInsights` is deterministic for fixed content and `generatedAtMs`. Snapshot order affects exclusion counters for duplicates only through selection: the same representative wins regardless of order (archived, newest, then content signature). Trace processing is order-independent for counts and observed-model presence because only numeric additions and label sets are emitted; usage input is sorted after deduplication; runs are sorted by `runId`; cohorts by label; failure kinds by count then text; recommendations by explicit total order. It never calls `Date.now()` when `generatedAtMs` is supplied. It does not mutate inputs. JSON property order is fixed by object construction, so `JSON.stringify(report)` is byte-stable for equal inputs.

`serializeInsightsRecord(report, { revision, savedAtMs })` first requires a plain report object with schema/version, valid `generatedAtMs`, `readOnly === true`, `advisoryOnly === true`, valid positive `config.minSamples`, plain `summary`, `cohorts` with array `templates`/`roles`/`models`, and arrays `runs`/`recommendations`/`caveats`; `revision` must be a positive safe integer and `savedAtMs` a valid timestamp. Invalid shape/metadata throws `invalid_input`. It then emits one compact JSON line plus `\n`:

```json
{"schema":"agent-teams-insights-record","version":1,"revision":1,"savedAtMs":1700000000000,"digest":{"algorithm":"sha256","value":"<64 lowercase hex>"},"report":{...}}
```

Property order is exactly `schema`, `version`, `revision`, `savedAtMs`, `digest` (`algorithm`, `value`), `report`. The digest is SHA-256 over UTF-8 `JSON.stringify(report)` exactly as supplied, not over a canonicalized form and not including envelope fields. It detects truncation or edits to report bytes, but is not a signature/MAC: anyone able to rewrite the file can recompute it.

`parseInsightsRecord` accepts a JSON string or `Uint8Array`/Buffer bytes (other types -> `corrupt_store`). It parses JSON strictly (invalid/truncated -> `corrupt_store`), requires an envelope plain object with exactly the six keys above, exact schema and version, positive safe-integer revision, valid savedAtMs, digest object with exactly `algorithm`/`value`, algorithm `sha256`, 64 lowercase hex digest, and a report passing the same top-level shape check as serialization. It recomputes SHA-256 over `JSON.stringify(parsed.report)` and rejects mismatch as `corrupt_store`. Deep report fields beyond that top-level shape are not semantically revalidated and unknown deep fields survive JSON parsing; recomputing a digest after a deliberate edit will pass because this is accidental-integrity protection only. Parsing returns a fresh plain object (no class prototypes or methods). Invalid UTF-8 is decoded with Node replacement behavior; if the resulting text still parses but changes the report digest, verification rejects it.

Result `StoredInsightsRecord`: `{ schema, version, revision, savedAtMs, digest: { algorithm: 'sha256', value }, report }`.

## 8. Durable store

`new InsightsStore(options)` validates plain options: non-empty string `dir`; `maxRecordBytes` positive safe integer default 16 MiB; `lockTimeoutMs` non-negative safe integer default 10000; `lockStaleMs` positive safe integer >= 100 default 30000. Bad options throw `invalid_config`. Constructor performs no filesystem I/O. `dir` is resolved absolute; `filePath = join(dir, 'insights.json')`; transient lock is `join(dir, '.insights.lock')`; save temp files are `.insights.<pid>.<uuid>.tmp` in the same directory.

Reads (`readRecord`, `read`, `revision`) never create files or acquire the lock. `stat(filePath)` ENOENT returns null (and `revision()` returns 0). Non-file path or size strictly greater than `maxRecordBytes` throws `corrupt_store` with the file path. Missing again between stat and read returns null. Read/parse failures from `parseInsightsRecord` are wrapped as `corrupt_store` including the file path. Other native read/stat errors propagate. `readRecord()` returns the verified envelope or null only when absent; `read()` returns its `report` or null; `revision()` returns stored positive integer revision or 0. A corrupt existing record throws rather than returning null.

`save(report, savedAtMs = Date.now())`:

1. Validate report top-level shape and `savedAtMs` before creating directories or taking the lock; failures are `invalid_input`.
2. `mkdir(dir, { recursive: true })`. Acquire cross-process lock file with `open(lockPath, 'wx')`; write `{ pid, token, at }` JSON plus newline, fsync it and close. Only the holder proceeds.
3. Under the lock read existing file. Missing -> next revision 1. Existing -> verify its checksum; corrupt/oversize/non-file throws `corrupt_store` and is never overwritten. Existing valid -> next revision is stored revision + 1 (safe-integer exhaustion -> `invalid_input`).
4. Serialize the new envelope with that revision. UTF-8 byte length > `maxRecordBytes` -> `invalid_input` without replacing the old file.
5. Open a unique sibling temp file with `wx`, write UTF-8 content, fsync, close, then rename over `insights.json` in one same-directory atomic replacement. On failure before/during rename, close/unlink the temp best-effort and leave the previous valid record as it was. Directory entries themselves are not fsynced; the temp file is.
6. Return `{ revision, savedAtMs, digest, bytes, path: filePath }`, where `bytes` is the UTF-8 envelope size and digest is the report digest. Release the lock in `finally`, re-reading the lock and unlinking only when its token matches the caller's; missing lock is tolerated and release errors never mask the operation result.

Lock behavior: if creation gets `EEXIST`, stat the lock; if its mtime age is strictly greater than `lockStaleMs`, unlink it (even if lock content is malformed or another process appears to hold it) and retry acquisition. `ENOENT` during stat/unlink race retries. A fresh foreign lock is never modified. Retry delay is `min(50, 4 + attempt * 3)` ms. If elapsed wall time from acquisition start reaches `lockTimeoutMs` while a fresh lock remains, throw `lock_timeout` with the lock path. `lockTimeoutMs: 0` still permits one immediate creation attempt. A failure while writing/syncing the newly created lock closes it and best-effort unlinks that incomplete lock, then rethrows.

Limits: this is an advisory lock on a local filesystem using mtime and wall clock, not a distributed lock. Clock changes or very long pauses can make stale recovery early or late; there is no owner-heartbeat update. Readers are lock-free and rely on atomic rename seeing either the complete previous record or the complete new one. Concurrent savers via the same module/other processes serialize on the lock; the test suite exercises four spawned Node workers. Only the latest report is retained; old revisions are overwritten, not archived. Recovery from corrupt storage is manual operator action after investigation; automatic reset/overwrite is intentionally refused.

## 9. Error behavior summary

- `buildTeamInsights`: `invalid_input` for invalid top-level arguments, invalid usage envelope/rates, numeric overflow. Individual malformed snapshots/requests are counted, not thrown.
- `serializeInsightsRecord` / `save` / `parseInsightsRecord`: `invalid_input` for bad report shape/metadata or oversize new record; `corrupt_store` for damaged persisted bytes/shape/checksum.
- `InsightsStore` constructor: `invalid_config`.
- `InsightsStore.read*`/`revision`/`save`: `corrupt_store`, `invalid_input`, `lock_timeout`; other native filesystem errors propagate.
- `parseInsightsRecord`: any validation/parse/digest failure is `corrupt_store`, including wrong input type.

## 10. Verification evidence and honest limits

Targeted emit (from `E:/Projeccctt/dsh-agent-teams`) produced the checked-in generated artifacts above with exit 0:

```powershell
npx tsc src/team-insights.ts --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --noUncheckedIndexedAccess --declaration --declarationDir lib/types --outDir lib --rootDir src --skipLibCheck --esModuleInterop --forceConsistentCasingInFileNames --allowImportingTsExtensions --rewriteRelativeImportExtensions --types node
```

Focused tests (`scripts/team-insights.test.mjs`, Node built-in test runner, temp directories under OS tmp, cleaned in `finally`):

- Source target: `node --test scripts/team-insights.test.mjs` -> **11 tests, 11 pass, 0 fail** (about 1.2 s).
- Emitted target: `$env:INSIGHTS_TEST_TARGET = 'lib'; node --test scripts/team-insights.test.mjs; Remove-Item Env:INSIGHTS_TEST_TARGET` -> **11 tests, 11 pass, 0 fail** (about 1.0 s), including child workers importing the emitted JS.
- Strict targeted no-emit typecheck of `src/team-insights.ts` with the flags above minus emit/declaration flags -> exit 0. Only npm configuration notices were printed on stderr.

Coverage by test: one completed/priced run with approvals, retries and `gate_review`; archive/live skew and exclusion accounting; ten-run benchmark with all four recommendation kinds, deterministic order under reversed input and `minSamples` suppression; estimated/unpriced/missing-rate cost honesty; privacy sentinel redaction; role attribution with shared/unknown/conflicting usage; argument/option validation; checksummed envelope roundtrip and tamper/truncation/wrong-version/oversize rejection; store lifecycle, revisions, corruption refusal and max-byte refusal; foreign/fresh/stale lock behavior and timeout; four concurrent spawned workers producing consecutive unique revisions.

Limits: verification is targeted module testing on this repository's Windows host, not a whole-repository clean build, full test suite, backend route/UI integration, real usage-ledger/team fixture capture or Desktop dogfood. Crash-durability under power loss, network filesystems, many-process long soak, Windows-to-other-OS rename semantics, huge histories and adversarial JSON objects are not stress-tested. Tests exercise synthetic fixtures, mock-host or child-process concurrency only and are not evidence of real Desktop behavior. The builder's recommendations are heuristics from those fixtures; no production efficacy or causal claim is made.
