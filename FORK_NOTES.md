# Fork notes — trung1560x2/dsh-agent-teams

This is a community fork of NanmiCoder/dsh-agent-teams. **v0.3.0 is an experimental, locally built npm-format package for DSH 0.4.1-alpha.1 (preview), distributed from this fork's [v0.3.0 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.0) with its source tagged v0.3.0.** It is not published to npm; the upstream-owned npm package and plugin listing are untouched. The verified distributable is the `.tgz` attached to that release plus its `.sha256` sidecar. Fork CI builds, tests and uploads short-lived workflow artifacts only; it never publishes npm packages or creates releases.

The fork keeps the restored global **Teams** sidebar entry and **AgentTeams** composer button, editable draft templates, team-wide pause/resume/stop controls, bounded retries and concurrency, and recovery checkpoints. The DSH 0.4 preview compatibility layer and PR #414 workspace-root fix remain the base; see the [changelog](./release-notes/v0.3.0.md) and [usage guide](./docs/usage.md) for the complete feature description.

## What is new in v0.3.0

- **Persistent team templates and an AI-authorable library.** Built-in read-only starting templates sit beside custom templates saved from a finished team snapshot or authored by the captain. Templates can be listed, inspected, created, edited, duplicated, deleted and instantiated by the shipped UI or captain tools. Instantiation creates a staged draft only: it does not approve it, spawn members or start tasks.
- **Per-agent controls.** In addition to team-wide controls, eligible individual members can be messaged, stopped and retried through explicit operations with receipts and guard rails. Staged or terminal teams report ineligible actions instead of pretending to act.
- **Resource budgets and stall alerts.** Optional token, estimated-cost and wall-clock limits are configured per team. Costs use operator-supplied illustrative model rates, not provider billing data. The operations view reports configured limits, observed usage/admission state and actionable stall findings; it is not a hard real-time billing cut-off.
- **Isolated Git worktrees and guarded integration.** Optionally selected members can work in plugin-managed Git worktrees. The operations view lists worktrees, checkpoints, integration plans and confirmations, cleanup and recovery. Integration is local and guarded: it reports the target branch and refs it will update and does not push or change the main checkout. A Git worktree is not an OS sandbox.
- **Standard and hardened security policies.** Standard mode preserves the existing approval behavior. Hardened teams can require enforced host approvals, a workspace-write sandbox and durable audit events for tools, delegation and control actions. The real-host seam probe and final-host readback are recorded below. Approval enforcement and audit fail closed at the boundary, but the confiner and a real approval dialog were not exercised end-to-end on the final artifact.
- **Durable metadata checkpoints and fenced resume.** Recovery sidecars persist structured metadata checkpoints for tasks, claims, plan reviews and runtimes. Resuming an interrupted team re-arms eligible open attempts and requires their resumed fencing token on write-back. This is metadata recovery, not exactly-once execution: external tool side effects cannot be undone and very late replayed receipts have the documented bounded-history limit.
- **Operations and evidence surfaces.** The web UI and routes expose budgets, usage estimates, worktrees, audit events, template CRUD, per-member controls and truthful unavailable/disabled/error states. The security probe is `node scripts/probe-real-host-security.mjs` with host packages supplied through `DSH_HOST_PACKAGES`; it is a boundary probe, not a full host E2E suite.

## Verification of the repaired candidate

Full commands, archive digests and retained evidence are in [v0.3.0 verification evidence](./docs/v0.3-verification-evidence.md).

- An independent verifier copied the repaired tree, ran build, typecheck and the full `pnpm verify` gate: all exited 0. Across 31 captured node:test summaries, **708 passed, 0 failed**; the real-Harness mock-LLM E2E passed with `wireRequests=18 switchedRev=3`; the final stamp check passed.
- The pre-repair t12 run on this tree passed build/typecheck/full verify, its 188 v0.3 checks and coverage floors. Those results are retained as **pre-repair historical evidence**, not used to excuse the routing defect found later.
- The repaired `rc.2` archive (`e23a3d2f37b9dc287b45cd954c2a4674bd92a8aa75c5e7344404703723bffbf0`) was extracted, installed with the real CLI into an isolated DSH profile, and loaded by the real Desktop host. Independent checks confirmed the installed `lib/template-routes.js` and client bundle hashes matched the repaired build.
- The final archive differs from independently verified rc.2 only in embedded documentation (`README.md`, `README_ZH.md`, `release-notes/v0.3.0.md`). All runtime code, declarations, assets and the git-artifact stamp are byte-identical. The final digest and size are recorded below and in the evidence document.

