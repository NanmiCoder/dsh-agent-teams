# AgentTeams v0.5.0 — headless CLI verification (t13)

Date: 2027-01-02 (Asia/Saigon). Repository: `E:\Projeccctt\dsh-agent-teams`, branch `fix/dsh-0.4.1-support`, baseline `025fc3a`. Worktree was shared with concurrently running tasks; only the files listed below are this task's deliverables.

## What was delivered

- Real executable package bin `dsh-agent-teams` → `lib/cli.js`, plus `pnpm verify:cli`. `package.json` differs from baseline only in `bin` and `scripts['verify:cli']`; version remains `0.4.2`.
- CLI core/runner (`src/cli.ts`), lifecycle/approval/queue handlers (`src/cli-commands.ts`), schedule handlers (`src/cli-schedule.ts`), report/template/worker handlers (`src/cli-admin.ts`), and bounded executor (`src/cli-executor.ts`). Generated `lib/cli*.js` and `lib/types/cli*.d.ts` are build outputs.
- `scripts/cli.test.mjs`: 11 real child-process tests. Each launches `lib/cli.js` with Node against a temporary workspace and the real durable SQLite automation store. Coverage: bin/help/version/usage/exit envelopes; real DAG `exec` steps and NDJSON; credential references and redaction in output/errors/durable state, literal-env rejection before persistence; approval wait/exit 3, stale revision refusal, explicit approve then worker execution; stage/start/pause/resume/cancel, queue list/reorder, stale revision conflict; schedule save/list/fire/disable/enable/delete, due materialization; report export json/view/markdown/export to stdout/files, read-only; template list/export/import, custom ids, stdin, conflict/rename/skip/immutable rules; run timeout and external cancel of a live child; documented quick-start example.
- `scripts/cli-headless-smoke.mjs`: self-asserting real-host `dsh.headless` smoke using installed `@deepseek-ai/dsh` CLI + Loader, temporary real `headless` profile, deterministic repository fixture model, real AgentTeams CLI process and durable SQLite run.
- `docs/cli.md`: entry points, Windows/Linux quick start, CI recipe, exit codes/NDJSON result contract, commands/flags, approvals, shared-scheduler and signal limits, bounded actions, credential handling, and evidence boundaries.

## Final verification (all commands run from repository root)

| Command | Exit | Evidence |
| --- | --- | --- |
| `pnpm typecheck` | 0 | [`final-typecheck.log`](final-typecheck.log) — both server and client TypeScript configs. Earlier transient failure in concurrent client supervision files cleared before final verification. |
| `pnpm build` | 0 | [`final-build.log`](final-build.log) — clean build, server/client tsc, tsdown client bundle, git artifacts. tsdown's CommonJS recommendation was a warning only. |
| `pnpm verify:cli` (after final build) | 0 | [`final-verify.log`](final-verify.log) — `node --test scripts/cli.test.mjs && node scripts/cli-headless-smoke.mjs`: tests 11, pass 11, fail 0, skipped 0. |

Fresh-build verification result: `tests 11`, `pass 11`, `fail 0`, `skipped 0`, duration `33514.8569ms`; smoke passed with DSH `0.2.1-rc.2`, run `run_98752212-6046-4ce7-b020-b3fe0288ab68`, status `completed`, step status `completed`, profile `headless`, stdout `HARNESS_PRODUCT_TURN_OK`, trace events 9.

Host: Windows, Node `v24.24.0`. Verified `exec` children are real host processes (including a live child aborted on timeout/cancel). Verified `dsh.headless` child is the actually installed DSH CLI + Loader with a real temporary profile and plugin bundle loading. **The LLM adapter in that smoke is the deterministic `runtime-lab` fixture, not a live provider/model; no paid model call or real provider credential is claimed.**

## SHA-256 of final deliverables

| File (workspace-relative) | SHA-256 |
| --- | --- |
| `src/cli.ts` | `739AA5A1DA2B291F7209F4B1AC9921AEFF2F4E63062D4795A51921A4D28CBA36` |
| `src/cli-commands.ts` | `3C8879DE67E2E994FC66BA1DA14A53A1C52D5E6B4108929EB4BC0714AEE99BE3` |
| `src/cli-schedule.ts` | `3DDD755B03EE9E7C305A60A9FE96DF00C112BF195EE6D33F9FFDF14E803EE976` |
| `src/cli-admin.ts` | `8B45E4224E7E94853D27E71B1D09E469BE509F16FAFD91DDC44F72D71A8AD324` |
| `src/cli-executor.ts` | `B26106ECCDF2989E56AB37675BB3488004283719E08DCF0BEA90C2FF82EFF4AD` |
| `scripts/cli.test.mjs` | `4A081574765980F42A297A0699133A9B2CB2FC6BC6BCB33D4CBD6582B247291B` |
| `scripts/cli-headless-smoke.mjs` | `7FB933CCC07AB4C31794479995310A22CF219F3F567AC59B7771F0BE023F7C49` |
| `docs/cli.md` | `D613EC1C0E3965B758942AD35925E0B902CAA5BB6DCA9EB6DD74E6AECC06E786` |
| `package.json` | `323DFC3BE358415C1CBC7B239FD9F4D12C8DEDE8AF50D9DE2D173A95C5F81D0E` |
| `lib/cli.js` (fresh build output) | `0364C6C00F16C405BD4178A71273F691047799E589BFEF4A70E8F3AC102F0AE3` |
| `docs/cli-v05-verification/final-verify.log` | `5FAA9828A5560C7E581825423FB5AC5C401FBF02F33CD529A76B396F1949BCFC` |
| `docs/cli-v05-verification/final-typecheck.log` | `4F5827B2381347B779EA47145BC4309ADE9E42CF70E9E37B957D8E3C18CA4980` |
| `docs/cli-v05-verification/final-build.log` | `282E30152D05E46C916E174C5653E43874473074EFF0F1217A0D05C6414F35A8` |

## Residual limits

- The CLI is local automation, not a hosted daemon or webhook receiver. `worker --follow` must be supervised externally. GitHub triggers can be stored in the engine but this CLI has no GitHub event ingestion endpoint.
- Only `exec` and `dsh.headless` actions are built in. Report `--format export` contains a PDF descriptor, not rendered PDF bytes.
- `run` uses the shared scheduler and may advance other queued/running runs in the same state root; events identify actual run ids. Use isolated state roots for independent jobs.
- Timeout aborts in-flight work via the runner's signal; it is not a durable `cancel` mutation and the final durable state follows engine attempt policy. External cancel aborts a currently executing target child, but cannot undo a side effect already completed or guarantee exactly-once effects.
- Linux invocation examples are documented; only the Windows host was exercised here. `dsh.headless` live-provider behavior depends on a separately configured working DSH profile and was not exercised against a real provider in t13.
- No commit, push, tag, release, npm publication, or normal desktop profile installation was performed in t13.
