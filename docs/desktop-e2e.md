# Real DSH Desktop AgentTeams E2E harness

Status: **team scenario with authenticated v0.4 route reads and primary-scope rollback verified on the installed packaged Desktop on 2026-12-31 (local 2027-01-01)**. Live-provider billing remains unexecuted.  
Final evidence: [evidence.json](desktop-e2e-verification/20261231T174127Z-team-rollback-v04/evidence.json) — **43/43 assertions passed**, exit code 0.  
Earlier lifecycle baseline (before t25): [2026-12-31T1711Z-team](desktop-e2e-verification/2026-12-31T1711Z-team/evidence.json). The t25 run is a fresh disposable profile, not a replay of that data.

## What is real and what is substituted

| Component | Final t25 evidence run |
| --- | --- |
| Packaged Electron Desktop executable | Real installed `DeepSeek Harness.exe` |
| Renderer, composer, Team workspace and **Approve & Run** button | Real renderer pixels and input over its CDP endpoint |
| DSH host, PTC runtime, filesystem tools, Git, recovery journal and HTTP routes | Real host process; no host code is mocked |
| AgentTeams plugin | Local compiled package copied into the disposable profile; installed and repo `lib/index.js` SHA-256 match |
| Model endpoint | Deterministic loopback Anthropic Messages test double; only substituted component in the `team` scenario |
| Authenticated v0.4 reads and rollback | Same-origin `fetch` inside the real owner renderer, using the host's own session; not copied or forged credentials |
| Provider billing / hosted-model quality | **Not tested**; `realProviderUsed: false` |
| Screenshot coverage of v0.4 feature panels | **Not claimed**; screenshots show the Team workspace, while the six route responses are read via the authenticated renderer and recorded in evidence |

The model fixture receives real host-authored prompts and tool results. It is deterministic, not an LLM or a provider substitute. Routes are exercised directly through the renderer; authenticated JSON reads are not presented as GUI clicks.

## Running it

Prerequisites: Windows, installed DSH Desktop (or `--app <exe>`), Node 24 (the Desktop-bundled Node also works), bundled pnpm at the installed app's runtime path, and cached `playwright-core` (or `PLAYWRIGHT_CORE_PATH` pointing to it).

```powershell
# Deterministic real-Desktop team + journal + authenticated reads + rollback evidence
node scripts/desktop-e2e.mjs --out docs/desktop-e2e-verification/<run-name>

# Deterministic fixture/guard regressions; never launches Desktop or bills
node --test scripts/desktop-e2e-harness.test.mjs scripts/desktop-e2e-live-guard.test.mjs
```

Team options: `--out <dir>` writes sanitized evidence and screenshots; `--keep` retains a disposable root for inspection; `--app <exe>` and `--pnpm <pnpm.cjs>` override discovery. The default app path is under the current user's installed applications.

Each run creates a fresh `%TEMP%\agentteams-desktop-e2e-*` root holding its own `DSH_HOME`, Desktop user-data, private workspace registry, git-initialized workspace and injected local package. It never opens the user's real DSH home, registry, sessions or repository. Inherited `DSH_*`, `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE` and credential-like variables are removed before launching children. The fixture/team launch passes only a fake placeholder key and loopback base URL. The harness terminates only its owned Desktop pid tree and fixture child, then removes its root unless `--keep` is set.

## Team scenario sequence

