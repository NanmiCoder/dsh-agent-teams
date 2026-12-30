<p align="right">
  <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams turns one DeepSeek Harness session into a coordinated multi-agent team">
</p>

<p align="center">
  <sub>Upstream project badges — not this fork's package or releases.</sub><br>
  <a href="https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams"><img src="https://img.shields.io/npm/v/@nanmicoder/dsh-agent-teams?style=flat-square&amp;color=5B4CF0" alt="upstream npm version"></a>
  <a href="https://dshfind.com/en/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://img.shields.io/badge/recommended%20by-dshfind-FFD700?style=flat-square" alt="Recommended by dshfind"></a>
  <a href="https://dshfind.com/en/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?lang=en" alt="dshfind score"></a>
  <a href="https://dshfind.com/en/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?metric=downloads&amp;lang=en" alt="dshfind downloads"></a>
  <a href="https://atomgit.com/NanmiCoder/dsh-agent-teams"><img src="https://atomgit.com/NanmiCoder/dsh-agent-teams/star/new_badge.svg" alt="AtomGit"></a>
</p>

## Fork build: DSH 0.4.1 + v0.3 team operations

This is the `trung1560x2/dsh-agent-teams` fork. Its current version, **0.3.2**, is the final corrected locally built experimental patch release for DSH `0.4.1-alpha.1` (preview), distributed from the fork's [v0.3.2 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2) with source tagged `v0.3.2`. It keeps the restored global **Teams** sidebar entry and **AgentTeams** composer button, the preview-host compatibility on top of the 0.4 workspace-root fixes from upstream PR #414, and the earlier fork features: draft starter templates, member observability with team-wide pause/resume/stop, role tool presets, and bounded retries, concurrency limits, and checkpoint recovery. The v0.3 updates add a persistent template library the captain can also save teams into, per-member message/stop/retry controls, optional token/cost/time budgets with stall alerts, opt-in Git worktrees with guarded local integration, an approval-and-audit security policy, and durable metadata recovery checkpoints with explicit resume fencing. **This is not an upstream npm release**, and this fork version is not published to npm; npm specs and the Plugins **Refresh** action point to upstream packages, not this build. See [FORK_NOTES.md](./FORK_NOTES.md) for fork changes, verification evidence, and limits, and the [v0.3.2 release notes](./release-notes/v0.3.2.md) for details. **Earlier archives in this release line are superseded and must not be installed:** their immutable tags and assets were left untouched. The [historical v0.3.0 notes](./release-notes/v0.3.0.md) predate the Windows workspace-alias lost-update fix; the [historical v0.3.1 notes](./release-notes/v0.3.1.md) contain that fix but remain affected by an intermittent concurrent Git-worktree provisioning race on Windows. Install **0.3.2**, which serializes repository Git administration in-process and is the final corrected patch. The fork's **Fork CI** only builds, verifies, and uploads workflow artifacts — it never publishes or deploys. Hosted Actions runs are separate from the local verification recorded for this release.

## One prompt, a coordinated team

`dsh-agent-teams` turns your current DeepSeek Harness session into a captain that splits a goal into dependent tasks, assigns specialized sub-agents, and coordinates them into one consolidated result.

Compared with built-in sub-agents, it adds:

- **Plan before running** — drafts the roster and task dependency graph first; nothing spawns until you click **Approve & Run**.
- **Dependency scheduling & direct mailbox** — ready tasks dispatch automatically once prerequisites finish, and teammates message each other directly without captain relays.
- **Mixed models & live workspace UI** — assign different providers/models per role and track members, task dependencies, and completed archives in a native tab.

## Install this fork build

The fork build is distributed as a `.tgz` with its matching `.sha256` on the fork's [v0.3.2 GitHub Release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2), or from the fork Git source, **not through npm**. Version **0.3.2** is not published to npm; do not try to install the fork with an upstream npm spec or the Plugins **Refresh** action. The fork's verification targets DSH `0.4.1-alpha.1` (preview); see [FORK_NOTES.md](./FORK_NOTES.md) and the [v0.3 verification evidence](./docs/v0.3-verification-evidence.md) for evidence and limits.

### From a Fork CI artifact or local package