### Root cause repaired after the first candidate

The first archive had a trailing slash in `TEMPLATE_ROUTES_PREFIX`. Its fake router accepted that shape, but the real host matches a registered prefix at a slash boundary, so item and action routes were hidden. The source now registers the bare `/plugins/dsh-agent-teams/templates` prefix and the compiled `lib/template-routes.js` is rebuilt. The fake-router regression covers the longest slash-boundary prefix; a real extracted-host HTTP probe served every route. The old blocked first archive was replaced and must not be distributed.

### Real installed host and shipped bundle

On independently verified rc.2, the verifier ran the installed Desktop host against an isolated DSH home and drove the actual shipped bundle in authenticated system Chrome:

- Templates persisted across a real reload, including built-in and custom templates. CRUD item/action routes worked. **Use draft** populated the real composer draft (1,243 characters), closed the panel, and left the team state unchanged: no draft approval or member spawn.
- Automatic approval was rejected with HTTP 400 `approval_required`. With approval required, instantiation returned 201 with one member and zero tasks in `staged` / `awaiting_review`; the GUI showed the staged plan and "Not spawned". Save as template produced a snapshot while live team state stayed unchanged.
- On the staged team, real-host readbacks reported per-member stop/retry ineligible, budgets unconfigured, worktrees disabled with selection disabled, and standard security mode with no audit events. Guards returned the expected `409`/`400` errors for messaging a staged team, missing a member name and unexpected cleanup fields.
- At 390px wide, the page had no horizontal overflow and the template dialog stayed within the viewport (342px wide inside 390px). Clipped larger scroll geometry belonged only to decorative elements inside the clipped hero card; no text was clipped.
- An independent AI-authored-template flow ran the real DSH harness, agents, tools, sessions and workspace registry with the real extracted plugin. **Only the LLM adapter was mocked**; there were no model credentials or hosted model calls. The captain tools `save_template`, `list_templates`, `get_template` and `create_from_template` returned success. The custom team persisted, listed beside three built-ins, and staged without approval, spawn or tasks.

These were checks on rc.2, whose runtime is byte-identical to the final archive.

## CI and release artifacts

`.github/workflows/fork-ci.yml` runs only in the fork with `permissions: contents: read` and no registry credentials or publish step. On pushes to `main` and `fix/**`, pull requests and manual dispatch it:

1. On Ubuntu, verifies git artifacts, builds, typechecks, runs `pnpm verify` (including `verify:v03`), the real-Harness runtime/platform fixture tests and coverage floors.
2. On Windows, repeats typecheck, git-artifact verification, build, verification, Harness fixture tests and coverage with CRLF-safe settings and a strict pnpm pack check.
3. Runs the desktop-install-policy matrix, then packs the fork tarball, verifies it contains the built plugin and no `node_modules`, computes its SHA-256 sidecar and uploads `dsh-agent-teams-fork-<commit-sha>` for 14 days.

Hosted Actions runs are separate from the local and independent verification recorded here. A workflow existing in the repository is not evidence that a hosted run passed; inspect the fork's Actions page for the run associated with the release commit.

## Install this fork build

Download [nanmicoder-dsh-agent-teams-0.3.0.tgz and its `.sha256` from the v0.3.0 fork release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.0). The expected digest for this archive is:

```text
3af9cc387c3ea3f9bb8d878e15900cc4bd422607516405fa2d16ea2353107178  nanmicoder-dsh-agent-teams-0.3.0.tgz
```

