# v0.4 runtime integration routes contract

This document describes the runtime glue for the browser-facing v0.4 surfaces: the hardened security snapshot and its existing enforcement hooks, the Git integration queue, advisory team insights, and read-only verification of the security audit chain. The underlying engines keep their existing contracts; see [integration-workflow-contract.md](integration-workflow-contract.md), [insights-contract.md](insights-contract.md), and [security-contract.md](security-contract.md), whose section 8 is authoritative for hardened enforcement, preview, network, secret-broker and sandbox details.

Authoritative sources: `src/integration-routes.ts`, `src/insights-routes.ts`, `src/audit-verify-routes.ts`, `src/runtime-operations.ts`, `src/runtime-observability.ts`, `src/tools.ts`, and `src/index.ts`.

## 1. Authentication and attribution

All four paths are registered as exact authenticated routes through `authenticatedWebRoutes` in `src/index.ts`:

- `GET /plugins/dsh-agent-teams/security` (established snapshot endpoint with additive v0.4 fields)
- `GET|POST /plugins/dsh-agent-teams/integration-queue`
- `GET|POST /plugins/dsh-agent-teams/insights`
- `GET /plugins/dsh-agent-teams/security/audit/verify`

The shared owner gate rejects an unavailable authenticator, an unauthorized caller, or a forbidden (non-owner) principal before a handler runs. The three new route modules (`integration-routes`, `insights-routes`, `audit-verify-routes`) repeat the essential peer check so a direct invocation cannot be an authorization bypass: an aborted signal is `401 unauthorized`, and a known non-owner principal is `403 forbidden`. A legacy invocation with no `peer` keeps the existing gate-only behavior. Responses use JSON and `cache-control: no-store`.

Approvals created through the integration route always carry `approver: "owner"`. The body cannot set `approver`: `approve` rejects it as an unexpected field. This attribution is the admitted browser owner, not cryptographic proof of a person's identity and not an auto-approval policy. `sessionId` and `teamId` are required bounded identifiers (non-empty, at most 256 characters, trimmed for POST). The resolver must return a target for that captain/team pair; an unresolved target is `404 team_not_found`.

## 2. Hardened security snapshot and enforcement hooks

`GET /plugins/dsh-agent-teams/security?sessionId=...&teamId=...&limit=...` is the existing read-only owner snapshot. `limit` is optional and must be a canonical decimal integer from 1 to 500 (default 100); blank scope, a malformed/extra query value, or an invalid limit is `400 invalid_request`/`invalid_limit`, an unresolved target is `404 team_not_found`, and non-GET is `405` with `Allow: GET`. It returns the v0.3 `ok`, `mode`, `sandbox`, `audit` fields plus additive v0.4 `hardened`, `hardening`, `network`, `secrets` and `limitations`. The audit list is bounded/redacted, secret output is limited to references and public lease metadata (never plaintext values or locators), and the snapshot reports capability gaps rather than synthesizing a healthy sandbox. Handler failures return a generic `500 {error:"security snapshot is unavailable",code:"internal_error"}`. The v0.3 shape is preserved; the frontend contract remains section 6 of [security-contract.md](security-contract.md).

Runtime enforcement is shared with the host tool hooks installed in `src/team-security.ts` and exposed through the existing runtime functions in `src/tools.ts`:

- In `hardened` mode, absence of the host pre/post-execute waterfalls refuses plugin startup; absence of durable audit, host approval, or an opted-in sandbox requirement denies the mediated call fail-closed. AgentTeams returns the host's `ask` decision, never fabricates `allowed-once`, and never calls the host approval service behind the host pipeline's back. The host owns the actual approval prompt and identity binding. Risk calls receive a bounded, redacted diff/command preview appended to the first-sentence reason; previews are advisory presentation and never approval decisions.
- `hardening.requireHostSandbox` is opt-in and applies only in hardened mode. Without it hardened mode retains approval-only semantics and accurately reports capabilities. A configured network policy is evaluated for AgentTeams-mediated network-classified calls; denial happens before approval/execution and is audited. This is not a firewall inside shells or child processes.
- Per-team secret references and leases are a control plane only. The broker binds agent/task, expiry and use count and returns a locator reference; it does not read or inject a secret value. Issue/use failures under hardened audit requirements revoke the lease. No new HTTP endpoint exposes these broker operations.
- `standard` remains the default and preserves v0.3 calls. These controls cover calls that reach the hooks; a post-outcome audit failure cannot undo an already-executed action. Audit is tamper-evident, not tamper-proof against an actor controlling the whole state directory.