1. Download `nanmicoder-dsh-agent-teams-0.3.2.tgz` and its `.sha256` from the [v0.3.2 fork release](https://github.com/trung1560x2/dsh-agent-teams/releases/tag/v0.3.2), or download the `dsh-agent-teams-fork-<commit-sha>` artifact zip from a successful [Fork CI run](https://github.com/trung1560x2/dsh-agent-teams/actions) and extract `dsh-agent-teams-fork.tgz` with its `.sha256` file (workflow artifacts are retained for 14 days). The corrected 0.3.2 archive is built from source that passed the local build, typecheck, full verification gate and artifact-stamp checks; hosted Fork CI results for the candidate and tagged revision are tracked separately in [FORK_NOTES.md](./FORK_NOTES.md). Workflow artifacts are not guaranteed byte-identical to the release archive. Alternatively, build locally from the tagged fork checkout:

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm pack
   ```

2. Verify the release or CI archive against its `.sha256`, and note the generated `.tgz` path, as described in [the artifact instructions](./FORK_NOTES.md#ci-and-release-artifacts).
3. In DSH Desktop, open **Plugins**, remove any previously installed upstream `dsh-agent-teams` entry if present, then use **Add plugin** to choose the `.tgz`. Do not use an extracted CLI against the `desktop` profile. Reload the page or restart the app if the launcher is not visible; existing teams remain in their workspace `.agent-teams` state.

### From the fork Git source

The corrected v0.3.2 source is published at tag `v0.3.2` on the fork. If your DSH version accepts Git sources in **Plugins → Add plugin**, you can give it the fork URL `https://github.com/trung1560x2/dsh-agent-teams`; the host's Git support and ref selection determine which commit you receive. A Git install is not a verified archive and does not get DSH's built-in online update button. Prefer the verified `.tgz` attached to the `v0.3.2` release for a reproducible fork build.

### Upstream npm package (not this fork)

The original NanmiCoder project independently publishes its own [upstream npm package](https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams). Installing that package gives upstream code, not this fork's v2/v3 changes. Upstream host requirements and install commands are documented in the [upstream README](https://github.com/NanmiCoder/dsh-agent-teams#readme) and releases.

## First run

Start a team with `/agent-teams` (or plain natural language like *"Use AgentTeams to ..."*; pass `--profile <name>` to use a configured template):

```text
/agent-teams review commits after v0.5.3 from performance, security, and product angles, then write one summary
```

1. **Review the draft** — by default, the captain stages the roster and task DAG and pauses without spawning sub-agents.
2. **Approve & Run** — edit member models or tasks in the panel (or return to chat to revise), then click **Approve & Run** (or confirm in CLI) to start scheduling.
3. **Track live** — click **View team** in the chat header or reply card to open **Team collaboration** on the right. Select **Team console** at the top of the panel to browse other workspaces and archived teams. Closing the tab keeps the team running.

<p align="center">
  <img src="./assets/readme/showcase.png" width="100%" alt="AgentTeams Porcelain Mist Glass UI showcase: chat card, pre-run plan approval, live Team collaboration workspace with Hero KPI & blueprint DAG, Deep Frost Slate dark mode, and mid-flight model switching">
</p>

## Using the v3 features

- **Reusable template library.** Open **Templates** from the composer toolbar or Team console. The three starter templates remain draft-only, and the library now also lists custom templates stored in `$DSH_HOME/agent-teams/templates.json` (override with `templateStorePath`), outside workspaces. The captain can save an existing team as a reusable snapshot or save an explicit definition with `agent_teams_save_template`; snapshots keep only the goal, roster, protocol/prompts and seed task graph, remapping task ids and dropping runtime state, messages, outputs, artifacts and credentials. Listing, reading, deleting and `agent_teams_create_from_template` are also captain tools. `create_from_template` only stages a team for review; nothing is approved or spawned. Built-ins are read-only (duplicate to customize); custom entries can be created, edited, duplicated and deleted in the library. Limit: 100 custom templates. Secret redaction on snapshots is pattern-based and best-effort; a direct save is stored as authored. See the [template library contract](./docs/template-library-contract.md).
- **Per-member controls.** In the member inspector you can message the selected member directly, stop only that member, or retry an eligible failed/cancelled task or member. **Stop** cancels that member's unfinished tasks, drains its subagent descendants, tries to interrupt its live turn and queues one durable notice; other members keep running. `interrupted` and `notified` are honest booleans, not proof the model read the notice. **Retry** resets eligible failed/cancelled work on the same assignee as a fresh attempt (the attempt counter never decreases, old attempt ids and results are invalidated) only when prerequisites are complete and no team/run/quality-gate condition blocks it; ineligible tasks are refused or skipped. The optional `request_id` makes message/stop/retry idempotent: the team keeps the newest 100 receipts, replays a matching request without a second mutation, and rejects a reused key with a different action or payload. The same captain-only controls are exposed as tools. The v2 **Team controls** for whole-team pause/resume/stop remain. See the [agent controls contract](./docs/agent-controls-contract.md).
- **Budgets, estimates and stall alerts.** Optional `budgets` set per-team defaults and per-member overrides for tokens (input, output, cache read and cache write combined), estimated cost, wall time, and soft/hard stall timers. The **Budgets & usage** view shows recorded telemetry against each configured limit. Cost is **only an estimate** from explicit `modelRates` you configure — never a vendor price lookup or billed amount; an unpriced lower bound is labelled incomplete, and no rates means no estimate. The governor evaluates in a background poll (default 2000 ms). At a hard limit or stall it records a stop *proposal/attempt* for the offending member only, sent through the existing guarded member stop path; it is not an immediate hard kill, and a stop attempt is not confirmation that the live run stopped. See the [resource governor contract](./docs/resource-governor-contract.md).
- **Opt-in Git worktrees and guarded integration.** `worktrees.enabled` defaults to `false`. When enabled, the scheduler can provision a dedicated Git worktree and plugin-owned branch for each selected member and run that child there; the captain and unselected members stay in the primary checkout. This is working-directory isolation, **not an OS sandbox**: linked worktrees share repository objects and refs, and a child process can still touch absolute paths. Checkpointing is explicit and only commits clean work on the member's owned branch; dirty work is never auto-committed or discarded. Integration is a two-step plan then explicit confirmation that fast-forwards or cleanly merges committed work into an existing, non-checked-out local branch ref only; conflicts, stale plans, checked-out targets and invalid targets refuse without partial changes. Nothing pushes, fetches, tags, publishes or resolves conflicts. Cleanup is explicit and refuses active members, dirty/unmerged work or ownership drift unless its documented `force` waiver applies; recovery never force-discards work. Only Windows with Node 24 and Git 2.54 was exercised. See the [runtime operations contract](./docs/runtime-operations-contract.md) and [worktree contract](./docs/worktree-isolation-contract.md).
- **Standard vs hardened security.** `security.mode` defaults to `standard`: legacy tool-policy behaviour, best-effort audit, no approval or sandbox request. Role presets and templates remain name filters, not confinement. In `hardened` mode the plugin must register host pre/post tool hooks (otherwise startup is refused). Coordination and read-only tools run without approval; shell, filesystem writes, network and unknown tools require a fresh per-call allow from the **host approval service**, fail closed if it is unavailable, and honor host deny/cancel. Composite code execution (`run_code`/`execute_tool`) is always denied before approval. If the host sandbox service is mounted the plugin asks for the configured member mode (`read-only`, `workspace-write` default, or `danger-full-access`); the UI reports the host's status and enforcement as available/unavailable/error and partial/full rather than claiming isolation. Approval/tool metadata is appended to a bounded, best-effort-redacted JSONL audit log; hardened mode refuses to run a risky tool if its pre-decision audit write is unavailable. See the [security contract](./docs/security-contract.md).
- **Durable recovery metadata and fencing.** `team.json` stays the authoritative state. A checksummed, derived `recovery-checkpoint.json` sidecar records only a compact projection: task/member frontier, mailbox ledger and event cursor — never prompts, outputs, findings, evidence, artifacts, credentials or fencing tokens. The existing explicit resume reconciles the sidecar and re-arms each eligible open member attempt once with the preserved attempt id and a fresh runtime epoch/fencing token; resumed member writes must carry that token, and forged, missing or superseded tokens are rejected. Completed/cancelled tasks stay untouched and there is no automatic resume or new checkpoint HTTP endpoint. This is crash-resilient metadata with at-least-once recovery hooks, not a distributed transaction or exactly-once execution; a crash between the two files can leave the sidecar stale until the next write or resume, and the sidecar never reconstructs team state. Identical duplicate reports can be deduplicated, but edited content under the same ids is a new message. See the [recovery contract](./docs/recovery-contract.md).

## Configuration

Works out of the box. Override defaults under `agent-teams` in your profile's `cordis.patch.yml`:

| Field | Default | Notes |
| --- | --- | --- |
| `stateDir` | `.agent-teams` | Team state directory under the workspace |
| `memberProvider` | `spawn` | Sub-agent runtime backend (`spawn` / `fork`), **not** the LLM provider |
| `memberModel` / `memberLlmProvider` | Captain's route | Optional default model override (and its LLM provider) for members |
| `memberMaxDepth` | `0` | Nested delegation levels per member; `>= 1` also requires host `subagent.maxDepth >= 2` |
| `maxMembers` | `8` | Maximum members per team |
| `maxConcurrentTasks` | `8` | Maximum tasks in `claimed`/`in_progress` per team; extra work stays pending. `0` = unlimited |
| `maxTaskRetries` | `2` | Automatic retries of the same task after a transient terminal member failure; `0` disables retries |
| `retryBaseDelayMs` / `retryMaxDelayMs` | `1000` / `30000` | Exponential backoff floor and per-retry cap for automatic retries (milliseconds) |
| `slashCommand` | `true` | Set `false` to disable `/agent-teams` and keep natural-language triggers only |
| `templateStorePath` | `$DSH_HOME/agent-teams/templates.json` | Optional shared custom-template store outside workspaces |
| `security` | `standard`, member sandbox mode `workspace-write` | Optional `{ mode: 'standard' \| 'hardened', memberSandbox: 'read-only' \| 'workspace-write' \| 'danger-full-access' }`; the sandbox mode is a request to the host, not a plugin-enforced boundary |
| `budgets` | unset (unlimited) | Optional `teamDefaults`, per-`members` overrides and explicit `modelRates` for token/cost/time/stall governance; `warningRatio` defaults to `0.8` |
| `worktrees` | `{ enabled: false }` | Optional Git worktree isolation for selected `members`; directory/branch isolation only, never an OS sandbox |
| `operations` | poll every `2000` ms | Optional operations overrides: `stateDir`, `budgets`, `worktrees`, `pollIntervalMs` (50 ms minimum) |

Transient member failures are retried automatically on the same task and member with persisted, bounded backoff; permanent failures and exhausted retry budgets stay `failed` for explicit reassignment. `team.json` is the authoritative checkpoint: restart keeps completed tasks and member records, the consumed retry budget, and any pending retry deadline; the restored team still starts paused and requires explicit resume/admission. In v0.3 the recovery sidecar and resume fencing add metadata reconciliation and write-back protection around that flow; they do not replace `team.json` or make tool effects exactly-once. See [reliability and checkpoints](./docs/usage.md) and the [recovery contract](./docs/recovery-contract.md) for codes, limits, and restart behavior.

Built-in role presets need no config: exact role `reviewer` is read-only (`read`/`glob`/`grep`), `tester` may inspect and run the native shell but gets no file-writing tools, and `coder` may read/edit files (`write`/`edit`/`apply_patch`) without a shell. An explicit `tool_policy` overrides the role; a `toolPolicies` entry with the same id overrides the built-in. Unknown roles are unchanged. These presets only filter which tools the model can see and call; they are **not an OS sandbox**, filesystem ACL, or command allowlist. A `tester` native shell can run arbitrary code and indirectly write files or access the network with the host process's permissions; `coder` file access is bounded only by what the host's tools enforce. See [Role tool presets](./docs/usage.md) for details.

For custom `toolPolicies`, `fallback`, `executionPrompt`, named multi-role `profiles`, and quality gates, see [docs/usage.md](./docs/usage.md).

## Limits

- One captain leads one active team at a time.
- State is file-backed inside one DSH process; concurrent processes editing the same team are not coordinated.
- The panel displays persisted disk state as-is; if a model finishes work without updating its task status, the captain reconciles via `agent_teams_status`.
- **v0.3 is experimental on the probed hosts.** Worktree isolation and the operations runtime were exercised only on Windows with Node 24 and Git 2.54; POSIX path/case behaviour, older Git without `merge-tree --write-tree`, other filesystems and a long-running live model session were not probed. Worktrees are not a sandbox; the host sandbox is filesystem-only (no network, process, syscall or credential isolation), and `danger-full-access` requests none.
- **Security evidence stops at the host seam.** The real-host probe mounted the extracted DSH `0.4.1-alpha.1` tools service with in-process approval/sandbox service stubs at the real approval seam. It did not exercise the installed desktop approval dialog, the “never” persistence choice, or a real OS confiner. Hosts without the required tool hooks cannot enforce hardened mode; older hosts remain on standard/fallback behaviour. See [v0.3 verification evidence](./docs/v0.3-verification-evidence.md).
- **Some safety features are best-effort, not guarantees.** Per-member idempotency receipts keep only the newest 100 per team, so a sufficiently late replay of an evicted request can execute again; corrupt receipts return an error. Hardened audit can lack a terminal approval outcome when the approval service throws or returns an unexpected outcome (the probe still blocked execution), pattern-based redaction is best-effort, and audit history is bounded/lossy. Template snapshot redaction and audit metadata are not a secret store or forensic log; recovery metadata is not a signature or access control.
- **Recovery is not exactly-once.** Fencing tokens protect member write-back after the plugin's explicit recovery path; a synthetic malformed state with two `in_progress` tasks for one member fences only the first, though the normal scheduler never creates that state. A crash between `team.json` and the sidecar can leave the sidecar stale until reconciliation; a team is never rebuilt from the sidecar, and external tool side effects cannot be undone.
- **UI evidence includes a real-host pass and separate fixtures.** The checked-in v0.3 browser reports exercised built client modules in system Chrome against mocked hosts/backends. Separately, independent verification installed the repaired rc.2 archive into an isolated real DSH `0.4.1-alpha.1` profile and drove the shipped template GUI in authenticated system Chrome: create/edit/duplicate/delete and reload persistence, **Use draft**, snapshot saving, approval/guard responses and a 390px layout all worked. That was Chrome against the installed host and actual bundle, not pixel inspection of the Electron window, and the GUI pass stopped at a staged draft without a live-model turn. AI template save/list/get/create ran on real harness tools with only the LLM adapter mocked. Configured budget-stall, guarded Git integration and hardened approval-dialog journeys were not repeated interactively on that host. The real-host security probe is separate from both the fixtures and that GUI pass. The later patches were not installed-GUI dogfooded: the v0.3.1 patch canonicalizes workspace identity on control, resume and scheduler paths; v0.3.2 additionally serializes Git worktree administration per repository within the Node process to close an intermittent Windows concurrency race. rc.2 and the earlier fixture/seam runs remain supporting baseline evidence, not installed-host certification of the corrected v0.3.2 runtime.

## Documentation & development

| Guide | Covers |
| --- | --- |
| [Usage guide](./docs/usage.md) | Architecture, 23 tools, state machine, template library, per-member controls, budgets/worktrees/security, recovery, role presets, reliability, `toolPolicies`, named `profiles`, Web UI, and quality gates |
| [v0.3 verification evidence](./docs/v0.3-verification-evidence.md) | Local and independent gates, real-host GUI and AI template flows, security probe, browser fixtures, packaging checksums, and known v0.3 limits |
| [Maintenance & release](./docs/maintenance-workflow.md) | Fork CI, artifacts, compatibility policy, and older hosts |
| [Verification guide](./docs/verification-guide.md) | Offline, composition, real e2e, and GUI verification |
| [Plugin development & Skill](./docs/developing-dsh-plugins.md) | DSH plugin guide; the upstream skill can be installed with `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` |

```sh
pnpm install && pnpm build && pnpm verify
```

`pnpm verify` includes `pnpm verify:v03`, which runs the twelve shipped v0.3 suites (security, recovery, templates, agent controls and their integration, resource governor, worktrees, runtime operations, and three UI-rendering suites). `pnpm verify:coverage` auto-discovers them too. Browser screenshot reports under `docs/*-verification/` are separate fixture evidence and are not regenerated by `pnpm verify`; the final real-host GUI dogfood pass was also a separate check, not a gate step.

## License

This project uses the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE). It grants no rights to Anthropic or other parties defined in Section 2. Independent developers may choose their own tools for their own non-Anthropic purposes.

The [original MIT notice](./LICENSE-MIT) applies to material previously released under MIT through commit `1a75e07`. Third-party material retains its own license.