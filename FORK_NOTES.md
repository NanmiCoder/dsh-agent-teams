# Fork notes — trung1560x2/dsh-agent-teams

This is a community fork of NanmiCoder/dsh-agent-teams. **v0.3.2 is the final corrected experimental, locally built npm-format package for DSH 0.4.1-alpha.1 (preview), distributed from this fork's GitHub Releases with its source tagged `v0.3.2`.** It is not published to npm; the upstream-owned npm package and plugin listing are untouched. The verified distributable is the `.tgz` attached to the v0.3.2 release plus its `.sha256` sidecar. Fork CI only builds, tests and uploads short-lived workflow artifacts; it never publishes npm packages or creates releases. The fork release is published manually after the required checks. The embedded notes in an immutable archive describe its publication snapshot; this repository copy also records later hosted-CI evidence.

**Do not install the historical [v0.3.1 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.1) or [v0.3.0 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.0).** Both immutable tags, assets and original notes are retained unchanged for audit. v0.3.0 (`bd336b6`, archive SHA-256 `3af9cc387c3ea3f9bb8d878e15900cc4bd422607516405fa2d16ea2353107178`) predates the real Windows workspace-alias lost-update fix. v0.3.1 (`7936c5d`, archive SHA-256 `7a5a9c7623333010826b48aa37da8ffc0220b9bb59f47dcf8280a10c1a6cfe38`) fixed that alias defect but is itself affected by the intermittent concurrent Git-worktree provisioning race fixed in v0.3.2. Both GitHub Release bodies now start with do-not-install warnings pointing to v0.3.2. The repository's [historical v0.3.1 notes](./release-notes/v0.3.1.md) and [v0.3.0 notes](./release-notes/v0.3.0.md) carry warnings; the original archives still contain their original text.

The fork keeps the restored global **Teams** sidebar entry and **AgentTeams** composer button, editable draft templates, team-wide pause/resume/stop controls, bounded retries and concurrency, and recovery checkpoints. The DSH 0.4 preview compatibility layer and PR #414 workspace-root fix remain the base. The [v0.3.2 release notes](./release-notes/v0.3.2.md) describe the final patch; see the [historical feature description](./release-notes/v0.3.0.md) and [usage guide](./docs/usage.md) for the feature baseline.

## What v0.3.2 contains

- **In-process serialization of repository Git administration.** `src/worktree-isolation.ts` adds a module-private promise queue keyed by canonical `gitCommonDir` (case-folded on `win32`). Provisioning, status reads, checkpointing, integration preparation/integration, cleanup and recovery touching Git run through it. Errors release the queue; independent repositories still overlap. Private `*Serialized` helpers avoid internal re-entry deadlock. Exported APIs and signatures are unchanged.
- **Generated outputs and regressions.** `lib/worktree-isolation.js`, `lib/types/worktree-isolation.d.ts` and `lib/git-artifact-stamp.json` were regenerated. `scripts/worktree-isolation.test.mjs` adds two real-Git tests: same-repository operations serialize across engine instances while independent engines can provision concurrently, and independent repositories are not globally serialized. No product change was made outside the worktree module and generated outputs.
- **All earlier product and fixture fixes retained.** The v0.3.1 workspace canonicalization on HTTP `/halt`/`/plan`, `resolveTeamTarget`, explicit resume and scheduler kicks remains. Earlier fixture-only commits `b131083` (`scripts/member-failure-tdd.mjs`) and `92cb86d` (`scripts/issue-272.test.mjs`) canonicalize temporary paths for Windows TEMP aliases and are not product changes.
- **Same v0.3 feature baseline:** persistent AI-authorable team templates and inert staging; per-member message/stop/retry controls with durable idempotency receipts; opt-in token, illustrative estimated-cost and wall-clock budgets with stall findings; opt-in Git worktrees with guarded local integration; standard/hardened approval-and-audit policy; durable metadata checkpoints with resumed-attempt fencing; and the operations/template UI.

## Why v0.3.2 exists: concurrent worktree defect and fix

