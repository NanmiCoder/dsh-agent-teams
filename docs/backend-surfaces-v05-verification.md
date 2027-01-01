# Backend surfaces A — verification record

Date: 2027-01-01 (Asia/Saigon). Repository: `E:\Projeccctt\dsh-agent-teams`, branch `fix/dsh-0.4.1-support`. All commands below were run from the repository root after the final source edit and documentation write. Nothing was committed, pushed, tagged or published by this task.

| Check | Command | Exit | Result |
| --- | --- | --- | --- |
| Typecheck (server + client projects) | `npm run typecheck` | 0 | no diagnostics. |
| Full build (clean, both tsc projects, tsdown bundle, git artifact stamp) | `npm run build` | 0 | emitted `lib/` backend JS/declarations and client bundle; stamp regenerated. |
| Primary regression batch | `node --test --test-reporter=spec scripts/backend-surfaces.test.mjs scripts/capabilities.test.mjs scripts/role-tool-policies.test.mjs scripts/tool-policies.test.mjs scripts/team-lifecycle.test.mjs scripts/shared-workspace.test.mjs scripts/team-reports.test.mjs scripts/templates-v2.test.mjs scripts/runtime-control.test.mjs scripts/integration-insights-routes.test.mjs` | 0 | tests 145, pass 145, fail 0 (~11.7 s). Includes the four new backend-surfaces tests. |
| Harness/member/plugin regression batch | `node --test --test-reporter=spec scripts/control-center-runtime.test.mjs scripts/member-spawn-recovery.test.mjs scripts/member-delegation-depth.test.mjs scripts/agent-controls-integration.test.mjs scripts/harness-runtime-platform.test.mjs scripts/harness-validation.test.mjs scripts/plugin-meta.test.mjs scripts/release-metadata.test.mjs scripts/http-body.test.mjs scripts/active-route-reporting.test.mjs` | 0 | tests 62, pass 62, fail 0 (~1.7 s). |

## What the new suite covers

`scripts/backend-surfaces.test.mjs` (4 tests): template v2 HTTP adapter (preview, dry-run, revisions, diff, rollback, export/import, redaction, immutable refusal, variables to instantiate); recorded report adapters (digest, formats, PDF descriptor, actual/estimate usage filtering, compare, scorecards, bounds/errors); global recorded search (live/archived, tasks/messages/errors, redaction, pagination, truncation, symlink refusal, owner scoping); installed plugin on a real Cordis `Context` with synthetic host services and a loopback HTTP server (route registration behind `authenticatedWebRoutes`, `auth:required` on every registered route, 401/403/503, owner/foreign session boundaries, lifecycle/shared/report/search/template requests, all 13 new tools executed and foreign-captain tool calls refused).

Existing suites re-run green: lifecycle core/routes, shared workspace core/routes, report engine, templates v2 engine, capabilities, tool policies, role policies, runtime control, integration insights routes, control center runtime, member spawn/delegation, agent controls integration, harness runtime platform, harness validation, plugin metadata, release metadata, HTTP body and active-route reporting.

## Evidence boundary

- The mounted-plugin test runs the real plugin entrypoint on a real Cordis runtime with real files in an isolated temporary workspace and a real loopback HTTP socket. The host agent/LLM/subagent/workspace/connection/web-server services in that test are synthetic doubles: no model provider was called and no desktop UI was driven.
- Lifecycle, shared-workspace and report engine tests use synthetic fixtures, injected clocks and, for failure/recovery cases, injected I/O failures. Ground-truth OS/desktop/provider evidence for this task is limited to the build, the test processes, temporary filesystem state and loopback requests above.
- No PDF binary is produced; report formats carry an explicit `producedByEngine:false` descriptor. No real usage actuals are fabricated: the adapter only classifies entries the ledger marks with actual provenance.

## Recorded artifact SHA-256 (at completion)

| Artifact | SHA-256 |
| --- | --- |
| `src/index.ts` | `4a2758db4c5515a0b5f24ee6b93fd929566199df07e9435b76ceabbd59ba6a87` |
| `src/tools.ts` | `60635461c8ffc1b4b9afbfbda43144993246a1260ff561e6beb31151f11d52ff` |
| `src/tool-names.ts` | `d9f7e0dd59aa24a68aa1c159e723a67939d9724e9be02602bb836aeee3885447` |
| `src/template-routes.ts` | `e87869031e736e7c536ab894fc18c99985f713a715343113785378dfd1034a6d` |
| `src/surface-tools.ts` | `b0cff81f6fddd3352a7c4cb012e3b87543f4061ab77e7a4e61f402cbc4922436` |
| `src/report-runtime.ts` | `ce8a7aa12241efceea11f2d0799e65f8868f80513c9826ea3b3621590a4e1f70` |
| `src/report-routes.ts` | `7049a0efb339c016b9098c5e58cdc553f058b1523c69d62e55a3252504264565` |
| `src/global-search.ts` | `5da8c496645b4330504369535247734a13ee8a953349cbac5b62fbedfb2bf656` |
| `src/search-routes.ts` | `4b905ebd31fe558751ef377d618e9dc45954bc1c6f907dc413acd3f6afa69128` |
| `lib/index.js` | `5982a8aff42712d0770763b6f71190e3ef98d1fedf670ec8bac6e4f9bdcd86e7` |
| `lib/tools.js` | `54554dd1fdc1ecf089e0a57c3755e993d9d4be861bac81fb4632f6677435161a` |
| `lib/tool-names.js` | `887979b6d3f4340907f7c25fb38821d6907520cbe3a6ebba5d84cdc2d6f791b0` |
| `lib/template-routes.js` | `389e4c1d346071493a5ca72f8c9d715a75683272f56069663db0cea645037bfc` |
| `lib/surface-tools.js` | `5dc2e074fc34f8a1fc091597b07c85d64ce9b819107da4796b79ebabe2991fd9` |
| `lib/report-runtime.js` | `4ed28920cacba5c0362bca37bc1afe986a76b8caa9dbebfd8925d5019584e7cc` |
| `lib/report-routes.js` | `db668dac53c190e4cc4c0d58a9f1862588e58ef8bcf11e74b9af9564d0effcc1` |
| `lib/global-search.js` | `dcdf7a77c18180d1fc44d488ea930c9d41d6bf224bbcb17bbf522df66ddf8597` |
| `lib/search-routes.js` | `a292a72bc9d1f1fa624b843f738ec5da851e93b4bd3b17f0ab1cb6bdbff0d8dd` |
| `scripts/backend-surfaces.test.mjs` | `ad4d52391b78e94774eab95170b1b7af6a1c2e90f9fb77ea70a7c871d2acfcba` |
| `docs/backend-surfaces-contract.md` | `de48a4f4eed548c39a40628452da1b31e5487dccd53016e3cc06d312d66b3bf7` |

Other `lib/` files and `lib/git-artifact-stamp.json` were regenerated by the full build from the combined working tree, which also contains other teammates' in-progress v0.5.0 modules. This record attributes only the files in the t9 integration scope above; it makes no commit.
