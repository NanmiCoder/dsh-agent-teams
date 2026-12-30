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

## Fork build: DSH 0.4.1 + restored launchers

This is the `trung1560x2/dsh-agent-teams` fork. Its unpublished build (currently version **0.2.0**) restores the global **Teams** sidebar entry and the **AgentTeams** composer button, and adds DSH `0.4.1-alpha.1` compatibility on top of the 0.4 workspace-root fixes from upstream PR #414. The v2 updates also add editable draft-only starter templates, per-member console observability with team-wide Pause/Resume/Stop controls, role-based tool presets, and bounded retries, concurrency limits, and checkpoint recovery. **0.2.0 is not published to npm**; npm specs and the Plugins **Refresh** action point to upstream releases, not this fork build. See [FORK_NOTES.md](./FORK_NOTES.md) for fork changes, verification evidence, and limits, and the [v0.2.0 release notes](./release-notes/v0.2.0.md) for usage and upgrade details. The fork's **Fork CI** is configured to build, verify, and upload artifacts only — it never publishes to npm or creates releases. Hosted GitHub Actions results are not part of this package's verification evidence; the reproducible handoff is the locally verified package described under [local installation](#install-this-fork-build).

## One prompt, a coordinated team

`dsh-agent-teams` turns your current DeepSeek Harness session into a captain that splits a goal into dependent tasks, assigns specialized sub-agents, and coordinates them into one consolidated result.

Compared with built-in sub-agents, it adds:

- **Plan before running** — drafts the roster and task dependency graph first; nothing spawns until you click **Approve & Run**.
- **Dependency scheduling & direct mailbox** — ready tasks dispatch automatically once prerequisites finish, and teammates message each other directly without captain relays.
- **Mixed models & live workspace UI** — assign different providers/models per role and track members, task dependencies, and completed archives in a native tab.

## Install this fork build

The fork build is distributed as a `.tgz` package or from the fork Git source, **not through npm**. Local package version **0.2.0** is unpublished; do not try to install the fork with an npm spec or the Plugins **Refresh** action. The fork's local verification targets DSH `0.4.1-alpha.1` (preview); see [FORK_NOTES.md](./FORK_NOTES.md) for evidence and limits.

### From a Fork CI artifact or local package

1. After a maintainer pushes this workflow and a **Fork CI** run succeeds, open [the fork's Actions page](https://github.com/trung1560x2/dsh-agent-teams/actions), download the `dsh-agent-teams-fork-<commit-sha>` artifact zip from that run, and extract `dsh-agent-teams-fork.tgz` with its `.sha256` file (artifact retained for 14 days). The v0.2.0 handoff package was verified locally and does not depend on a hosted run. Alternatively, build locally from the fork checkout:

   ```sh
   pnpm install --frozen-lockfile
   pnpm build
   pnpm pack
   ```

2. Verify CI artifacts and note the generated `.tgz` path as described in [the artifact instructions](./FORK_NOTES.md#ci-and-release-artifacts).
3. In DSH Desktop, open **Plugins**, remove any previously installed upstream `dsh-agent-teams` entry if present, then use **Add plugin** to choose the `.tgz`. Do not use an extracted CLI against the `desktop` profile. Reload the page or restart the app if the launcher is not visible; existing teams remain in their workspace `.agent-teams` state.

### From the fork Git source

If your DSH version accepts Git sources in **Plugins → Add plugin**, you can give it the fork URL `https://github.com/trung1560x2/dsh-agent-teams` once the commit you want is present on the fork remote. Git support depends on the host version; a Git install follows the fork branch rather than a verified archive, is not pinned to a release, and does not get DSH's built-in online update button. Prefer a verified `.tgz` for a reproducible fork build.

### Upstream npm package (not this fork)

The original NanmiCoder project independently publishes its own [upstream npm package](https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams). Installing that package gives upstream code, not this fork's v2 changes. Upstream host requirements and install commands are documented in the [upstream README](https://github.com/NanmiCoder/dsh-agent-teams#readme) and releases.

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

## Using the v2 features

- **Draft from a template.** Open **Templates** from the composer toolbar, or choose **Draft from a template** in the Team console header or its ready-empty state. Pick **Research & synthesis** (3 agents), **Build + code review** (4), or **Testing & QA** (4); edit the goal, roles, and tasks and add or remove roles (1–8). **Insert into composer** replaces the current draft with an editable `/agent-teams ` request. It does not send or create anything: review it, send it yourself, and approve the staged plan the captain proposes. See the [usage guide](./docs/usage.md).
- **Inspect a member.** The console roster and member inspector show host-reported live status (working, auto-retrying, idle, paused, stopped, and other lifecycle states), the effective model route and reasoning effort when reported, recorded LLM plus tool time from host telemetry (not wall-clock uptime), and the latest error, redacted before display.
- **Control the team.** The member inspector's **Team controls** act on the whole team: **Pause team**, **Resume** (labeled **Retry resume** after a partial recovery), and **Stop team…**. Unavailable actions stay disabled with a reason. Stop requires a second confirmation and reports how many unfinished tasks and working members it affects; completed results are kept. The host exposes no per-member cancel or retry endpoint.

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

Transient member failures are retried automatically on the same task and member with persisted, bounded backoff; permanent failures and exhausted budgets stay `failed` for explicit reassignment. `team.json` is the recovery checkpoint: restart keeps completed tasks and member records, the consumed retry budget, and any pending retry deadline; the restored team still starts paused and requires explicit resume/admission. See [reliability and checkpoints](./docs/usage.md) for codes, limits, and restart behavior.

Built-in role presets need no config: exact role `reviewer` is read-only (`read`/`glob`/`grep`), `tester` may inspect and run the native shell but gets no file-writing tools, and `coder` may read/edit files (`write`/`edit`/`apply_patch`) without a shell. An explicit `tool_policy` overrides the role; a `toolPolicies` entry with the same id overrides the built-in. Unknown roles are unchanged. These presets only filter which tools the model can see and call; they are **not an OS sandbox**, filesystem ACL, or command allowlist. A `tester` native shell can run arbitrary code and indirectly write files or access the network with the host process's permissions; `coder` file access is bounded only by what the host's tools enforce. See [Role tool presets](./docs/usage.md) for details.

For custom `toolPolicies`, `fallback`, `executionPrompt`, named multi-role `profiles`, and quality gates, see [docs/usage.md](./docs/usage.md).

## Limits

- One captain leads one active team at a time.
- State is file-backed inside one DSH process; concurrent processes editing the same team are not coordinated.
- The panel displays persisted disk state as-is; if a model finishes work without updating its task status, the captain reconciles via `agent_teams_status`.

## Documentation & development

| Guide | Covers |
| --- | --- |
| [Usage guide](./docs/usage.md) | Architecture, 14 tools, state machine, templates, role presets, reliability, `toolPolicies`, named `profiles`, Web UI, and quality gates |
| [Maintenance & release](./docs/maintenance-workflow.md) | Fork CI, artifacts, compatibility policy, and older hosts |
| [Verification guide](./docs/verification-guide.md) | Offline, composition, real e2e, and GUI verification |
| [Plugin development & Skill](./docs/developing-dsh-plugins.md) | DSH plugin guide; the upstream skill can be installed with `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` |

```sh
pnpm install && pnpm build && pnpm verify
```

## License

This project uses the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE). It grants no rights to Anthropic or other parties defined in Section 2. Independent developers may choose their own tools for their own non-Anthropic purposes.

The [original MIT notice](./LICENSE-MIT) applies to material previously released under MIT through commit `1a75e07`. Third-party material retains its own license.