On POSIX systems, with both files in the current directory: `sha256sum -c nanmicoder-dsh-agent-teams-0.3.0.tgz.sha256`. On Windows PowerShell: `(Get-FileHash -Algorithm SHA256 .\nanmicoder-dsh-agent-teams-0.3.0.tgz).Hash` and compare its lowercase value to the digest above or the sidecar. Do not install an archive with a mismatched digest.

The archive is an npm-format tarball built locally from the tagged source. Install that verified local archive as a DSH plugin; this is not an npm installation and no npm command can fetch this fork version. The real-host verification used an isolated DSH home rather than modifying the user's personal profile. If your host offers only Git-source installation, the fork tag `v0.3.0` is the reproducible source reference, subject to your host's Git support and ref selection; it is not the verified archive and has no built-in update path.

To rebuild the fork package from a clean checkout of the tag:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm verify
pnpm pack --out ../artifacts/nanmicoder-dsh-agent-teams-0.3.0.tgz
```

Git artifacts must match the compiled files before packing; `pnpm verify:git-artifact` checks them. Hosted fork artifacts are not guaranteed to be byte-identical to this release because pnpm records the publish-time manifest and the archive embeds the finalized docs.

## Known limits and security boundaries

- **Experimental preview, not a fully E2E-certified host integration.** Real installed-host GUI evidence used authenticated system Chrome against the actual shipped bundle, not pixel inspection of the installed Electron window. The GUI dogfood stopped at a staged draft and executed no live-model interactive team turn; it did not exercise real model credentials, spawn or token billing.
- **Final-artifact interactive coverage is narrower than earlier component evidence.** After the routing repair, the installed host verified the truthful staged/unconfigured/disabled/standard-security GUI states, template CRUD/persist/save, approval guards and real routes. Configured budget-stall behavior, guarded Git integration and hardened-security approval-dialog journeys were not repeated interactively on the final artifact. Earlier fixture, seam and stress evidence supports those paths at its stated boundary only.
- **Mocked adapters are labelled as such.** The real-Harness E2E and independent AI-template flow use real harness/agents/tools/sessions; only their LLM adapter is mocked. The three checked-in browser reports (76 / 171 / 574 assertions for controls, template studio and operations) use built client modules with host stubs and a fake backend/API in headless system Chrome. They are fixture evidence, not installed-desktop tests, and were not regenerated for the final archive. Real 390px layout was separately checked on the installed host as described above.
- **Security is policy at the approval/sandbox/audit seam, not an OS sandbox implemented by AgentTeams.** The real-host probe returned hardened audit events and available sandbox status, but used in-process stubs at the approval seam (`sandboxRunner: probe-host-stub`, enforcement `partial`). It proves the host seam can be addressed and that policy events are emitted; it is not a real confirmation dialog or OS-level filesystem/shell confinement test. Worktree isolation protects Git checkouts, not arbitrary processes.
- **Receipts are bounded.** Per-team receipts keep the newest 100; an extremely late replay after eviction can execute again. Corrupt receipts fail with an error. If approval evaluation throws or returns an unexpected shape, execution is still blocked but the audit trail may lack a terminal approval outcome.
- **Audit and templates are not a vault.** Redaction is best-effort pattern matching; audit storage is bounded and drops old segments. Template snapshot mode redaction is not a secret scan, and directly saved templates are not redacted. Do not place secrets in prompts, templates, audit data or recovery sidecars; they are not signed access-controlled stores.
- **Recovery is not exactly-once.** Fencing protects reopened attempts after explicit resume. A synthetic malformed state with two `in_progress` tasks for one member fences only the first; normal scheduling does not create that state. Crashes between `team.json` and sidecars can leave a sidecar briefly stale, and external tool side effects can never be rolled back by AgentTeams.
- **Token/cost figures are estimates.** Model rates are operator-configured illustrative prices, not billed amounts. Budgets and stall alerts govern AgentTeams admission and visibility; they do not cancel or meter provider billing independently.
- **Compatibility.** Local verification targets the DSH 0.4.1-alpha.1 preview host and this fork's supported policy. It does not make this fork eligible for upstream npm publication, and the upstream-owned npm package must not be published from this fork.