1. Provision the disposable profile with bundled pnpm `--offline --ignore-scripts` from this local package. Assert the installed compiled entry hash equals repo `lib/index.js`; if they differ, rerun after the intended build finishes.
2. Launch packaged Desktop on random loopback fixture and CDP ports. Wait for the real `dsh-app://` renderer, visible composer and disposable workspace `t14-fixture-workspace`.
3. Type `AGENTTEAMS_REAL_E2E_TEAM stage a disposable team for explicit approval.` in the composer. The fixture's captain branch emits real PTC `tools.agent_teams_create({ approval: 'required', ... })`.
4. Wait for Team workspace Staged plan and enabled **Approve & Run**. Assert persisted state is staged/planning, task `t1` pending, no approval timestamp. Screenshot `01-staged-plan.png`.
5. Click real **Approve & Run**. Assert host advances to `running`, member `coder` working and task claimed while its first response is deliberately delayed. Screenshot `02-approved-running.png`.
6. The host-spawned coder uses real PTC calls: `tools.write` creates `desktop-e2e-output.txt`; `tools.edit` replaces `worker` with `verified`; `tools.read` must return exact `desktop-e2e-created-by-verified`. It claims `t1`, transitions `in_progress`, then `completed` with output, changed paths, commands and acceptance evidence. Any host tool error stops the fixture immediately; it never retries a denied mutation.
7. Assert workspace bytes, attributed receipts, persisted task/member states, Git status and primary journal. Screenshot `03-team-completed.png`.
8. `proveAuthenticatedV04AndRollback` reads the six owner routes from the real renderer, checks their observed schemas/scope and scans response bodies for credential material. It then performs fail-closed rollback guards and a confirmed primary rollback, with fresh authenticated snapshots and file/Git/task checks.

Fixture routing is content-based: `tools=[]` title calls are ignored; a user prompt with the captain trigger is captain; a fresh delegated assignment transcript is `worker:coder`. Worker step count is the number of assistant `run_code` tool calls in its messages. Tests cover this protocol, error stop, routing and live guards.

## Final observed result

- Command: `node scripts/desktop-e2e.mjs --out docs/desktop-e2e-verification/20261231T174127Z-team-rollback-v04`; started `2026-12-31T17:41:28.559Z`, finished `17:41:56.866Z`; job exit code **0**, `result: passed`, 43/43 assertions; owned disposable root removed.
- Host: Windows `win32` release `10.0.26300`, Node `v24.24.0`, packaged Desktop pid `29788` owned and terminated by harness.
- Plugin evidence: manifest version `0.3.2` at this run; injection `pnpm-offline-copy`; repo and disposable installed `lib/index.js` SHA-256 both `3bdfb9068b3be810e26157623648bef241afcfdea82b428ce1e52035eacc05b0`. Evidence names the package version actually installed; it does not relabel it as a later version.
- Workspace: disposable git baseline `b8245143ffaa1f46a5bc460a2b12c24619597a98`, branch `main`. Model exchanges: 15 POSTs — 2 title, 6 captain, 7 worker. Six error-free worker tool receipts: write, edit, read, claim, in_progress, completed.
- Final file before rollback: 31 bytes, SHA-256 `8bac77e0b3659609b172833d2db2866ef3839cfa1d80f74e1f40fd97f675a723`, exact `desktop-e2e-created-by-verified`; Git showed it as untracked. Harness never commits.
- Task `t1`: completed, attempt 1, assignee `coder`; member `coder` idle. Rollback did not reopen or mutate this persisted task projection.

### Screenshots (real renderer pixels)

| Artifact | What it shows |
| --- | --- |
| [01-staged-plan.png](desktop-e2e-verification/20261231T174127Z-team-rollback-v04/01-staged-plan.png) | Real Team workspace before approval: staged plan, pending task, enabled **Approve & Run**. |
| [02-approved-running.png](desktop-e2e-verification/20261231T174127Z-team-rollback-v04/02-approved-running.png) | After real click and dispatch: real `coder` claimed `t1`; host state independently says running/working. Historical notification chrome can still show unread. |
| [03-team-completed.png](desktop-e2e-verification/20261231T174127Z-team-rollback-v04/03-team-completed.png) | Real completion notification and task tile **Completed**, `coder`. Chat text is the deterministic fixture's output. |

## Authenticated v0.4 route reads

The harness reads `state.captainSessionId` and team id from the disposable persisted team. From the packaged `dsh-app://` page it calls the real renderer's relative global `fetch`; the host authorizes its own owner session. No browser cookie, bearer value or session token is copied into harness code, logs or evidence. Evidence paths replace the actual disposable session id with `<disposable-captain-session>`.

All six GETs used `/plugins/dsh-agent-teams/...` with `sessionId` (the disposable captain) and `teamId=desktop-e2e-team`: status **200**, `content-type: application/json; charset=utf-8`, `cache-control: no-store`. Raw JSON bodies are captured in `authenticatedReads`; the combined raw response text contained no fixture placeholder key, `Bearer` value, `sk-` token or harness provider key.