**Windows/host limits:** [security-contract.md](security-contract.md) section 8.5-8.6 records the extracted host probe. The real Windows provider reports `windows-acl`/`partial` (filesystem write/delete confinement, not network/process/credential isolation; no read confinement). The probe's hardened `requireHostSandbox` denied when services were absent; actual confined child execution could not be verified because the extracted runner exited 127 missing `koffi`. Do not read the snapshot or the stubbed approval/sandbox route tests as proof of a working OS sandbox. Final Desktop/profile dogfood remains a separate gate.

## 3. Integration queue

### Enabling and scope

The queue is available only when `worktrees.enabled === true` and `worktrees.integration` is a valid `IntegrationQueue` option set. `RuntimeOperations` constructs and initializes the queue with the engine options, exposes `engine`, and rejects invalid integration options up front. With worktrees disabled, enqueue and item actions return `409 worktrees_disabled` (snapshot reports `{enabled:false,generatedAtMs,items:[]}`).

`RuntimeOperations.integration*` methods first read the caller's team and scope every operation to worktrees or queue items owned by that team. An item is an `IntegrationQueueItem` whose `agentId` is the engine's logical owner key; for runtime-provisioned member worktrees this is the encoded team/member key (observed: `["alpha","alice"]`). A worktree belonging to another team is `worktree_not_found`; an unknown or other-team item is `integration_not_found`; an optional `taskId` must exist in that team.

### HTTP fields

`GET` accepts only `sessionId` and `teamId` and returns `{enabled,generatedAtMs,items}`. `POST` takes `{sessionId,teamId,action,...}`; unknown fields are rejected before the runtime is called.

| action | additional fields | runtime method |
| --- | --- | --- |
| `enqueue` | `worktreeId`, `title` (non-empty, at most 160), optional `taskId` | `integrationEnqueue` |
| `get` | `itemId` | `integrationGet` |
| `diff` | `itemId` | `integrationDiff` |
| `draft` | `itemId` | `integrationDraft` |
| `refresh` | `itemId` | `integrationRefresh` |
| `withdraw` | `itemId` | `integrationWithdraw` |
| `prepare_proof` | `itemId` | `integrationPrepareProof` |
| `approve` | `itemId`, optional `expectedRevision` (positive safe integer), `expectedHead`, `expectedBase`, `expectedTargetCommit` (full hexadecimal commit ids), `ttlMs` (integer 1000..86400000), `note` (at most 1000) | `integrationApprove` |
| `integrate` | `itemId`, `approvalId` | `integrationIntegrate` |

Each action returns the corresponding engine result directly; the route does not wrap or reshape queue items, approvals, diffs, drafts, or integration records. `approve` passes attribution `owner` plus only the caller's supplied binding fields to `queue.approve`. It never infers a missing approval and never invokes `processQueue`. `draft` is the local immutable pull-request template (`networkCreated:false`); no action opens a PR or pushes. `integrate` requires the exact current `approvalId` and consumes it once.

The proof remains the safety gate. In the verified flow, `enqueue` left primary untouched, `prepare_proof` ran a configured check on a throwaway candidate and returned `proof_ready` with `approval` absent and primary still at the old commit, a mismatched `expectedHead` failed with `STALE_REVIEW_BINDING`, an invented approval failed `NOT_APPROVED`, explicit `approve` still did not move primary, and only `integrate` fast-forwarded primary. Integration is local repository state, not deployment or publication.

### Errors

