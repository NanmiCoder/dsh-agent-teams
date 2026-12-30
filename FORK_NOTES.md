# Fork notes — trung1560x2/dsh-agent-teams

Local package version: **0.1.35** (not published to npm).

## Base

- Fork of [NanmiCoder/dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams) at `main` commit `770f87b`.
- Fast-forwarded with upstream PR #414 (tip `116a5e3`): workspace state-root resolution for DSH 0.4, request-finish fallback bridge, and arity-aware model selection installation.

## Fork changes

- Added DSH `0.4.1-alpha.1` to `compatibility.json` as a tested preview host. `recommendedHost` is unchanged.
- Restored the global **Teams** sidebar launcher and the **AgentTeams** composer toggle from 0.1.33. The console is reachable at any time, including sessions without an existing team.
- Kept the right-sidebar workspace, member transcripts, slash command, cost notice, and `/agent-teams ` prompt insertion.
- Updated README version pins to the local package version and added client migration assertions that protect both restored launchers.
- Rebuilt the main and browser-client artifacts and packed `nanmicoder-dsh-agent-teams-0.1.35.tgz`.

## Verification

- `pnpm build` passed.
- `scripts/client-harness-migration.test.mjs` passed, including assertions for `sidebar.panellist` (`agent-teams-console`) and `conversation.input.left` (`agent-teams-toggle`).
- Targeted checks passed: `verify:workspace-environment`, `verify:web-routes`, `verify:release`, `verify:plugin-meta`, `verify:readme`, `verify:git-artifact`; `harness-compat-tdd.mjs` passed 26/26.
- Isolated DSH 0.4.1-alpha.1 web GUI (real host with this built bundle): **Teams** button opened the console with team state; the **AgentTeams** composer toggle showed its cost notice and inserted `/agent-teams `; zero console errors on a fresh page.
- Isolated DSH 0.4.1-alpha.1 headless runtime lifecycle fixture passed with the native tool registry: captain created a team, added a worker, created a task, messaged the worker, and the separate worker session claimed and completed the task. The default PTC fixture path was not adapted, and the full `pnpm verify` chain was not run.
- Installed the packed tarball in the packaged DSH 0.4.1-alpha.1 desktop profile; the plugin manager reported `application: "applied"`, AgentTeams tools loaded, and installed files matched the packed artifact.

## Install this build

1. From the repository root, run `pnpm install --frozen-lockfile && pnpm build && pnpm pack`.
2. In DSH Desktop, open **Plugins**, remove the existing `@nanmicoder/dsh-agent-teams` entry if present, then add the generated `.tgz` file through the plugin manager. The desktop profile is managed by the app, so do not use an extracted CLI against the `desktop` profile.
3. Reload the page or restart the app if the launcher is not visible. Existing teams remain in their workspace `.agent-teams` state.