| Surface | Observed real response in final evidence |
| --- | --- |
| `/recovery` snapshot | `schema: agent-teams-recovery-snapshot`, `version: 1`; primary scope, `worktreeId: null`, canonical root is the disposable workspace. Journal `valid`, generation 4, revision digest `77157c9b9f336871a9f71d56ac265d274663da6e5558e505749ca846b1b734e3`, `receiptCount: 2`, `pendingReceiptIds: []`; two committed receipts. `managedTools` lists `write`, `edit`, `apply_patch`; `hooksInstalled: true`. |
| `/control-center` | No schema field; `ok: true`, revision 2, empty threads/instructions, unread count 2. Notifications include `task_completed` for `t1` and `approval_required` for the real staged `desktop-e2e-team`. The unread approval notification can persist in this aggregate after approval; it is not evidence of current staging. |
| `/integration-queue` | `enabled: false`, finite `generatedAtMs`, `items: []`. Recorded as inert/disabled, **not** an enabled-queue exercise. |
| `/insights` | `schema: agent-teams-insights-response`, version 1; scoped to the real team; `archived: false`, `readOnly: true`, `advisoryOnly: true`. Summary: snapshots seen/included 1, runs 1, outcome completed 1, tasks total/completed/open 1/1/0, wall time total 11761 ms. Token requests 0, rates not configured (`no_explicit_rates`), cost not billed/complete. Evidence describes absent traces/usage honestly; it is not hosted-model usage data. |
| `/observability` | `schema: agent-teams-runtime-observability`, version 1; scoped to team. `status.tracing.enabled: false`, `status.budgets.enabled: false`, diagnostics/notices empty, trace records empty and budget disabled. Optional features were not enabled or exercised; disabled state is the observed truth. |
| `/security/audit/verify` | `schema: agent-teams-security-audit-verification`, version 1; `ok: true`, `status: intact`, algorithm SHA-256. Verification: one segment, 24 records, 24 chained, 0 unchained, no issues, seq 24 head equals anchor head `d772024345de0b6541115d1ca316b7da175c707c7b09a0633d30128598bcdf00`. This is the workspace-wide chain, not team-isolated evidence. Its note limits assurance: local anchor detects edits/reordering/forged records/retained truncation but is not WORM or remote-attested against an attacker rewriting segments and anchor consistently. |

## Recovery journal and actual primary rollback

Real host materialized the primary journal during the coder's tools: four generations, one blob, head and recovery checkpoint present. Before rollback `recoveryJournal.primary.finalReceipts` records:

| Receipt | Tool / operation | Pre-image | Post-image |
| --- | --- | --- | --- |
| `811ff42b-099d-4aa8-98a5-48b459edf348` | `tool:write`, `create` | absent | 29 bytes, SHA-256 `78877ea72e97da50ac8428a17064583ca39d730e156c15ead8e2c69d5884014e` (worker content) |
| `ab733e40-1c1c-49c0-8760-4a4e4577a646` | `tool:edit`, `modify` | same 29-byte pre-image | 31 bytes, SHA-256 `8bac77e0b3659609b172833d2db2866ef3839cfa1d80f74e1f40fd97f675a723` (verified content) |

The rollback was **actually executed against this real Desktop worker journal**, not inferred from unit tests:

1. Owner-authenticated POST to `/recovery` with `action: rollback`, explicit confirmation `ROLLBACK_FILE_EFFECTS`, real receipt ids sorted newest-first, captain session and team. No force. Response 200 JSON/no-store, `schema: agent-teams-recovery-rollback-result`, version 1, `ok: true`, `status: completed`, primary scope. Results restored edit then write, each `status: restored`, `changed: true`, returned receipt `rolled_back`, `restoreCount: 1`.
2. Target `desktop-e2e-output.txt` became **absent**, restoring its exact pre-write state. Git status after rollback was empty; persisted task completion, attempt id and assignee were unchanged.
3. Fresh authenticated snapshot: journal `valid`, generation 6, revision digest `618e1e9f902a857ed174434463cfb7cdd7938525c110f4b4307ef4ef7e152258`, receipt count 2, pending empty; both receipts `rolled_back` with `restoreCount: 1`. Evidence stores this under `recovery.after` and `recoveryJournal` metadata separately from the rollback response.
4. The real response carries its boundary: tracked surface is regular-file bytes only; shell, network and MCP effects are untracked and not reversible. Logs, task state or external side effects are not claimed to be rolled back.

