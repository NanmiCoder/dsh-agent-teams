# Reusable team templates v2 — engine contract (v0.5.0)

This document is the contract for `src/team-templates.ts` and its generated `lib/team-templates.js` / `lib/types/team-templates.d.ts`. It extends the v1 backend contract in [template-library-contract.md](template-library-contract.md): existing CRUD, built-in templates, snapshot redaction, store locking and the public `TeamTemplateView` shape remain in force. Everything below is implemented and exercised by [templates-v2.test.mjs](../scripts/templates-v2.test.mjs) and the unchanged [template-library.test.mjs](../scripts/template-library.test.mjs).

HTTP routes, model-facing tools, CLI commands and GUI screens are thin callers owned by their integration tasks; this module makes no network calls, stages no team, and performs no billing.

## 1. Schema version and variables

`TEMPLATE_SCHEMA_VERSION` is `2`. A template definition is still `goal`, optional `description` / `protocol` / `executionPrompt` / `fallback` / `reviewPolicy`, `taskPlanning` (`captain` or `seed`), `members`, `tasks`, plus optional `variables`. A bare definition never contains the template `name`; create/update/clone inputs carry `name` beside definition fields.

### 1.1 Declaration

`variables` is an array of at most `MAX_TEMPLATE_VARIABLES = 32` declarations. Unknown declaration keys are rejected. A declaration has:

| Field | Rule |
| --- | --- |
| `name` | Required, matches `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, unique, and not `__proto__`, `prototype` or `constructor`. |
| `type` | `string` (default), `number`, `integer`, `boolean` or `enum`. |
| `description` | Optional text, at most 300 characters. |
| `required` | Boolean. Defaults to `true` when no `default` is declared, otherwise `false`. A required variable must not declare a default. |
| `default` | Validated and canonicalized by the same rules as a supplied value; stored as its canonical text form. |
| `options` | Required for `enum` and forbidden for other types: a non-empty list of unique strings (at most 128). |
| `pattern` | Optional JavaScript regular expression (unanchored, no flags) for `string` / `enum`; compilation is checked at declaration time. |
| `minLength`, `maxLength` | Optional integer bounds `0..4000` for `string` / `enum`, with `minLength <= maxLength`. |
| `min`, `max` | Optional finite bounds for `number` / `integer` (safe integers for `integer`), with `min <= max`. |

An empty `variables` array is normalized away. With no declared variables the definition is a v1-compatible literal template: `{{anything}}` stays untouched, including in goals and prompts.

### 1.2 Where placeholders are allowed

When variables are declared, `{{name}}` (optional whitespace inside the braces) is accepted only in free text:

- definition `goal`, `description`, `protocol`, `executionPrompt`;
- member `role` and `executionPrompt`;
- task `subject`, `description`, `objective`, and items of `inScope`, `outOfScope`, `acceptance`, `verify`, `deliverables`, `nonGoals`.

Any placeholder in profile `fallback` or `reviewPolicy`, member `name` / `provider` / `model` / `reasoning_effort` / `tool_policy` / `fallback`, or task `id` / `assignee` / `dependencies` / `kind` / `round` / `reviewedTaskId` / `sourceTaskId` / `sourceFindingIds` / `coverageOf` is rejected. Identifiers, wiring and model selection therefore cannot be changed by a variable value. A placeholder in an allowed field whose name is not declared is also rejected (`template.goal references undeclared template variable "x"`). All of these are `TeamTemplateError('invalid')` (HTTP 400).

### 1.3 Canonical values

Values are carried as canonical strings for rendering:

- `boolean`: a boolean or the trimmed case-insensitive string `true` / `false`; rendered `true` or `false`.
- `number`: a finite number or a decimal/scientific string; rendered with `String(number)` (for example `2.5e1` becomes `25`). `NaN` and infinities are rejected.
- `integer`: a safe integer number or an integer string; rendered in decimal.
- `string` / `enum`: a string only. Control characters are rejected, surrounding whitespace is trimmed, the length limit defaults to 4000 and then `minLength`, enum membership and `pattern` are enforced. `enum` comparison is exact and case-sensitive.
- `undefined`, `null`, or an empty/whitespace-only string mean *absent*, not zero, false or empty. A supplied invalid value is never replaced by the default.

Numeric/boolean coercion from arbitrary objects, arrays or strings such as `yes` is deliberately not performed.

### 1.4 Preview and strict resolution

`previewTemplateDefinition(definition, values = {}, options?) -> TemplatePreview` re-normalizes the definition and never throws for missing or invalid individual values. `values` must be a plain object mapping names to values; anything else is `invalid`.

- Each declared variable has a `TemplateVariableState`: `{name, type, required, description?, provided, resolved, source, value?, error?}`. `source` is `value`, `default`, `empty`, `missing` or `invalid`. `provided` is true only for a supplied non-empty value (valid or invalid). An optional variable with no default that is referenced resolves to the empty string (`source: 'empty'`).
- Rendering is single pass over the definition's allowed text fields. A replacement value is inserted literally and never rescanned, so `deliverable = '{{audience}}'` stays that text. Rendered definitions have no `variables` key.
- Missing required or invalid values leave their declared placeholder visible in the preview definition. `unresolved` lists the affected variable names; `issues` entries are `{code, variable?, path?, message?}` with codes `missing_required`, `invalid_value`, `unknown_variable`, `unresolved_placeholder` and `invalid_definition`. Unknown supplied keys are `unknown_variable`. Declared-but-unused variables produce `warnings`.
- `ready` is true only when nothing is unresolved and there are no issues. Structural errors (bad schema, invalid task graph, quality contracts) still throw; a rendered definition that fails normalization is returned under `invalid_definition` with `ready: false`.

`resolveTemplateDefinition(definition, values = {}) -> TeamTemplateDefinition` is the strict form used before staging. It throws `TeamTemplateError('invalid')` listing unresolved required variables and any other issue; on success it returns the rendered definition without `variables`. `templateToProfileConfig(definition, values?)` calls strict resolution whenever the definition declares variables (omitted `values` means `{}`), then maps to `TeamProfileConfig`; templates without variables pass through as before.

`previewTemplate(id, values = {}, options?)` reads a built-in or custom template and returns the preview plus `{templateId, name, builtin, readOnly, version}`. Missing ids are `not_found`. Callers that create/instantiate templates must pass user values through `variables` to `templateToProfileConfig`; staging an unresolved template is never allowed.

### 1.5 Issues and states at a glance

| Situation | `source` | `resolved` | Issue |
| --- | --- | --- | --- |
| Valid supplied value | `value` | true | none |
| Absent, default exists | `default` | true | none |
| Absent, optional, no default | `empty` (value `""`) | true | none |
| Absent, required | `missing` | false | `missing_required` |
| Supplied but invalid | `invalid` | false | `invalid_value` (+ `unresolved_placeholder` if referenced) |
| Unknown supplied key | n/a | n/a | `unknown_variable` |

## 2. Revision history

### 2.1 Stored shape and migration

A v2 store envelope is `{schemaVersion: 2, templates: [...]}`. Each custom entry is `{schemaVersion: 2, id, name, version, createdAt, updatedAt, source, definition, revisions}`. `revisions` is oldest-first, non-empty, at most `MAX_TEMPLATE_REVISIONS = 100`, with strictly increasing versions ending at the entry's `version`, and the last revision's `name` / `definition` matching the head. Each revision is `{version, createdAt, action, name, definition, digest, rollbackOf?, clonedFrom?, note?}`; `action` is `create`, `update`, `rollback`, `import` or `clone`; `note` is optional text up to 500 characters; `clonedFrom` is `{templateId, version}`.

Reads accept an envelope `schemaVersion: 1` (v1 entries only) and migrate in memory: each entry gets one synthesized revision at its existing version, `createdAt = updatedAt`, action `create` when version is 1 else `update`, and a digest of its current name and definition. A v1 read never rewrites the file. The next successful write persists the envelope and all entries as schema 2 with their synthesized history. Mixed or malformed stores, or v2 revision records that fail validation, are treated as corrupt and quarantined by the existing store mechanism (the next read sees built-ins only).

`templateRevisionDigest(name, definition)` is exported: SHA-256 hex over canonical JSON (object keys sorted recursively) of `{name, definition}`. Stored v2 revisions are checked against a recomputed digest during reads; a mismatch (including tampered head/history content) marks the store corrupt. The digest is an integrity checksum for local history, not a signature and not protection against someone with write access who rewrites both data and digest.

### 2.2 Append-only operations

- `createTemplate(input, options?)`: new custom template at version 1. `options` may include `{source?, revisionAction?: 'create'|'import'|'clone', clonedFrom?, note?}`. Normal user creation records `create`. `duplicateTemplate` and `cloneTemplate` record `clone`; package import records `import`.
- `updateTemplate(id, input, options?)`: full replacement, appends an `update` revision and increments version. At 100 stored revisions it fails `limit` (409) with `revision history limit reached (100) ... clone it into a new template to continue editing`.
- `cloneTemplate(id, input = {}, options?)`: copies any built-in or custom template into a new custom template at version 1 with a fresh one-entry history (`action: 'clone'`, `clonedFrom: {templateId, version}`). `input` accepts `{name?, id?, version?}`. `version` selects an earlier custom revision's name/definition (default: current head); built-ins only have revision 1. Alias `duplicateTemplate` keeps historical validation-message prefixes. Requires a free name/id and respects custom limits.
- `rollbackTemplate(id, {version, note?}, options?)`: restores the name and definition of an earlier revision as a **new** head at `current version + 1`, with `action: 'rollback'`, `rollbackOf: targetVersion`, optional note. It never deletes or edits earlier entries. Built-ins are `immutable` (403); a missing target is `not_found`; rolling back to the current version is `conflict` (409); the 100-entry cap returns `limit`.
- `listTemplateRevisions(id, options?)`: immutable views, oldest first. Built-ins return one synthetic read-only revision `{version: 1, action: 'create', name, definition, digest, builtin: true}` (no `createdAt`).
- `getTemplateRevision(id, version, options?)`: one view by positive integer version, else `undefined` (including built-ins other than 1).
- `templateRevisionDigest`, `diffTemplateRevisions(id, fromVersion, toVersion, options?)` and all previous CRUD functions remain available. Versions are integers that only increase; history is bounded by design.

### 2.3 Structural diff

`diffTemplateDefinitions(before, after) -> TemplateDiffChange[]` normalizes both definitions. Each change is `{path, kind: 'added'|'removed'|'changed', before?, after?}`. Top-level fields use `/goal`, `/description`, `/protocol`, `/executionPrompt`, `/taskPlanning`, `/fallback`, `/reviewPolicy`. Members are keyed by member name (`/members/<name>` for a whole added/removed member, `/members/<name>/<field>` for a changed field); tasks by task id (`/tasks/<id>` or `/tasks/<id>/<field>`); variables by variable name (`/variables/<name>` whole declaration). Output order is deterministic: top-level keys, members, tasks, variables. `diffTemplateRevisions` returns `{templateId, fromVersion, toVersion, identical, changes, summary: {total, added, removed, changed}, from, to}`, checks versions/revisions with typed errors, and prefixes `/name` when names differ. `identical` is true exactly when `changes` is empty.

## 3. Portable export and import

`exportTemplatePackage(id, options?)` produces one JSON-serializable package with only the current head (no history, no other templates):

```json
{
  "kind": "agent-teams-template",
  "packageVersion": 1,
  "exportedAt": "ISO-8601",
  "template": {"schemaVersion": 2, "id": "...", "name": "...", "version": 3, "definition": {}},
  "redaction": {"applied": false, "fields": [], "warning": null},
  "warnings": []
}
```

Free text in the goal, descriptions, prompts, member roles, task text/list fields and variable descriptions is scrubbed with the template secret redactor before export. `redaction.fields` records JSON-pointer-style locations such as `/goal` or `/members/1/executionPrompt`; when anything changed, `warnings` also contains a `secrets_redacted` entry. A variable default that looks credential-like makes export fail `invalid` rather than silently rewriting a value that may need to satisfy enum/pattern rules. Best-effort pattern redaction is not a substitute for not putting secrets in templates.

`importTemplatePackage(input, options?)` accepts a package object or JSON string and returns `{action, collision, template, renamedFrom?, warnings}`. `kind`, `packageVersion` (must be 1), template keys, ids and names are validated strictly. A legacy package `template.schemaVersion: 1` is accepted and normalized into v2; any other schema version is `invalid`. Incoming free text and variable descriptions are redacted again before validation/storage, with warnings; exported packages therefore remain safe even if edited by hand. Unknown reserved template ids (for example an unbacked `builtin-...`) are rejected.

`options.onCollision` is `error` (default), `rename`, `overwrite` or `skip`; any other value is `invalid`. Without `options.name`/`options.id`, the package keeps its own `template.id` and `template.name`. `options.name` renames and, unless `options.id` is also given, derives a fresh id from the new name; `options.id` cannot use a reserved prefix.

| Collision | `error` | `rename` | `overwrite` | `skip` |
| --- | --- | --- | --- | --- |
| none | create at version 1, history action `import` | same | same | same |
| custom id exists | `conflict` (409) | create a new copy with a free name (`Name (imported)`, then `Name (imported 2)`, ...) and free id, history action `import`, `renamedFrom: {name, id}` | append a new revision (`action: 'import'`) with the incoming name/definition, increment version | return existing untouched, warning that import was skipped |
| built-in id exists | `conflict` (409) | create a custom copy under a free name/id; built-in untouched | `immutable` (403); built-in untouched | return the built-in view, warning, `collision: true` |

`action` is `created`, `updated`, `renamed` or `skipped`; `collision` is true whenever the chosen target id already existed (including built-in skip). Overwrite respects the 100-revision cap and never creates a `create` entry for an imported template. Rename respects the custom-template limit. Imported history starts fresh; no remote history, signatures or trust are implied.

## 4. Snapshots from teams

`snapshotTeamDefinition(team, options?)` still projects only reusable definition fields (never runtime ids, statuses, attempts, messages, artifacts, outputs or live switches) and redacts secrets. Relative to v1:

- Tasks with `status === 'cancelled'` are removed entirely, regardless of assignee or whether their assignee was later removed from the roster. Surviving tasks are reindexed to local ids `t1..tN` in their original order; only kept tasks are checked against the active roster.
- A kept task dependency on a cancelled task is dropped; dependencies on kept tasks are remapped to their new local ids. A dependency on an id that is neither kept nor cancelled remains an error (`depends on a task that is not in the team`).
- `reviewedTaskId` / `sourceTaskId` are remapped only when the target is kept; references to cancelled targets disappear. `coverageOf` drops cancelled task ids and keeps other labels; `sourceFindingIds` on kept quality tasks are preserved.
- A kept `review` whose reviewed task was cancelled can no longer be a valid review gate. It remains in the snapshot as ordinary work: `kind` is omitted (runtime default `work`) while its subject, objective, acceptance criteria, dependencies and non-reference fields are preserved. A kept `repair` whose source task was cancelled is likewise demoted and loses its `sourceFindingIds`. Demotion cascades: a review of a repair that was demoted also becomes ordinary work. References that were already invalid for reasons other than cancellation are not silently repaired; they still fail normalization.
- Cancelled material (including task names and removed assignees) must not appear in the serialized snapshot. The result still passes `normalizeTemplateDefinition` and can be stored/exported as a normal template.

## 5. Planning dry-run estimator

`estimateTemplateDryRun(definition, input?)` is pure and synchronous. `input` accepts only `{variables?, modelRates?, assumptions?}`. `dryRunTemplate(id, input?, options?)` loads a stored/built-in template and adds `{templateId, name, version}` to the same result. Nothing is staged, scheduled, invoked or billed.

Every result is marked `{estimate: true, label: 'estimate', basis: 'Planning estimates only: not a quote, invoice or measured usage.'}` (`TEMPLATE_ESTIMATE_BASIS`). It extends the preview fields (`definition`, `variables`, `unresolved`, `issues`, `ready`, `warnings`) so missing/invalid variables are reported, not thrown. Seeds are still structurally estimated with unresolved placeholders visible; callers must gate staging on strict resolution, not on estimates.

### 5.1 Inputs and defaults

`TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS`:

| Key | Low | High |
| --- | ---: | ---: |
| `inputTokensPerTask` | 20000 | 60000 |
| `outputTokensPerTask` | 4000 | 12000 |
| `minutesPerTask` | 5 | 20 |

`assumptions` may override any subset with positive finite numbers; low must not exceed high for each pair. Unknown keys or non-object values are `invalid`.

`modelRates` is a plain object keyed by model name (trimmed, 1–200 chars, no duplicate after trimming, prototype-blocklisted keys rejected). Each rate requires positive finite `inputUsdPerMillion` and `outputUsdPerMillion`; optional positive `cacheReadUsdPerMillion` / `cacheWriteUsdPerMillion` are accepted for forward compatibility but never used. Other fields are rejected. A group's rate is looked up by exact `model` first, then by `provider/model` when the member declares a provider; exact match wins (this also distinguishes the same model id sold by two providers only if their exact ids are distinct or the composite key is used for a provider that has no exact match). No live price list is fetched.

### 5.2 Agents, tasks, waves and time

- `roles`: one `{name, role, model, provider}` per normalized member (absent values as `null`); `agents: {count, members}` repeats that roster; `models` groups members by `(model, provider)` with `count`.
- `tasks`: `{count, exact, byAssignee, byKind}`. `exact` is true only for `taskPlanning: 'seed'`, whose task list is fixed. Captain-planned templates force zero tasks in normalization; their `exact` is false and a `reason` explains that the captain creates tasks after staging. Counts include every rendered seed task, classifying an omitted `kind` as `work`.
- Waves for a non-empty seed template are computed from dependency levels: wave 1 has no dependencies, wave `N+1` follows its deepest dependency (longest-path level). Tasks keep definition order inside a wave. For each wave and each assignee, queue length = tasks in that wave assigned to them. `lowMinutes = max(queue) * minutesPerTaskLow`, `highMinutes = max(queue) * minutesPerTaskHigh` (three-decimal rounding). This assumes unlimited parallelism across assignees and sequential work per assignee, not measured runtime.
- `time.byWave` lists `{index (1-based), taskIds, assignees, lowMinutes, highMinutes}`. Totals are the sums of wave durations (three-decimal rounding).
- Empty seed templates and all captain-planned templates return `waves: []`, `time: {lowMinutes: null, highMinutes: null, byWave: [], note: 'Duration is not estimated.', reason}` instead of inventing work.

### 5.3 Cost

For each `(model, provider)` group, `byModel` reports `{model, provider, rateKey, tasks, priced, inputUsdPerMillion, outputUsdPerMillion, lowUsd, highUsd}`. `tasks` counts seed tasks assigned to members in the group; `rateKey` is the matched key or `null`. When priced and used:

`lowUsd = tasks * ((inputTokensPerTaskLow / 1e6) * inputRate + (outputTokensPerTaskLow / 1e6) * outputRate)`

`highUsd = tasks * ((inputTokensPerTaskHigh / 1e6) * inputRate + (outputTokensPerTaskHigh / 1e6) * outputRate)`

USD values are rounded to six decimals. `cost.currency` is always `USD`.

- `complete` is true only when every model group with assigned tasks has a configured rate (and the template is estimable). Only then are `cost.lowUsd` / `cost.highUsd` numbers: the sum of all priced lines, rounded six decimals.
- If any used model is unpriced, `complete: false`, both totals are `null`, `unpricedModels` lists the labels (`model` or `(unset model)`), and `pricedSubtotalUsd` is the sum over priced used groups only (or `null` when none is priced). A partial subtotal must never be presented as the template total.
- Captain-planned templates and empty seed templates return `complete: false`, `lowUsd: null`, `highUsd: null`, `pricedSubtotalUsd: null`, `unpricedModels: []`, `note: 'Cost is not estimated.'` and a `reason`; rate lines keep their configured rate metadata but have null USD amounts.
- Estimates exclude cache discounts, retries, tool calls, provider minimums, taxes and actual context size. They are not measured usage; actual usage/cost reporting is a separate telemetry ledger.

## 6. Error model

`TeamTemplateError` keeps stable codes/statuses: `invalid` 400, `not_found` 404, `immutable` 403, `conflict` 409, `limit` 409, `busy` 503, `io` 500. Store reads/writes continue to use the cross-process template lock; async validation errors surface as rejected promises, sync normalizer/estimator errors throw directly. HTTP/tool adapters should preserve the code and status.

## 7. Residual scope limits

- Backend engine only. Web routes, AI tools, CLI/GUI controls and live team staging must pass `variables` and adopt the new return fields separately; check integration tests before claiming UI/CLI availability.
- Variables are scalar text/number/integer/boolean/enum values used only in free text. There are no object/array/file variables, conditional sections, loops or default expressions; `{{...}}` in v1/literal templates is not interpreted.
- Pattern validation uses JavaScript `RegExp` without flags; authors express anchors explicitly. Values are plain text and trimmed; formatting/markdown is not interpreted.
- History is local, append-only and capped at 100 revisions. There is no automatic pruning, branching, merging or cross-machine sync; clone starts fresh history. Digests detect accidental/local tampering of stored history but are not signatures.
- Export carries only the head definition in an unencrypted JSON package. Secret scrubbing is best-effort pattern redaction with a warning; it is not DLP, encryption or access control. Import validates and redacts but cannot prove provenance.
- Snapshot demotion deliberately drops quality-gate semantics that depended on cancelled tasks; it does not invent substitute reviewers/targets or restore cancelled work.
- Estimator is a deterministic planning calculation from caller-supplied rates/assumptions. It has no provider price lookup, currency conversion, cache/tool/retry modeling, per-member duration differences, review-loop feedback, or measured usage/billing claims. Missing rates withhold totals; captain/empty templates withhold time and cost.
- Built-in revisions are synthetic metadata over immutable built-ins; built-ins cannot be updated, rolled back, overwritten by import or deleted, only cloned into custom templates.
