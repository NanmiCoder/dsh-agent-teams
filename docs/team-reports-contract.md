# Team reports, comparisons and scorecards — engine contract (v0.5.0)

Status: pure domain engine implemented in [team-reports.ts](../src/team-reports.ts) and covered by [team-reports.test.mjs](../scripts/team-reports.test.mjs). Runtime routes, tools, CLI and frontend wiring are **not** part of this module (integration owner: t9). No billing, provider or live-host evidence is claimed here; the tests use synthetic recorded-state fixtures.

## 1. Scope and guarantees

The engine turns caller-supplied, already-recorded facts into four versioned document types:

| Document | Schema constant | Builder |
| --- | --- | --- |
| Factual run report | `agent-teams-run-report` | `buildRunReport(input)` |
| Two-run comparison | `agent-teams-run-comparison` | `compareRunReports(baseline, candidate, options?)` |
| Role/model/template scorecards | `agent-teams-scorecards` | `buildTeamScorecards(reports, options?)` |
| Frontend render model | `agent-teams-report-view` | `buildReportView(document)` |

All carry `version: 1` (`TEAM_REPORTS_VERSION`). The module is pure and deterministic: it reads no clock, filesystem, network, environment or model; it does not import the ledger, storage, runtime or provider adapters. Output depends only on the arguments. It never mutates its inputs, never starts/stops/reconfigures a run, never changes templates or routing, and never persists or commits anything.

Errors are `TeamReportError` with `code: "invalid_input" | "limit"` and an optional `path` (for example `team.tasks[0].subject`). Malformed shapes, unknown input keys, unsupported enum values, unsafe integers, raw text above the parser limit and invalid rates fail the call; they are not guessed or coerced. Some aggregate-size violations use `limit`.

## 2. Factual run report

### 2.1 Input

`ReportRunInput` (strict keys `team`, `runId?`, `branch?`, `asOf?`, `endedAt?`, `template?`, `artifacts?`, `commits?`, `usage?`). It is a report-specific projection, not a `TeamState` verbatim:

- `team`: `{ id, name, description?, createdAt, phase?: "staged"|"running", halted?, haltedAt?, escalated?, profile?: { name? }, members?, tasks? }`. `description` is the objective shown in the report. `profile.name` is only the fallback template label when explicit `template` is absent.
- `team.members[]`: `{ name, role?, provider?, model?, activeProvider?, activeModel?, status: "idle"|"working"|"removed", joinedAt, fallbackActive?, lastError?, spawnError?, stopping? }`. Active provider/model win over configured provider/model; absent becomes `unknown`. Only whether an error string exists is reported (`hasRecordedError`); error text is never copied.
- `team.tasks[]`: `{ id, subject, status, kind?, assignee?, dependencies?, attempt?, retryCount?, retryAfter?, verdict?, findings?, changedPaths?, createdAt, updatedAt }`. Statuses: `pending`, `claimed`, `in_progress`, `completed`, `failed`, `cancelled`. Kinds: `requirements`, `implementation`, `verification`, `review`, `repair`, `integration`, `work`. Findings are read only for `resolved !== true`; finding prose/severity is not serialized. `changedPaths` contributes only a sanitized count to each task and a union list at report level.
- `template?`: `{ id?, name, version? }`; otherwise derived from `team.profile.name` or `custom`.
- `artifacts?[]`: `{ kind?, title, sha256?, taskId?, member?, createdAt?, commit?: { sha, repo?, message?, summary?, at? } }`. `commits?[]`: `{ sha, repo?, summary?, message?, at? }`. Commit ids must be 7–64 hex characters and are lowercased; SHA-256 must be 64 hex characters and is lowercased. Commit `summary` wins over `message`.
- `usage?`: `{ requests: [{ requestId, teamId, model, source: "estimate"|"actual", atMs, updatedAtMs?, totalTokens?, memberId?, tokens: { input, output, cacheRead, cacheWrite }, provenance?: { authority: "host"|"provider", event, schemaVersion: 1 } }], rates?: Record<model, { inputUsdPerMillion, outputUsdPerMillion, cacheReadUsdPerMillion?, cacheWriteUsdPerMillion? }> }`. See §2.6.
- Timestamps are non-negative safe integer epoch milliseconds. `runId` defaults to the sanitized `team.id`; `branch` defaults to `null`. Inputs are bounded raw text: default 16,384 characters, larger limits only where noted in code (for example task subjects use the hard limit then truncate to 160 output characters).