Fail-closed guards executed against the same real host before that mutation:

- Unrecognized confirmation (`ROLLBACK_NOW`) → 400 `confirmation_required`; target still present, both receipts still committed with `restoreCount: 0`. This guard response is an error object, not a rollback result.
- Unknown receipt UUID `00000000-0000-4000-8000-000000000000` with proper confirmation → 404 `agent-teams-recovery-rollback-result`, `ok: false`, `status: not_found`, `code: receipt_not_found`; one result `{ receiptId, status: 'refused', changed: false, code: 'receipt_not_found' }`. Nothing restored; target present; both real receipts still committed, restoreCount 0.

Evidence fields: `authenticatedReads`, `recovery.guards`, `recovery.rollback`, `recovery.after`, `recoveryJournal` and `guiViewsObserved`. Screenshots are Team workspace views only; `authenticatedRouteReadsAreNotGuiViews: true`, `v04FeaturePanelsExercised: false`.

## Historical real-host defect found by this harness

The first approved worker in t14 was denied real `tools.write` with `File-effect journaling could not record the pre-image: managed tool arguments must be an object`. The recovery pre-execution consumer read `exec.args`; the real host supplies canonical `exec.arguments`. It was reported and fixed in product code by recovery task t23, not masked in the fixture. The refreshed compiled package now yields real write/edit/read receipts and committed receipts; final t25 evidence again demonstrates both operations and their rollback.

## Opt-in live-provider smoke: hard ceilings and one-request guard

The separate `live` scenario is implemented and guarded, but **not executed against a real provider in this verification**. This machine/harness environment had no real provider credential. The deterministic tests use a loopback fake upstream only and are not real-provider evidence.

```powershell
node scripts/desktop-e2e.mjs --scenario live --allow-billed-live-provider `
  --live-model deepseek-chat --live-turns 1 --live-max-output-tokens 128 --live-max-cost-usd 1.00 `
  --out <dir>
```

The backticks above are PowerShell line continuations; in `cmd.exe` use the same command on one line. All four ceilings are mandatory. The details are in [scripts/desktop-e2e-live-guard.mjs](scripts/desktop-e2e-live-guard.mjs):