- `RuntimeOperationsError` keeps its status, safe message and code (`worktrees_disabled`, `worktree_not_found`, `task_not_found`, `integration_not_found`, `team_not_found`, ...).
- `IntegrationQueueError` becomes `integration_<lowercase code>`: `INVALID_REQUEST`, `INVALID_CONFIG`, `INVALID_CLOCK` map to 400; `ITEM_NOT_FOUND` maps to 404; other queue conflicts (stale binding/source/target/proof, expired or mismatched approval, dirty primary/worktree, checks, proof not ready, corruption, ...) map to 409. `itemId` is included only when the engine error carries it. Error bodies never attach raw exception text, engine error details, check output, or paths. Successful owner-only item/proof results are unmodified engine shapes: item/proof checks include their bounded output (`maxCheckOutputChars`), `diff` returns the patch, and a PR draft includes only the check summary, not raw output. Those successful results are therefore within the same trusted-owner boundary as the authenticated queue and should not contain provider credentials.
- Unexpected failures return `500 {error:"integration request failed",code:"internal_error"}`. The server warning names only the mapped code, never raw error text.
- Non-GET/POST is `405 method_not_allowed` with `Allow: GET, POST`.

## 4. Advisory insights

### Reading and archiving

`GET /plugins/dsh-agent-teams/insights` accepts only `sessionId`, `teamId`, optional `view` (`current` by default, or `stored`), and optional `minSamples` (positive integer up to 1,000,000). Query values are strings, so the route accepts canonical decimal integers only for `minSamples`; `minSamples` is not allowed with `view=stored`.

- `current` reads the live team state (or its archived snapshot when the live team is gone) and calls `RuntimeObservability.buildInsights`. The response is `{schema:"agent-teams-insights-response",version:1,generatedAtMs,teamId,archived,readOnly:true,advisoryOnly:true,report,evidence}`. Reading never creates an archive directory, ledger, trace, or team mutation.
- `stored` reads only that team's checksummed archive and returns `{schema:"agent-teams-insights-stored",version:1,teamId,readOnly:true,advisoryOnly:true,record}` where `record` has `{schema,version,revision,savedAtMs,digest:{algorithm:"sha256",value},report}`. A missing archive is `404 insights_not_saved`.

`POST` accepts only `{sessionId,teamId,action:"snapshot",minSamples?}`. `snapshot` is the only write action. It builds the same report and writes it through `InsightsStore.save`, returning `{ok:true,schema:"agent-teams-insights-snapshot",version:1,teamId,archived,readOnlySource:true,advisoryOnly:true,revision,savedAtMs,digest,bytes,evidence}` without exposing a filesystem path. The input state is read-only; the archive is an explicit, checksummed derived copy. A second snapshot increments the revision. The archive directory is scoped per team: `stateRoot/insights/team-<first 32 hex of sha256("agent-teams-insights-team-v1\0" + teamId)>/insights.json`.

### What the runtime supplies to the pure builder

`RuntimeObservability.buildInsights(stateRoot,{snapshots,teamIds,minSamples?})` performs no writes. It deduplicates and sorts the requested team ids, then for each id pages through `queryTraces` for that team only, with a hard budget of 10,000 trace records. Only an allowlisted projection reaches the builder: `seq`, `kind`, `status`, `at`, `teamId`, optional `memberId`, and kind-specific `model` (model records only), `errorCode` (retry records only), or `decision` (approval records only). It does not pass raw arguments, outputs, prompts, or arbitrary metadata.

Usage comes from the same workspace's persisted usage budget ledger when configured, filtered to the requested team ids and shaped as `{schema:"agent-teams-usage-budget-report",version:1,requests}`. Costs are produced only from explicit `modelRates` in the observability configuration; they are rate-card estimates, not provider invoices. Without usage budgets or rates the report says so through evidence and caveats. Recommendations are observational advisory heuristics and are never applied to routing or budget policy by this surface.

The `evidence` object is `{tracing:{enabled,recordsScanned,recordsUsed,truncated},usage:{enabled,requestsUsed,costNotice},ratesConfigured}`. A team with no configuration still produces an advisory report with zero observations; this is not evidence of healthy performance.