The module does not extract this input from a `TeamState`, trace store, workspace, Git or usage ledger. A runtime adapter must filter the ledger to this team (`teamId` mismatch is rejected), map fields explicitly, and keep raw prompts/outputs/errors out of the input. Real integration and real-host evidence are still pending.

### 2.2 Redaction, bounds and ordering

`sanitizeReportText(value, maxChars)` runs `redactTraceString` from [trace-store.ts](../src/trace-store.ts) (PEM blocks, URL credentials, secret assignments, bearer/basic tokens, JWTs, known provider key formats → `[REDACTED]`), collapses control characters and whitespace, trims, then truncates on Unicode code points with `…` (the result fits `maxChars`). Redaction is pattern-based defense in depth, **not** a guarantee that every secret in free text is detected. A value that becomes empty where text is required is rejected; explicit optional fallbacks apply (for example `unassigned`, `unknown`, `custom`, `(no objective recorded)`).

Only bounded labels and computed facts are serialized. Prompts, member outputs, command output, error messages, finding text and raw task evidence are never copied. Derived messages are fixed templates containing sanitized ids/names/counts. Risks and next steps are suggestions only.

Items are sorted for stable output: members by sanitized name then raw name; tasks by sanitized id then raw id; artifacts by kind/title/hash/member/task/createdAt; commits by sha/repo/summary/at then deduplicated by `(sha, repo)`; changed paths and dependencies lexically. Risks sort by severity (`high`, `medium`, `low`, `info`); next steps by priority (`high`, `normal`, `low`); equal ranks retain deterministic generation order (members/tasks in sorted order).

Output bounds (`TEAM_REPORT_LIMITS`): members 100, tasks 200, artifacts 100, commits 100, changed paths 100, risks 100, next steps 100, blocking dependencies shown per task 16 (full count kept in `blockingDependencyCount`). Each bound list has `items`, `total`, `truncated`. Counts, retry totals and usage aggregates are computed from **all** parsed inputs, not only retained items. When anything was omitted, a limitation sentence names each omitted count; totals and flags remain explicit.

Label bounds: task subject 160, objective 500, team/artifact/run labels 120, ids and assignee 80, provider 64, model 120, role 64, changed path/repo 240, commit summary 160, version 64. IDs used for internal attribution (raw task id, raw assignee, raw member name) are matched before output sanitization; comparisons and scorecards then operate on the reported items and explicitly flag collisions/truncation where relevant.

### 2.3 Run status and timeline

`status` is derived: `staged` when `phase === "staged"`; else `halted` when halted; else with open tasks (`pending`, `claimed`, `in_progress`): `active` if any claimed/in-progress, else `blocked` if every pending task is blocked, else `ready`; with no open tasks: `empty` if no tasks, `completed` if all completed, `partial` if some completed, `failed` if any failed, otherwise `cancelled`. `ReportRunStatus` is the union of these plus `staged`, `halted`, `active`, `blocked`, `ready`.

A pending task is `blocked` only when it lists a dependency whose recorded status is not `completed` (including unknown ids); blocking ids are deduplicated and sorted. Non-pending tasks are not counted blocked. Per-task `durationMs = max(0, updatedAt - createdAt)`; `retried = retryCount > 0 || attempt > 1`; failed/generic tasks without attempts normalize `attempt`/`retryCount` to 0.

`timeline.startedAtMs = team.createdAt`. `latestActivityAtMs` is the maximum of creation, halt time, member joins, task creation/update, artifact/commit timestamps and usage `atMs`/`updatedAtMs`. `generatedAtMs = asOf ?? latestActivityAtMs`. `endedAtSource`: `explicit` when `endedAt` is supplied (must not precede creation); otherwise terminal statuses use `last_activity` (or `created_at` when latest equals creation); non-terminal statuses use `as_of` when generatedAt is at/after latest activity else `last_activity`. `durationMs = max(0, endedAt - createdAt)` is elapsed recorded run age, not active compute time. If recorded activity postdates `asOf`, `clockSkewDetected` is true, the timeline keeps the real latest time, duration is clamped at zero and a limitation records the skew.