- **Local table, not a quote.** Only `deepseek-chat` is named. Planning bounds are USD 3.00 per million input tokens and USD 12.00 per million output tokens, deliberately above historical published list prices; max accepted output ceiling is 8192 tokens. The table is not fetched live, may be stale, and is not an invoice or a claim about current provider pricing/model availability. Unknown/aliased model names refuse. `maxTurns` must be exactly 1, output tokens a positive safe base-10 integer within table bound, cost a positive explicit base-10 USD amount (≤ six fractional digits).
- **Pre-launch fail-closed.** Ceilings are validated before the harness reads `process.env.DEEPSEEK_API_KEY`, before redaction is armed with it and before any disposable root/Desktop launch. Invalid or absent ceilings produce `result: refused`, `realProviderUsed: false`, exit 1. An upstream base URL must be explicit HTTPS, or plain HTTP only for a loopback test; embedded credentials/query/fragment refuse. If output-only worst-case cost exceeds the USD ceiling, it refuses at this stage. With valid ceilings but no key, the result is an honest `skipped`, no launch. Only valid ceilings plus key proceed.
- **Key remains in the proxy.** Without opt-in, the harness never reads a provider credential. In live launch, Desktop still gets only a fake placeholder `DEEPSEEK_API_KEY` and `DEEPSEEK_BASE_URL=http://127.0.0.1:<guardPort>/anthropic`. The real key is held only in the loopback guard closure and inserted as `Authorization: Bearer ...` / `x-api-key` for the single validated outbound HTTPS request. It is not put in Desktop/child environments, logs, guard snapshots or evidence.
- **Only one eligible turn.** The loopback guard serves only `POST /anthropic/v1/messages`. Title/background traffic with empty tools or without the exact harmless smoke token is refused locally and does not consume the turn. The first eligible request is permanently the one attempt: a cost refusal or upstream transport failure consumes it too. Any second POST gets 429 `live_turn_ceiling_exhausted`; no proxy retry exists, and the upstream timeout (120 s) only aborts that one request. On actual forward, the harness expects exactly one forwarded event, upstream status 200 and one finished upstream response plus the reply token reaching the real renderer.
- **Request and cost bound.** The guard rebuilds the outbound request with named model and explicit `max_tokens`, requires streaming, strips `thinking`, `output_config` and internal `dsh_plugin_packages`, and refuses unknown provider fields rather than allow unbounded extras. For this text-only smoke it bounds input tokens by outbound UTF-8 JSON bytes (a token cannot contain fewer than one byte) and adds the worst case of all permitted output tokens. Example: at USD 3/M input and USD 12/M output, the bound is `ceil(bytes × 3) + ceil(maxOutputTokens × 12)` micro-USD. The request is refused locally with 402 `live_cost_ceiling_exceeded` if that sum exceeds the explicit cost ceiling. The launch check also rejects a ceiling below output-only worst case.
- **Limits of the guard.** This is an application-level budget bound from a local conservative table, not a provider-enforced account cap. It assumes the provider honors `max_tokens` and bills text tokens at no more than those planning rates. It does not establish actual billed cost, invoices, cache pricing, or that a future/changed provider accepts the rebuilt payload. The live branch has been syntax-checked and its deterministic loopback guard tests pass, but real network success and real renderer behavior remain **unverified**. Do not cite team evidence as live evidence.

## Deterministic verification run for t25

`node --test scripts/desktop-e2e-harness.test.mjs scripts/desktop-e2e-live-guard.test.mjs` → **11 passed, 0 failed**, exit 0. Four existing fixture/harness tests were retained and the live one updated for mandatory ceilings; seven new guard tests cover:

- strict positive ceilings, exactly one turn, output bound and cost/output-only refusal matrix;
- HTTPS/loopback URL validation and embedded-credential refusal;
- bounded request rebuild/clamping/field stripping, unsupported field refusal and cost-bound arithmetic (including byte-heavy input);
- real loopback HTTP guard forwarding exactly one request to a fake local upstream: strips unbounded fields, rewrites model/output cap, carries credential only upstream, ignores title/background without spending attempt, refuses retry; snapshot/events exclude key;
- over-budget request makes zero upstream requests and consumes attempt;
- upstream socket failure returns once, makes exactly one connection attempt, never retries;
- eight CLI refusal cases with a sentinel environment key: exit 1, result refused, no `realProviderUsed`, sentinel absent from output, no temp files created. Valid ceilings plus no key is tested separately as skipped.

These tests never launch packaged Desktop or contact a real provider. Syntax checks `node --check` passed for the harness, guard module and both tests. No product TypeScript source was changed by t25, so no product build/typecheck is claimed here; t3/t4 and the full product suite remain owned by their separate tasks.

## Boundaries and honest limits

- No real hosted-model reply, real billing, provider fallback, or LLM quality claim from `team`; deterministic fixture usage in Insights is not hosted-model usage. The billed branch is implemented, guarded and unexecuted.
- No hardened sandbox/Windows ACL confinement claim. Real host receipts report `File sandbox: workspace-write; enforcement: partial`; harness neither bypasses nor reconfigures confinement. Missing koffi/unsupported hard confinement remains separate fail-closed product behavior.
- Real worker `tools.write`, `tools.edit`, `tools.read` succeeded; primary journal rollback restored those regular-file effects. `tools.apply_patch` was not invoked by the passing scenario and is not rollback-verified here.
- **Not exercised:** scoped linked-worktree journal/rollback, rollback GUI button, checkpoint/Git restore, budget denial, provider-fallback UI, tracing export, enabled integration queue workflow, v0.4 feature-panel screenshots, or Desktop sandbox escape. Primary-scope rollback is real; these residuals remain bounded omissions, not implied passes.
- Routes were read by owner-authenticated fetch in the real renderer and observed bodies were checked; this is not a visual UX review, penetration test, or security proof of every route input. Security audit note explicitly disclaims WORM/remote anchor.
- This targets packaged Windows DSH Desktop; it is not a general browser/Desktop cross-platform suite. The fixture is single-turn and deterministic, not a substitute for product recovery/security/budget suites.