### Errors

Route validation is `400 invalid_request`. `InsightsError` maps to `insights_invalid_input`/`insights_invalid_config` (400, fixed generic message), `insights_lock_timeout` (503), or `insights_corrupt_store` (409, fixed integrity message). A checksum mismatch is refused: stored reads return the integrity error and an explicit snapshot does not silently overwrite the corrupt archive. Unexpected failures are `500 {error:"insights request failed",code:"internal_error"}` with only a code-bearing server warning. Other methods are `405` with `Allow: GET, POST`.

## 5. Audit verification

`GET /plugins/dsh-agent-teams/security/audit/verify?sessionId=...&teamId=...` accepts no other query fields. It resolves the team then calls `verifySecurityAudit(target.stateRoot)` and returns `{schema:"agent-teams-security-audit-verification",version:1,generatedAtMs,ok,status,algorithm,verification}`. `ok` is true only for an acceptable trail (`empty`, `legacy` or `intact` as defined by the security contract); a modified record yields HTTP 200 with `ok:false,status:"tampered"` and findings in `verification.issues`. Verification is read-only: an absent audit file stays absent. The response carries integrity metadata (record/segment counts, head sequence/hash, issues), not audit record bodies or reasons; this was asserted against deliberately secret-bearing fixture reasons.

Invalid/missing/extra query parameters are `400 invalid_request`; an unknown captain/team is `404 team_not_found`; non-GET is `405 method_not_allowed` with `Allow: GET`; unexpected verifier failures are `500 {error:"audit verification failed",code:"internal_error"}` and only the error class name is logged. Tamper evidence is not treated as an HTTP server failure.

## 6. Compatibility and boundaries

The additions are additive exported runtime methods, route factories, three exact route registrations, and the observability insights builder. Existing queue, insights builder/store, security verifier, worktree, runtime operations and authentication implementations keep their APIs. The queue remains a local cooperating-process FIFO with durable files and repository locks; it is not a distributed lock, sandbox boundary, remote code host, or deployment system. Insights are derived observations, not causal guarantees or billing records. Audit verification reports consistency of the local chain and anchor, not external attestation.

No claims here are based on a real Desktop UI session, browser rendering, a real model provider, or a remote Git host. Tests run the real route handlers in-process with synthetic HTTP request/response objects and the real engines against throwaway local state and Git repositories on this Windows host.

## 7. Verification evidence

`scripts/integration-insights-routes.test.mjs` covers: shared owner gate and direct handler defenses; integration field allowlisting and error mapping without internal leaks; a real local Git enqueue -> diff -> proof check -> draft -> stale binding -> explicit owner approval -> single integrate flow across a fresh runtime instance and another team; insights validation, current read-only, explicit checksummed snapshot/revision, tampered archive refusal; audit empty/intact/tampered verification and non-disclosure.

Targeted evidence is recorded in the task report: the new suite passes 5/5. While writing the insights test, the GET `minSamples` path was found to hand a URL string to a number validator and reject every value; `src/insights-routes.ts` now parses canonical positive decimal integers from the query, and the test passes `minSamples=2` on GET and on snapshot POST. The emitted `lib/insights-routes.js` was regenerated. The exercised integration path was fast-forward-from-unchanged-target (`fast_forward_up_to_date`); rebase/conflict/check-failure recovery remains covered by the queue's own engine tests rather than re-proven here.

For the shared hardened-security integration described in section 2, a separate final rerun of `node --test scripts/team-security.test.mjs` passed 10/10, including fail-closed behavior without host hooks/approval/durable audit, per-call host approval mediation, inherited helper-agent mediation, metadata-only redacted audit, honest sandbox reporting, and owner-scoped security snapshot validation. `scripts/security-hardening.test.mjs` passed in the larger 75-test run above. Those are in-process host-seam and capability tests; the extracted real-provider limits are recorded in `docs/security-contract.md` section 8.6, and no real Desktop session is claimed.