### 2.4 Members, tasks and retries

`members.counts`: `total`, `idle`, `working`, `removed`, `withRecordedErrors` (non-removed members with `lastError` or `spawnError`). `ReportMemberFact` keeps name, role, provider, model, status, joinedAtMs, fallbackActive, hasRecordedError, stopping.

`tasks.counts`: `total`, counts per status, `blocked`, `ready` (pending, not blocked), `open` (pending + claimed + in_progress). `ReportTaskRef` keeps id, subject, status, kind, assignee, blocked, blockingDependencies (first 16), blockingDependencyCount, attempts, retryCount, retryScheduled, retried, verdict, unresolvedFindings, changedFileCount, createdAtMs, updatedAtMs, durationMs.

Retry totals: `automaticScheduled` = sum of recorded `retryCount`; `extraAttempts` = sum of `max(0, attempt - 1)`; `tasksWithRetrySignals` = tasks with `retryCount > 0` or `attempt > 1`; `pendingScheduled` = non-terminal tasks with `retryCount > 0` and a recorded `retryAfter`. `retryScheduled` on a task follows that same recorded-field rule; the report does not inspect the scheduler or claim a retry actually ran.

### 2.5 Risks and next steps

These are deterministic templated suggestions derived from recorded facts, never mutations. Raw error/finding text is omitted.

| Risk code | Severity | Next-step action(s) | Trigger |
| --- | --- | --- | --- |
| `awaiting_plan_approval` | low | `review_plan` (high) | staged phase |
| `team_halted` | high | `resume_or_archive_run` (high) | halted |
| `run_escalated` | high | `resolve_escalation` (high) | escalated |
| `member_recorded_error` | medium | `resolve_member_error` (normal) | non-removed member with recorded error |
| `member_stopping` | low | — | member stopping |
| `task_failed` | high | `review_failed_task` (high) | task failed |
| `review_changes_requested` | high for reject, medium for needs_revision | `address_review_findings` (high) | verdict needs_revision/reject |
| `task_blocked` | medium | `wait_for_dependencies` (normal) | blocked pending task |
| `retry_scheduled` | medium | — | pending recorded retry schedule |
| `task_cancelled` | low | `review_cancelled_task` (normal) | cancelled |

Additional next steps: `claim_ready_task` (normal) for ready pending tasks; `monitor_active_task` (low) for claimed/in-progress; `reconcile_usage` (low, target usage) when estimated requests remain; `review_and_close_run` (high) for completed runs; `plan_tasks` (normal) for empty runs. Task-action steps (claims, monitors, close/plan) are suppressed while staged or halted. Each risk/step targets `{ type: "run"|"task"|"member"|"usage", id }`.

### 2.6 Usage accounting and rate-card estimates

Usage is grouped into `estimated` and `actual.total`, with actual split into `host` (provenance authority host), `provider` (authority provider) and `unverified` (actual with no provenance, i.e. manual/unattested). Provenance is accepted only on actual records and must be exactly `{ authority: "host"|"provider", event, schemaVersion: 1 }`; an estimate with provenance is rejected. The report does **not** itself attest that provenance: it trusts the caller-supplied records. Only the usage adapters/ledger in the runtime can establish host/provider origin; a fabricated provenance object would be accepted here. The ledger’s minted actual provenance is the intended source. Missing usage is empty facts, not zero-billed.

Each breakdown has `requestCount`, `tokens` per category, `totalTokens`, `pricedTokens`, `unpricedTokens`, and `cost: { kind: "rate_card_estimate", isBilled: false, currency: "USD", ratesConfigured, usdExact, usdValue, complete, lowerBound }`. Token counts are non-negative safe integers; `totalTokens` if supplied must equal the sum of the four categories; totals are overflow-checked safe integers. Request ids must be unique and `teamId` must equal `team.id`.

