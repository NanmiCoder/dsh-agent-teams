# Direct human supervision: t10 verification evidence

This directory contains captures from verification of task t10 on 2027-01-01 (Asia/Saigon). The behavior and limits are specified in [docs/human-supervision-contract.md](../human-supervision-contract.md). Tests used fresh temporary state only; no production team, desktop profile or external service was modified. No commits, tags or publishing were performed.

## Captured commands and observed results

| Capture | Command | Exit | Observed result |
| --- | --- | --- | --- |
| environment.txt | recorded host/tool versions | n/a | Windows 11 Pro x64, Node v24.24.0, pnpm 10.6.0, Git 2.54.0.windows.1; baseline HEAD 025fc3ae2b53fa2b3a3835b97cac32d50cc8bbc9 |
| build.log | pnpm build (whole workspace) redirected through cmd.exe | 0 | server and client TypeScript, tsdown client bundle, git-artifacts stamping completed |
| tests-supervision.log | node --test scripts/human-supervision.test.mjs scripts/human-supervision-runtime.test.mjs scripts/human-supervision-resilience.test.mjs | 0 | 18 tests, 18 pass, 0 fail; duration_ms 978.5038 in this capture |
| tests-adjacent.log | node --test scripts/runtime-control.test.mjs scripts/backend-surfaces.test.mjs | 0 | 22 tests, 22 pass, 0 fail; duration_ms 1390.4827 in this capture |

The logs are complete stdout/stderr from Node's test runner. PowerShell 5 may display Node's UTF-8 check marks as mojibake; read them as UTF-8. The final captured supervision run contains all 18 tests including the added running-member steering regression. Each log was written only after the final source edit and final full build.

## What the 18 supervision tests establish

- **Pure module, 8 tests, real temporary team.json on local disk.** Durable member pause/CAS/idempotent replay; running/partial runtime readmission rules; adding/editing/deleting live tasks with self/cycle/unknown-dependency checks, terminal protection and active-task restrictions; explicit review acceptance releasing downstream tasks; rework archives and invalidates an old attempt; result edits archive prior text and return the gate to pending; reassign/revoke fence old capabilities, carry progress, clear stale errors and exclude draining members; corrupt/halted/staged behavior.
- **Installed plugin and actual HTTP socket, 5 tests.** A real Cordis context installs the plugin and a real HTTP server listens on loopback; requests are made with real fetch and a fake admitted peer. The fake host gate rejects unauthenticated traffic; the handler rejects non-owner principals and aborted admissions. Verified structured state read, revision/CAS and replay, method/content-type/field/query validation, captain-only tool registration and action execution. With host agent/session doubles, the runtime delivers a mid-run human message to the running assigned member as a single `steer` handoff with no cancel, no pause/revision bump, unchanged runtime control and attempt ID, durable delivered mail, metadata-only audit and idempotent replay without redelivery. The same doubles verify cancel exactly once for pause and live reassign, queued mail while supervision-paused, downstream review gating, human edits/rework/acceptance and reassign/revoke handoff. The recording manager is synthetic; no real model received the steer and native DSH token steering timing is not claimed. With the real scheduler installed over a host double, pausing alice leaves bob running, suppresses alice dispatch and held-mail delivery, then resume explicitly wakes alice and releases the mail and task. These tests are installed-runtime integration evidence, not a real DSH desktop/GUI session.
- **Concurrency and process loss, 5 tests.** Real withTeamLock serializes the same team and not another; 12 simultaneous CAS edits yield exactly one revision winner and no lost update; simultaneous retries of one request ID commit once and replay the receipt. A real child Node process persists a pause intent and is killed with SIGKILL; a fresh parent reads the durable paused record, completes the stored receipt, resumes it, and a replay of the original pause request does not undo resume or repeat side effects. A truncated team record fails closed and remains byte-for-byte intact after the failed mutation.

## Defect corrected during integration

The installed runtime had a pause cancel hook but did not explicitly cancel a running old assignee during reassign/revoke. The adapter now locates that live previous member and calls `cancel({kind:'user'}, {keepInbox:true})` before draining the member and finalizing the handoff. The handoff runtime test asserts one cancel for the live reassignment, none for an idempotent replay, and that the old attempt capability was invalidated; the adjacent runtime-control and backend-surface suites pass after the change.

## Honest evidence boundaries

- The OS, Node runtime, TypeScript compiler, test runner, loopback HTTP socket, temporary filesystem and SIGKILLed child process are real. DSH session/agent models are deterministic doubles in installed-runtime tests because no desktop GUI session was driven; the real native cancellation timing and GUI rendering remain outside this backend evidence.
- Supervision persists inside `team.json` using the existing in-process `withTeamLock`. Cross-process concurrent supervisors are not serialized by that lock and are not claimed. No claim is made about a real external network service, actual remote effects, or client UI behavior.
- The full workspace build also emits files changed by other agents. Only t10-owned sources/tests/generated modules/captures are hashed here. `src/tools.ts`, `lib/tools.js` and `lib/types/tools.d.ts` are shared integration files whose t10 adapter changes were built together with the surrounding team work.
- `SHA256SUMS.txt` uses two spaces between lower-case SHA-256 and the forward-slash repository-relative path. It covers owned implementation, tests/fixture, generated artifacts, contract and captures; it does not hash itself.