## Files

- [scripts/desktop-e2e.mjs](scripts/desktop-e2e.mjs) — disposable provisioning, packaged launch/CDP, team scenario, authenticated route proof, real rollback guards/execution, sanitized evidence, owned cleanup.
- [scripts/desktop-e2e-live-guard.mjs](scripts/desktop-e2e-live-guard.mjs) — pure live ceiling validation, bounded request rebuild, credential-isolating one-request loopback guard.
- [scripts/desktop-e2e-harness.test.mjs](scripts/desktop-e2e-harness.test.mjs) — existing 4 fixture/protocol/guard tests.
- [scripts/desktop-e2e-live-guard.test.mjs](scripts/desktop-e2e-live-guard.test.mjs) — 7 deterministic ceiling/guard/CLI regression tests.
- [scripts/fixtures/agentteams-desktop-e2e-fixture.mjs](scripts/fixtures/agentteams-desktop-e2e-fixture.mjs) — loopback-only Anthropic SSE test double and metadata trace.
- [docs/desktop-e2e-verification/20261231T174127Z-team-rollback-v04](desktop-e2e-verification/20261231T174127Z-team-rollback-v04) — final t25 `evidence.json` and three real screenshots. Evidence is recursively sanitized (`<disposable-root>`, `<repo>`, `<user-home>`, `<disposable-captain-session>`) and scanned for fixture/provider credential material. The disposable app root was removed after capture.

## Durable template "Use draft" regression (t30)

A separate opt-in harness, [scripts/desktop-template-draft-e2e.mjs](scripts/desktop-template-draft-e2e.mjs), guards the real rich-composer insertion repaired in t29. It does not refactor or alter the t14/t25 team/journal harness above. Its pure tests live in [scripts/desktop-template-draft-e2e.test.mjs](scripts/desktop-template-draft-e2e.test.mjs).

From the repository root (bundled Node is sufficient):

```powershell
node --test scripts/desktop-template-draft-e2e.test.mjs
node scripts/desktop-template-draft-e2e.mjs --out docs/template-draft-e2e-evidence
```

The real script provisions a fresh temporary DSH_HOME, private workspace record and desktop profile, then injects this checkout with bundled pnpm `add --ignore-scripts --offline file:<repo>` only. It launches the installed packaged `DeepSeek Harness.exe` with that home and a separate user-data directory and attaches to the real `dsh-app://` renderer over loopback CDP. No normal user profile, running Desktop session, repository workspace or real provider is used.

Before launch it seeds a v1 disposable template store with the saved snapshot from t17 (`desktop-e2e-verified-template`, source `snapshot`). This is deliberately seeded saved data, not a claim that this run authoring a new snapshot through the GUI. The model endpoint is a deterministic loopback HTTP stub that records **any** request and answers 503. Inserting an editable draft must generate none; `realProviderUsed` is `false`.

The actual run asserts:

- installed executable/resources report DSH Desktop/runtime **0.4.1-alpha.1**; the offline-injected plugin reports **0.4.0** and its installed server and client entries match the current repo `lib/index.js` and `lib/client.js` byte hashes;
- the real `DIV[role="textbox"][contenteditable="true"]` holds the distinctive 142-character old prompt; opening the shipped Templates library shows the custom saved-snapshot row as ready with an enabled `Use draft` control;
- an independent English saved-snapshot oracle produces the 779-character / 13-line draft with SHA-256 `d5fdd6ad94c24c2e4dc2ea02e32a40b4ce495973ebaa44fcf06e8168122ab61b`, pinned to t29's observed golden draft;
- one real click on `Use draft: Desktop E2E Verified Template` closes the library, focuses the same real rich editor and replaces the old prompt with exactly those 13 managed Lexical paragraphs. The old text is absent; the composer is visible, active and editable. The exact success notice is present and no failure notice is shown;
- a read-only MutationObserver plus animation-frame sampler, installed before the click, records the transition. Every sample reporting success must already show the exact intended managed text visibly; the old prompt is observed before success; the success state persists unchanged through a 1,200 ms bounded settle wait. A late or un-managed/partial/invisible draft cannot satisfy the oracle;
- the template store remains byte-identical before and after; the loopback stub request count is 0 before and after. The real click audit contains exactly one template-use click and no interactive approval/send/submit/start/spawn/retry/run click. No team state is created and no generated draft is submitted.