Rates are explicit caller-supplied USD per **million** tokens for a model key (exactly `inputUsdPerMillion`, `outputUsdPerMillion`, optional `cacheReadUsdPerMillion`, `cacheWriteUsdPerMillion`; finite 0…1,000,000, decimal with at most 100 fractional digits). Up to 1,000 model entries. There are no built-in prices, provider lookups, discounts, taxes or currency conversion. For each category with a nonzero token count: if the model is absent or that category rate is absent/null, those tokens are `unpricedTokens`; otherwise they are `pricedTokens` and contribute `tokens × rate / 1,000,000`. Accumulation is exact decimal via bigint; the bucket total is rounded half-up to the nearest `0.000001` USD and `usdExact` is a six-decimal string; `usdValue` is its Number. Zero-token categories need no rate.

`ratesConfigured` is true only when a non-empty rates table was supplied. If no rates are configured, `usdExact`/`usdValue` are `null`, `complete` false; unpriced token counts still show which tokens lack prices. With rates configured, `complete = unpricedTokens === 0` and `lowerBound = unpricedTokens > 0`. A partial price is a lower-bound estimate, never a complete total; missing categories are excluded, not treated as zero. `usdValue` may carry binary floating-point representation artifacts; use `usdExact` for display. USD values are estimates, never invoices, quoted charges or measured spend.

`usage.caveats[]` uses stable codes: `no_usage_records`, `no_explicit_rates`, `estimated_usage_unreconciled`, `actual_usage_without_provenance`, `unpriced_tokens`, with factual messages and counts. `costNotice` is `TEAM_REPORT_COST_NOTICE`. Run-level `usage` has no single combined cost; the view table shows estimated, actual total and the three actual provenance rows.

### 2.7 Artifacts

`artifacts` has `items`, `total`, `truncated`, `commits: { items, total, truncated }`, `changedPaths: { items, total, truncated }`. Artifacts keep sanitized kind/title, optional normalized sha256/task/member/createdAt; commits from artifact records and the explicit list are merged then deduplicated. Changed paths are the deduplicated sorted union of each task’s sanitized changed paths. `limitations` always includes the omission of raw prose, pattern-redaction limits, elapsed-age duration semantics and the rate-card-not-billed statement; truncation/clock skew append further notes.

### 2.8 Top-level shape

`RunReport`: `schema`, `version`, `notice` (`TEAM_REPORT_NOTICE`), `run { id, name, branch, template { id, name, version }, objective }`, `status`, `timeline { generatedAtMs, startedAtMs, endedAtMs, endedAtSource, durationMs, latestActivityAtMs, clockSkewDetected }`, `team { halted, escalated }`, `members { counts, items, total, truncated }`, `tasks { counts, items, total, truncated }`, `retries { automaticScheduled, extraAttempts, tasksWithRetrySignals, pendingScheduled }`, `usage`, `artifacts`, `openRisks { items, total, truncated }`, `nextSteps { items, total, truncated }`, `limitations`.

## 3. Comparing two runs or branches

`compareRunReports(baselineReport, candidateReport, { baselineLabel?, candidateLabel? })` accepts two reports already produced by `buildRunReport` (schema/version and core shape are checked; it is not a validator for arbitrary forged objects). It never mutates or recomputes them. Labels default to `branch ?? run.id`. Each side may be a run/branch snapshot; one side is the baseline and the other the candidate. `generatedAtMs = max(timeline.generatedAtMs)`.

Matched tasks are joined by reported task id. Task sets are comparable only when no redacted-id collisions occurred, neither report truncated its task list, and the id sets are identical. Otherwise `taskComparability.comparable` is false with a reason and `outcome` is `incomparable`; deltas and status changes are still reported as observations. `matched`, `onlyBaseline`, `onlyCandidate` are sorted. Matched status changes: entering `completed` = `improved`; leaving `completed` = `regressed`; any other changed status = `changed` (no better/worse claim); equal status is omitted.

Metrics (`key`: unit / direction):