v0.3.1 is tagged at `7936c5d`; both hosted push runs on that exact commit passed all jobs. A later repository-docs-only commit `20f3325` left the runtime unchanged but triggered new hosted runs. On the same SHA, [main run 52795488653](https://github.com/trung1560x2/dsh-agent-teams/actions/runs/52795488653) passed all jobs while [fix run 52795488907](https://github.com/trung1560x2/dsh-agent-teams/actions/runs/52795488907) failed only the Windows job. Because the commit was identical, this exposed an intermittent real product defect, not a documentation or path-alias fixture issue.

The failed v0.3 test was `concurrent members get isolated checkouts while the primary checkout stays dirty and untouched` (`scripts/worktree-isolation.test.mjs`): three real concurrent provisions failed with `WorktreeProvisionError ... rolledBack:true` and Git error `fatal: failed to read .git/worktrees/<sibling>/commondir: No error` during `git worktree add`. Real Git administrative commands against one repository can observe sibling half-created metadata. Local focused stress passed 30/30 repeatedly before the fix, so that stress is not proof against the race.

Platform engineering added the in-process queue described above and validated with a deterministic two-engine real-Git regression: before the fix, administrative intervals for the same repository overlapped; after it, they did not and both operations succeeded. Independent-repository overlap was separately proven. Reported supporting checks: full worktree suite 34/34, runtime-operations 12/12, focused built-library stress 24 rounds × six concurrent provisions = 144/144, typecheck and `git diff --check` exit 0. Pre-fix direct-Git local stress (720 provisions) did not reproduce the hosted failure; the deterministic regression plus hosted reruns are the confirmation. These checks exercised Windows Node 24.24.0 and Git 2.54.0.windows.1. The implementation is in-process only: it is not an inter-process lock, does not coordinate a user's own Git commands, and is not an OS sandbox.

## Current verification: v0.3.2

Fresh local release-engineering checks on the bumped version `0.3.2`:

- `pnpm build` exited 0 and regenerated the compiled backend, bundled client and git-artifact stamp. `pnpm typecheck` exited 0. `node scripts/git-artifacts.mjs` matched source and build settings.
- Full `pnpm verify` exited 0 (`artifacts/v0.3.2-verify.log`). Its `verify:v03` run reported **191 tests, 191 passed, 0 failed, 0 skipped**. The real-Harness mock-LLM runtime E2E reported `wireRequests=19`, `switchedRev=3`. The final step reported `Git artifacts match source and build settings.`
- `pnpm verify:coverage` exited 0 (`artifacts/v0.3.2-coverage.log`, 14,508 bytes, 82 lines): **58 test files and 576 suites passed**; `TOTAL: lines 79.51% (min 65%) | branches 74.58% (min 60%) | funcs 76.11% (min 65%)`. These measurements supersede earlier coverage figures.
- Final archive: `artifacts/nanmicoder-dsh-agent-teams-0.3.2.tgz` with `artifacts/nanmicoder-dsh-agent-teams-0.3.2.tgz.sha256`, produced by `pnpm pack --out ../artifacts/nanmicoder-dsh-agent-teams-0.3.2.tgz` from the verified tree. **An archive cannot contain its own digest or post-pack audit result.** Release engineering records the exact byte size, entry count, archive and sidecar SHA-256 digests, manifest normalization and extracted-file comparison in the repository evidence and the fork release page outside the tarball. The historical v0.3.0 and v0.3.1 artifacts were not overwritten (values above). No `node_modules`, `.git`, `docs/`, test files or fixture scripts ship; the only shipped `scripts/` entries are `doctor.mjs`, `compatibility.mjs` and `legacy-session-source-repair.mjs`.
- Archive evidence is summarized in [v0.3 verification evidence](./docs/v0.3-verification-evidence.md). An archive cannot contain its own digest; the exact digest is recorded here and in the release page.

## Hosted CI and publication boundary

`.github/workflows/fork-ci.yml` runs only in the fork with `permissions: contents: read`, no registry credentials and no release-creation or publish step. On pushes to `main` and `fix/**`, pull requests and manual dispatch it runs Ubuntu build/verify/pack, Windows static checks/package with CRLF-safe settings and strict pnpm pack check, and the desktop-install-policy matrix on Ubuntu and Windows. Fork workflow artifacts are short-lived and not guaranteed byte-identical to a release archive.

The embedded notes snapshot was packed from the final corrected candidate commit `56d8faed568d872e52a9b460e2095490de3e2390` with the version bump, product fix, regressions and release documentation together. Its own results cannot be known while it is being packed. **After packing, both hosted Fork CI push runs on that exact commit completed `success`, with all four jobs successful on each run:**

- [main run 52802193277](https://github.com/trung1560x2/dsh-agent-teams/actions/runs/52802193277): Windows static checks/package `163442222604` (full `pnpm verify` and `verify:coverage`), Ubuntu build/verify/pack `163442223055`, desktop install policy Windows `163442223239` and Ubuntu `163442223252`.
- [fix/dsh-0.4.1-support run 52802192870](https://github.com/trung1560x2/dsh-agent-teams/actions/runs/52802192870): Windows static checks/package `163442222468`, Ubuntu build/verify/pack `163442223213`, desktop install policy Windows `163442223148` and Ubuntu `163442223237`.

The annotated tag `v0.3.2` (tag object `5cd5a27ffc5a9545403695ba6f3bb073aa50be30`) points to that candidate, which is the source of the published [fork v0.3.2 release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2) and its assets. These hosted outcomes are recorded in repository documentation after the tag and release were created; the archive's embedded notes retain the pre-result snapshot and the live release page carries the appended outcome. Earlier hosted outcomes are retained below so a green run is never mistaken for proof that a race cannot occur.

## Historical supporting evidence: independently exercised rc.2 candidate

This predates both the v0.3.1 alias fix and the v0.3.2 worktree fix. It remains supporting evidence for the shared feature baseline, not installed-host certification of the final runtime.

- An independent verifier copied repaired rc.2, ran build, typecheck and full `pnpm verify`: all exited 0; across 31 captured node:test summaries, **708 passed, 0 failed**; runtime E2E `wireRequests=18 switchedRev=3`; final stamp check passed. Archive `e23a3d2f37b9dc287b45cd954c2a4674bd92a8aa75c5e7344404703723bffbf0`, 5,925,681 bytes, 233 entries.
- The rc.2 routing repair registered the bare `/plugins/dsh-agent-teams/templates` prefix so real-host item/action routes matched at a slash boundary. Fake-router slash-boundary regressions and an extracted real-host HTTP route probe passed. A hash audit found historical v0.3.0 and rc.2 differ only in `README.md`, `README_ZH.md` and `release-notes/v0.3.0.md`; that parity is historical and does not apply to v0.3.1 or v0.3.2, whose runtime changed.
- Earlier t12 pre-repair evidence (188 v0.3 checks, lower coverage) is superseded for certification. The original gate failed a legacy mock-LLM fixture that omitted the newly required resumed fencing token; only the fixture was repaired to echo it. Product enforcement was not relaxed.

### Real installed host and shipped rc.2 bundle (historical dogfood)

On rc.2 an independent verifier ran installed Desktop DSH `0.4.1-alpha.1` against an isolated DSH home and drove the actual shipped bundle in authenticated system Chrome via CDP. This was not the personal profile and not pixel inspection of Electron.

- Templates persisted across reload; custom entries `rc2-gui-created` and `research-team-copy` reached version 2 beside read-only built-ins with working CRUD/item routes. **Use draft** filled the real composer (1,243 characters), closed the panel and left team state unchanged; nothing was approved or spawned.
- Automatic approval returned HTTP 400 `approval_required`. Approval-required instantiation returned 201 with one planned member, zero tasks, `staged`/`awaiting_review`, version 2; GUI showed the staged plan and Not spawned. Save as template stored a snapshot without changing live team state or raising alerts.
- Staged-team readbacks truthfully reported per-member stop/retry ineligible, budgets unconfigured, worktrees disabled and selection disabled, enforcement interval 2000ms with no executed actions, standard security with filesystem-only/partial sandbox capability and no audit events. Messaging a staged team returned 409; missing memberName returned 400 `invalid_member`; unexpected cleanup fields returned 400 `invalid_request`. No crash occurred.
- At fresh 390px viewport, page `innerWidth`, document and body scroll widths were 390 with no horizontal page overflow; template dialog was 342px wide and rendered built-ins/custom entries inside the viewport; larger internal scroll widths were only clipped decorative hero rectangles. This superseded the earlier note that mobile CSS had not been browser-checked.
- An independent AI-authoring flow ran the real DSH harness, agents, tools, sessions, workspace registry and shipped tool runtime with the real extracted plugin; **only the LLM adapter was mocked**. Four `error:false` captain calls `save_template → list_templates → get_template → create_from_template` saved, listed, read and instantiated `ai-authored-flow-team` v1 beside three built-ins. Instantiation wrote only an `awaiting_review` draft with recovery sidecar; no approval, spawn or task start occurred. No real model credentials or hosted model call were used.

The independent report is retained at `artifacts/v0.3.0-t18-final-report.md`; detailed traces/screenshots remain under the evidence root named in the evidence document. These establish the rc.2 baseline, **not** a new installed-host run of v0.3.1 or v0.3.2.

## Install this final corrected fork build

Download [nanmicoder-dsh-agent-teams-0.3.2.tgz and its `.sha256` from the v0.3.2 fork release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2).

The [fork v0.3.2 release page](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2) and the repository [verification evidence](./docs/v0.3-verification-evidence.md) record the exact archive and sidecar SHA-256 digests outside the archive, together with the post-pack audit. The `.sha256` sidecar is the digest source shipped beside the download; this embedded copy of the notes cannot contain the digest of the archive that contains it.

On POSIX systems, with both files in one directory: `sha256sum -c nanmicoder-dsh-agent-teams-0.3.2.tgz.sha256`. On Windows PowerShell compare `(Get-FileHash -Algorithm SHA256 .\nanmicoder-dsh-agent-teams-0.3.2.tgz).Hash` with the lowercase digest in the sidecar or on the release page. Do not install an archive with a mismatched digest, and do not install either superseded archive.

This is an npm-format tarball built locally from verified tagged source; installing it as a DSH plugin is not an npm installation and no npm command can fetch this fork version. Real-host verification used an isolated DSH home, not the personal profile. If your host accepts only Git-source installation, fork tag `v0.3.2` is the reproducible source reference subject to host Git support/ref selection; it is not the verified archive and has no built-in update path.

To rebuild from a clean checkout of the final corrected tag:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm verify
pnpm pack --out ../artifacts/nanmicoder-dsh-agent-teams-0.3.2.tgz
```

`pnpm verify:git-artifact` checks compiled artifacts match source and build settings before packing. Hosted workflow artifacts are not guaranteed byte-identical to the release because packing normalizes the manifest and includes finalized docs.

## Known limits and security boundaries

- **Git serialization is in-process only.** It coordinates engines within one Node process and is keyed by canonical repository common directory. Other processes, external/user Git commands and other clones are not coordinated. Reported worktree tests ran on Windows Node 24.24.0 / Git 2.54.0.windows.1; POSIX and other filesystems were not probed by those tests. Worktrees share objects/refs/hooks/config and are not an OS sandbox.
- **Installed-host GUI evidence remains on rc.2.** Later patches were not installed-GUI dogfooded. The final runtime has fresh local build/typecheck/full verification, normal runtime E2E, deterministic real-Git regressions and hosted CI. Configured budget-stall, guarded Git integration and hardened approval-dialog journeys were not repeated interactively on the final artifact; earlier fixture, seam and stress evidence supports those only at its stated boundary.
- **Security is policy at the approval/sandbox/audit seam, not an OS sandbox implemented by AgentTeams.** The real-host probe returned hardened audit events and available sandbox status but used in-process stubs at the approval seam (`sandboxRunner: probe-host-stub`, enforcement `partial`). It is not a real confirmation dialog or OS-level filesystem/shell confinement test.
- **Receipts are bounded.** Per-team receipts keep the newest 100; an extremely late replay after eviction can execute again. Corrupt receipts fail. If approval evaluation throws or returns an unexpected shape, execution is still blocked but audit may lack a terminal approval outcome.
- **Audit and templates are not a vault.** Redaction is best-effort pattern matching; audit storage is bounded and drops old segments. Snapshot-mode redaction is not a complete secret scan, and directly saved templates are not redacted. Do not place secrets in prompts, templates, audit data or recovery sidecars.
- **Recovery is not exactly-once.** Fencing protects reopened attempts after explicit resume. A synthetic malformed state with two `in_progress` tasks for one member fences only the first. Crashes between `team.json` and sidecars can leave a sidecar briefly stale; external tool side effects cannot be rolled back.
- **Token/cost figures are estimates.** Model rates are operator-configured illustrative prices, not billed amounts. Budgets and stall alerts govern AgentTeams admission and visibility; they do not cancel or meter provider billing independently.
- **Compatibility and distribution.** Local verification targets DSH 0.4.1-alpha.1 preview and this fork's policy. This fork is not eligible for upstream npm publication; the upstream-owned npm package must not be published from this fork.