### Observed t30 result

Final command above ran on Windows packaged Desktop with the repaired local bundle: **exit 0, passed, 22/22 assertions, 13.868 s** total harness duration (2026-12-31T20:47:08.082Z to 20:47:21.950Z). Both installed assets matched the repaired repo, including client SHA-256 `4cfbc90dae98ff42a1ccc1044ad936a568b96b33d8c416ab2f89a110dcc07568` and server `3bdfb9068b3be810e26157623648bef241afcfdea82b428ce1e52035eacc05b0`.

The real renderer reported 13 managed paragraphs, 779 characters, active editor, library closed, and the success status `Template draft inserted into the composer. Review it, then send it when ready.` The timeline captured 184 samples: the old one-paragraph draft became the intended 13-paragraph draft and success together in the first mutation at sequence 9; the own-probe completion came 2 ms later without changing text, and final sequence 184 remained truthful. The 796-character raw Chromium `innerText` is recorded separately because it counts visual line breaks around empty Lexical paragraphs; the verified projection is the managed paragraph text. Store SHA-256 stayed `10cbed89b73d9d157530bd129dd1b442d1a1c76bd506d65d04224879e3e79dfe`; request count stayed 0; no team state or forbidden click appeared. The owned Desktop process tree and fresh temporary root were removed.

Machine-readable evidence and real renderer pixels are in [docs/template-draft-e2e-evidence/evidence.json](template-draft-e2e-evidence/evidence.json) with its three PNGs:

- [01-old-prompt-in-rich-composer.png](template-draft-e2e-evidence/01-old-prompt-in-rich-composer.png) — old prompt in the real rich composer before opening the library.
- [02-library-snapshot-before-use.png](template-draft-e2e-evidence/02-library-snapshot-before-use.png) — shipped library modal with the saved custom template and enabled `Use draft`.
- [03-after-use-exact-draft-in-rich-composer.png](template-draft-e2e-evidence/03-after-use-exact-draft-in-rich-composer.png) — after one real click; the composer is scrolled to the insertion caret, so the screenshot begins mid-draft and shows its middle/bottom. The complete top-to-bottom paragraph text, hash and timing are in `evidence.json`.

Evidence is sanitized recursively (temporary/root/user/repo paths, fixture placeholder and sk-shaped tokens, Bearer values and local query tokens). The saved evidence was scanned for username, local token, Bearer material and absolute temp paths; none remained. The failed harness-debug probe's retained temp root was removed and zero `agentteams-template-draft-e2e-*` roots remain.

### t30 deterministic checks and limits

`node --test scripts/desktop-template-draft-e2e.test.mjs` → **12 passed, 0 failed**, exit 0, about 0.2 s. Tests cover the independent golden oracle; truthful old→intended→success→final timeline; rejection of success while old text remains, success before intended text, success without intended text, missing success, un-managed/invisible/partial/wrong-paragraph drafts, simultaneous failure, lost final success and empty timelines; request count and forbidden click/team-state side effects; and the stub's real loopback recording/fail-closed response. `node --check` passed for both the script and test module. These self-tests never launch Desktop. No product TypeScript, client bundle, server entry, package version, existing t29 evidence or v0.4 evidence/archive was changed by t30.

This is real packaged Desktop proof on Windows with a deterministic loopback model. It is not hosted-CI Electron coverage or another OS. It exercises the English library path with a seeded saved custom snapshot replacing an old rich draft; other locales and quick-dialog/deferred paths remain unit coverage. It does not launch the t14/t25 agent scenario, approve or spawn a team, call a real provider, or assert OS-sandbox or worktree behavior.