| Key | Unit | Preferred direction |
| --- | --- | --- |
| `tasks.total` | count | neutral |
| `tasks.completed` | count | higher is better |
| `tasks.failed` | count | lower is better |
| `tasks.blocked` | count | lower is better |
| `tasks.cancelled` | count | neutral |
| `retries.automaticScheduled` | count | lower is better |
| `retries.extraAttempts` | count | lower is better |
| `retries.tasksWithRetrySignals` | count | lower is better |
| `duration.durationMs` | ms | lower is better |
| `members.total` | count | neutral |
| `usage.totalTokens` | tokens | neutral |
| `usage.estimated.totalTokens` | tokens | neutral |
| `usage.actual.totalTokens` | tokens | neutral |
| `usage.estimated.costUsd` | usd | neutral |
| `usage.actual.costUsd` | usd | neutral |

`delta = candidate - baseline`. If either value is `null` (missing USD rates), `delta: null`, assessment `not_comparable`. Neutral metrics are always `not_assessed` (even with zero delta). Directional metrics: zero → `unchanged`; otherwise higher/lower preference decides `improved`/`regressed`. USD metrics compare rate-card estimates from each report’s explicit rates; null never becomes zero. `usage.totalTokens` sums estimated plus actual total (may include unpriced tokens).

`outcome` when comparable counts improved/regressed status changes plus improved/regressed metrics: both present → `mixed`; only improved → `improved`; only regressed → `regressed`; none → `unchanged`. Caveats always state differences are observational and noncausal, duration is elapsed recorded age not compute time, and USD differences may reflect prices/missing actuals rather than spend; incomparability and the completed-only status classification append caveats. The full reports remain embedded in `baseline.report` / `candidate.report`.

## 4. Role, model and template scorecards

`buildTeamScorecards(reports, { minSamples? })` aggregates 1…500 run reports. Reports are sorted by `run.id`; duplicate run ids are rejected. Input must be built run reports with valid core shape. `minSamples` defaults to `TEAM_SCORECARD_MIN_SAMPLES = 5`, accepts safe integers 1…100000. Thresholds are fixed: low completion `< 0.75`, high retry-signal rate `> 0.25` (`TEAM_SCORECARD_THRESHOLDS`), applied to the displayed rates rounded to six decimals.

Only tasks with status `completed` or `failed` contribute samples; pending, claimed, in-progress and cancelled are excluded. For each sample:

- role = assignee’s member role in that same report, else `unattributed`;
- model = assignee’s member (active) model in that same report, else `unattributed` (provider is not part of the key);
- template = `report.run.template.name` or `custom`.

Each `ScorecardCohort` has `target`, `samples`, `completed`, `failed`, `completionRate` (completed/samples), `retriedTasks` (using `task.retried`), `retryRate` (retriedTasks/samples), `totalTaskDurationMs`, `meanTaskDurationMs` (rounded integer), `sufficientSamples = samples >= minSamples`. Rates are rounded to 6 decimals. Dimensions are `role.model.template`; cohorts are sorted lexically within each dimension and at most 100 distinct cohorts per dimension are allowed (`limit` error otherwise). `runCount` is the reports aggregated; `terminalTaskCount` is the samples used. `generatedAtMs` is the maximum report generated time.

Recommendations are emitted only for cohorts with sufficient samples: `review_low_completion` when completionRate < 0.75, `review_retries` when retryRate > 0.25 (both possible). Ordering: role, model, template; cohorts lexical; low-completion then retries within a cohort. Each has `id: "<scope>:<kind>:<target>"`, `advisory: true`, `requiresReview: true`, `autoApply: false`, `samples`, templated `reason` and `suggestedAction` saying any change needs explicit human approval and validation. The engine never applies, routes, edits or persists anything. Limitations state terminal-only sampling, attribution joins (removed/unknown/omitted member → unattributed), observational noncausal meaning and review-only recommendations; truncation in any input report adds undercount caveats. Scorecards aggregate only the reported task/member items, not omitted items behind truncation. `TEAM_SCORECARD_NOTICE` is included.

## 5. Structured view model and exports

`buildReportView(document)` accepts a run report, comparison or scorecards document and returns `ReportViewDocument`:

`{ schema: "agent-teams-report-view", version: 1, kind: "run"|"comparison"|"scorecards", title, subtitle, notice, generatedAtMs, metadata: [{ key, label, value }], sections: [{ id, heading, paragraphs[], bullets[], table: { columns: [{ key, label, align: "left"|"right" }], rows: (string|number|null)[][] } | null }], exports }`. This is the frontend view model for rendering and export; values are already sanitized/bounded report facts. `metadata` values are strings (`not recorded` for null).

- **run** sections: `members`, `tasks`, `retries`, `usage`, `risks`, `nextSteps`, `artifacts`, `limitations`. Metadata keys: `runId`, `status`, `objective`, `team`, `branch`, `template`, `generatedAtMs`, `startedAtMs`, `endedAtMs`, `endedAtSource`, `durationMs`, `halted`, `escalated`. Usage table rows: Estimated records, Actual records (total), Actual - host adapter, Actual - provider adapter, Actual - unverified manual; columns scope, records, tokens, priced tokens, unpriced tokens, rate-card USD estimate, completeness. Its runtime `exports` contains `markdown` and `json` only (no `pdf` entry).
- **comparison** sections: `comparability`, `metrics`, `statusChanges`, `caveats`. Metadata: `baseline`, `candidate`, `outcome`, `comparable`, `matchedTasks`, `generatedAtMs`. Metrics table shows label, unit, direction, baseline, candidate, delta, assessment; null cells render as text `not recorded`. If no status changes, a paragraph says so and no table is emitted.
- **scorecards** sections: `cohorts-role`, `cohorts-model`, `cohorts-template`, `recommendations`, `limitations`. Metadata: `runs`, `terminalTasks`, `minSamples`, `lowCompletionRate`, `highRetryRate`, `generatedAtMs`. Cohort tables expose target, samples, completed, failed, completionRate, retriedTasks, retryRate, meanTaskDurationMs, sufficientSamples (yes/no, left-aligned). Recommendations are paragraph/bullet text for human review.
- **comparison and scorecards** `exports` additionally contain `pdf: { mediaType: "application/pdf", producedByEngine: false, note: "Render this structured view in a client PDF exporter; this engine emits no PDF binary." }`. This is a capability descriptor only: the engine produces **no PDF bytes**. A client PDF exporter is not implemented by this task.

Renderers:

- `renderReportViewMarkdown(view)` validates the view schema/version and emits deterministic GitHub-flavored Markdown: `# title`, backtick subtitle, `> notice`, `## Summary` metadata bullets, then each section heading, paragraphs, `- ` bullets and GFM tables with `---:` for right-aligned numeric columns. Empty tables emit `_None recorded._`. Markdown-significant characters (`\ ` backtick `* _ [ ] < > | #`) in text/cells are backslash-escaped, so recorded labels/paths cannot inject Markdown/HTML; subtitle backticks are stripped. Output ends in exactly one newline.
- `renderReportJson(document)` accepts a run report, comparison or scorecards document and returns `JSON.stringify(document, null, 2) + "\n"`. It does not accept a view-only object.
- `renderReportMarkdown(document)` = `renderReportViewMarkdown(buildReportView(document))`.

All outputs are byte-deterministic for identical inputs (no locale/time formatting; timestamps stay numeric UTC epoch ms, units explicit). `buildReportView` checks the document header/kind; renderers check only the view header, so callers should pass documents produced by these builders rather than forged objects. The view model is the contract for future UI Markdown/JSON/PDF export controls; none of those UI controls or routes are wired here.

## 6. Constants and limits

`RUN_REPORT_SCHEMA`, `RUN_COMPARISON_SCHEMA`, `TEAM_SCORECARDS_SCHEMA`, `TEAM_REPORT_VIEW_SCHEMA`, `TEAM_REPORTS_VERSION = 1`. Notices: `TEAM_REPORT_NOTICE`, `TEAM_REPORT_COMPARISON_NOTICE`, `TEAM_REPORT_COST_NOTICE`, `TEAM_SCORECARD_NOTICE`.

`TEAM_REPORT_LIMITS` (frozen):

