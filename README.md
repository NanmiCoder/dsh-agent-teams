<p align="right">
  <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
</p>

<p align="center">
  <img src="./assets/readme/hero.png" width="100%" alt="dsh-agent-teams turns one DeepSeek Harness session into a coordinated multi-agent team">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@nanmicoder/dsh-agent-teams"><img src="https://img.shields.io/npm/v/@nanmicoder/dsh-agent-teams?style=flat-square&amp;color=5B4CF0" alt="npm version"></a>
  <a href="https://dshfind.com/en/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://img.shields.io/badge/recommended%20by-dshfind-FFD700?style=flat-square" alt="Recommended by dshfind"></a>
  <a href="https://dshfind.com/en/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?lang=en" alt="dshfind score"></a>
  <a href="https://dshfind.com/en/plugins/NanmiCoder/dsh-agent-teams?ref=badge"><img src="https://dshfind.com/api/badge/NanmiCoder/dsh-agent-teams?metric=downloads&amp;lang=en" alt="dshfind downloads"></a>
  <a href="https://atomgit.com/NanmiCoder/dsh-agent-teams"><img src="https://atomgit.com/NanmiCoder/dsh-agent-teams/star/new_badge.svg" alt="AtomGit"></a>
</p>

## One prompt, a coordinated team

`dsh-agent-teams` turns your current DeepSeek Harness session into a captain that splits a goal into dependent tasks, assigns specialized sub-agents, and coordinates them into one consolidated result.

Compared with built-in sub-agents, it adds:

- **Plan before running** — drafts the roster and task dependency graph first; nothing spawns until you click **Approve & Run**.
- **Dependency scheduling & direct mailbox** — ready tasks dispatch automatically once prerequisites finish, and teammates message each other directly without captain relays.
- **Mixed models & live workspace UI** — assign different providers/models per role and track members, task dependencies, and completed archives in a native tab.

## Install

Requires DeepSeek Harness `>= 0.1.2-alpha.2` (recommended: **`0.2.2-rc.5`**). See the [tested host matrix](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/compatibility.json) and [latest release notes](https://github.com/NanmiCoder/dsh-agent-teams/releases/latest).

### Desktop app

Open **Plugins → Add plugin**, enter the pinned npm spec below (**recommended** — enables DSH's built-in **check for updates & one-click online upgrade** in Plugins), click **Enable now**, and restart if prompted:

```text
@nanmicoder/dsh-agent-teams@0.1.34
```

Already installed from npm? Click **Refresh** in **Plugins** and select **0.1.34** to upgrade in place.

> [!IMPORTANT]
> - Always include the exact version (`@0.1.34`) on a fresh npm install: Desktop's pnpm 11 enforces a 24-hour release-age policy, so unpinned names resolve to the previous release on day one. Desktop manages its bundled Harness independently of the global CLI.
> - To try the latest Git commit directly (or if npm is unreachable), you can paste `https://github.com/NanmiCoder/dsh-agent-teams` instead — note that unpinned Git installs do **not** get DSH's built-in online update button (if you previously installed via GitHub URL, uninstall and reinstall with the pinned npm spec above to enable future one-click updates).

### CLI / Web

```sh
# 1. Install DeepSeek Harness (skip if already installed)
npm install --global @deepseek-ai/dsh@0.2.2-rc.5

# 2. Add AgentTeams to your profile (replace `web` with your active profile)
dsh plugin --profile web add --save-exact @nanmicoder/dsh-agent-teams@0.1.34
# Or install directly from GitHub:
# dsh plugin --profile web add github:NanmiCoder/dsh-agent-teams
```

**Restart that profile's Harness process and refresh the browser after installing or upgrading.** If a registry mirror has not synced yet, append `--registry=https://registry.npmjs.org`. For source builds, Alpha testing, or `0.1.0-*` / `0.1.1-*` hosts, see the [maintenance guide](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/maintenance-workflow.md).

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

## Configuration

Works out of the box. Override defaults under `agent-teams` in your profile's `cordis.patch.yml`:

| Field | Default | Notes |
| --- | --- | --- |
| `stateDir` | `.agent-teams` | Team state directory under the workspace |
| `memberProvider` | `spawn` | Sub-agent runtime backend (`spawn` / `fork`), **not** the LLM provider |
| `memberModel` / `memberLlmProvider` | Captain's route | Optional default model override (and its LLM provider) for members |
| `memberMaxDepth` | `0` | Nested delegation levels per member; `>= 1` also requires host `subagent.maxDepth >= 2` |
| `maxMembers` | `8` | Maximum members per team |
| `slashCommand` | `true` | Set `false` to disable `/agent-teams` and keep natural-language triggers only |

For `toolPolicies`, `fallback`, `executionPrompt`, named multi-role `profiles`, and quality gates, see [docs/usage.md](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/usage.md).

## Limits

- One captain leads one active team at a time.
- State is file-backed inside one DSH process; concurrent processes editing the same team are not coordinated.
- The panel displays persisted disk state as-is; if a model finishes work without updating its task status, the captain reconciles via `agent_teams_status`.
- A member's `role` string is a label, not a skill: expertise comes from the base model, the task contract, and the execution prompt — see the role contract library below.

## Role contract library

[`roles/`](roles/README.md) ships reusable role contracts (reviewer,
security-reviewer, requirements-analyst, implementer, performance-engineer,
integration-engineer) as drop-in `executionPrompt` bodies. A contract turns a
labeled role into a bounded one: responsibilities, inputs, output format,
prohibitions, and verification steps. Paste one into
`agent_teams_add_member`'s `executionPrompt` (or a staged plan row), and pair
reviewers with a different model than implementers to avoid same-source blind
spots. Quality gates stay opt-in and orthogonal — a role contract complements
[docs/quality-gates.md](docs/quality-gates.md), it does not replace them.

## Documentation & development

| Guide | Covers |
| --- | --- |
| [Usage guide](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/usage.md) | Architecture, 14 tools, state machine, `toolPolicies`, named `profiles`, Web UI, and quality gates |
| [Maintenance & release](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/maintenance-workflow.md) | Source installation, Alpha testing, compatibility policy, and older hosts |
| [Verification guide](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/verification-guide.md) | Offline, composition, real e2e, and GUI verification |
| [Plugin development & Skill](https://github.com/NanmiCoder/dsh-agent-teams/blob/main/docs/developing-dsh-plugins.md) | DSH plugin guide; install the skill with `npx skills add NanmiCoder/dsh-agent-teams --skill dsh-plugin-development` |

```sh
pnpm install && pnpm build && pnpm verify
```

## License

This project uses the [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE). It grants no rights to Anthropic or other parties defined in Section 2. Independent developers may choose their own tools for their own non-Anthropic purposes.

The [original MIT notice](./LICENSE-MIT) applies to material previously released under MIT through commit `1a75e07`. Third-party material retains its own license.