| Limit | Value | Meaning |
| --- | ---: | --- |
| `maxMembers` | 100 | retained member items |
| `maxTasks` | 200 | retained task items |
| `maxArtifacts` | 100 | retained artifacts |
| `maxCommits` | 100 | retained deduplicated commits |
| `maxChangedPaths` | 100 | retained unique changed paths |
| `maxRisks` | 100 | retained risks |
| `maxNextSteps` | 100 | retained next steps |
| `maxDependenciesShown` | 16 | blocking dependencies listed per task |
| `maxScorecardRuns` | 500 | reports aggregated per scorecard |
| `maxCohortsPerDimension` | 100 | distinct role/model/template cohorts each |
| `rawTextHardLimit` | 16384 | default maximum raw string length before sanitization |
| `maxTaskSubject` | 160 | task subject output limit |
| `maxObjective` | 500 | objective output limit |
| `maxLabel` | 120 | team/artifact/template title and team name limit |
| `maxId` | 80 | ids, assignee, run/branch/comparison labels |
| `maxModel` | 120 | model label |
| `maxPath` | 240 | changed path/repo label |
| `maxRateScale` | 100 | maximum decimal fractional digits in an explicit rate |

Additional hard parser guards: at most 1,000 model rate entries; at most 100,000 raw members/tasks; at most 256 dependencies per task, 1,000 findings/changed paths per task, 10,000 artifacts and 10,000 commits; rate values ≤ 1,000,000 USD per million tokens. Larger valid raw inputs fail with `TeamReportError` rather than being silently dropped. Long parent arrays over 100,000 elements reject as invalid/too many entries (`invalid_input`); configured output bounds truncate with explicit flags and totals.

## 7. Integration boundary, evidence and residual limits

- Owned files: `src/team-reports.ts`, its generated `lib/team-reports.js` and `lib/types/team-reports.d.ts`, `scripts/team-reports.test.mjs`, this contract. Runtime/tools/routes/CLI/UI (t9 or other owners) are not edited by this task. Until wired, users cannot reach reports through tools or the web UI, and no report file is persisted or exported by the engine itself.
- A runtime adapter must supply recorded state, artifacts/commits and ledger usage deliberately. This task has no live integration test against a running team, real host timestamps, real provider usage, real Git history or billed invoices. Unit/regression evidence uses synthetic fixtures in the test file (including secret-like markers and adversarial Markdown). The t4 usage adapters were tested separately with synthetic host/provider payloads; no real provider bill was read.
- Actual usage is only as trustworthy as its accounting provenance. `host`/`provider` authority fields are normalized by this module but not cryptographically attested by it. Manual actuals stay labeled unverified. USD is an explicit-rate estimate and may be a lower bound or absent. Tokens remain recorded/estimated counts and are not independently metered here.
- Comparison is observational, not causal attribution or A/B statistical inference. Scorecards are descriptive with small-sample gating, no confidence intervals/significance tests, no automatic optimization. Template scorecards key on the report-provided template name/version label; role/model attribution depends on the assignee label matching a retained member item in the same report. Provider is not a scorecard dimension; model labels are not normalized across providers by this engine.
- Redaction is best-effort pattern defense; callers should avoid passing secrets in labels at all. Bounds can hide items while totals remain; scorecard truncation caveats apply when reports were bounded.

## 8. Verification evidence

From repository `E:\Projeccctt\dsh-agent-teams` on branch `fix/dsh-0.4.1-support` (no commit/push by this task):

- `node --test scripts/team-reports.test.mjs` → exit 0, 15 tests passed, 0 failed (~0.39 s). Covers lifecycle facts/status/timeline/risks, validation of malformed/unbounded inputs, redaction/bounds/ordering, usage provenance/rate-card arithmetic/partial pricing, comparison outcome and incomparability, scorecard sample gating and advisory-only recommendations, view model and Markdown/JSON deterministic rendering, escaping and PDF descriptor.
- `npx tsc -p tsconfig.reports-build.json` → exit 0 while building this module and dependencies, emitting the lib report artifacts above. The temporary targeted tsconfig is removed after handoff; the normal repository build is owned by the platform/integration pass.
- Test log: `C:\Users\Trung\AppData\Local\Temp\agentteams-reports-test.txt`; TypeScript log: `C:\Users\Trung\AppData\Local\Temp\agentteams-reports-tsc.txt`. Both are local verification logs, not repository artifacts.
