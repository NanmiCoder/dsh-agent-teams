# Durable state and OS locks: t6 verification evidence

This directory holds captures from the final verification of task t6 on 2027-01-01 (Asia/Saigon). The contract is [docs/durable-state-contract.md](../durable-state-contract.md). All tests ran on a Windows local filesystem in temporary directories; no production profile or repository state file was migrated or modified by the tests.

## Captured commands and results

| Capture | Command | Observed result |
| --- | --- | --- |
| environment.txt | node, pnpm, git, sqlite version queries | Node v24.24.0, pnpm 10.6.0, SQLite 3.54.1, Windows NT 10.0.26300.0, branch fix/dsh-0.4.1-support at 025fc3ae2b53fa2b3a3835b97cac32d50cc8bbc9 |
| build.log | pnpm build, whole workspace, redirected through cmd.exe | process exit 0; tsc and tsdown completed and lib/client.js was rebuilt |
| tests-run-1.log | node --test scripts/os-lock.test.mjs scripts/durable-state.test.mjs | exit 0; 19 tests, 19 pass, 0 fail |
| tests-run-2.log | same command, second consecutive run | exit 0; 19 tests, 19 pass, 0 fail |
| tests-run-3.log | same command, third consecutive run | exit 0; 19 tests, 19 pass, 0 fail |

The test logs are the complete stdout/stderr of node:test. Some log bytes are UTF-8 symbols that Windows PowerShell 5 Get-Content displays as mojibake; read them as UTF-8 or with the read tool. SHA256SUMS.txt lists hashes for the owned sources, tests, fixture, contract, generated owned lib outputs and these captures. It does not hash itself.

## Real runtime and OS behavior exercised

- The emitted modules were imported by real Node processes and used the real built-in node:sqlite DatabaseSync backend (WAL, synchronous=FULL). No fake SQLite backend, in-memory substitute for the tested store, mock clock, monkeypatched lock or simulated process was used.
- A real spawned child began a durable transaction, wrote uncommitted rows, signaled ready and blocked before COMMIT. The parent read the old committed values; its own write hit the bounded SQLite busy timeout (DURABLE_BUSY); after the child was told to release, its commit became visible and the chain/anchor advanced. Another child was killed with SIGKILL while in its beforeCommit hook: none of its rows or commit head survived. A child that acknowledged COMMIT stayed alive with its connection open, then was killed with SIGKILL; the parent read the acknowledged data from the real WAL and a fresh opener recovered it.
- Three independent writer processes each executed 20 serialized read-modify-write transactions. Final total was 60 with observations 1..60 each present once, 61 records and 60 commits; integrity and anchor matched on reopen.
- Two independent migration processes raced on one durable file. Exactly one reported migrated and the other already_migrated, with one commit and three records. A migrated child was killed with SIGKILL at its beforeCommit ready point: the file reopened with zero records and zero commits, then a fresh child migrated successfully. Legacy bytes were unchanged in every migration scenario.
- OS locks used a real SQLite BEGIN EXCLUSIVE connection over a lock database file. Independent child holders/contenders were observed: live exclusion, bounded timeout with holder diagnostics, handoff after release with a new owner token, and acquisition after the holder process was killed with SIGKILL. Four processes logged non-overlapping critical sections.

## Synthetic fixtures and deliberate fault injection

These are real files and real code paths, but the damage or disagreement was constructed by the test, not observed from a physical accident. They do not claim bit-rot, power-loss or hostile-actor evidence.

- Legacy team.json and recovery-checkpoint.json inputs are generated temporary fixtures following the v0.4.2 shapes and checksum formulas. They are not copies of a user's historical state. Absent, torn, torn JSON, wrong team id and invalid projection digest inputs were constructed to test dispositions. beforeCommit throwing and the killed migration child use the explicit diagnostic fault-injection hook.
- The torn WAL scenario copies the real database and WAL while the source connection is open, appends garbage or truncates the last 100 bytes of the copy, and deliberately pairs it with an older valid anchor captured at sequence 2. This models a trailing transaction that was never acknowledged by its anchor publication. It is not a power-interruption test.
- The corrupted committed WAL frame scenario flips bits in the checksum of frame index 8 in the copied WAL while retaining the real anchored head at sequence 3. SQLite really recovers an older prefix; the module detects the disagreement as anchor_ahead, fails closed and does not overwrite the anchor or repair data.
- Mismatched/torn anchor files, stale-ancestor anchor advancement, raw record value edits, commit actor/checksum edits, a broken declared head and PRAGMA user_version=99 are applied to temporary copies with real SQLite operations or byte writes after the store is closed. Checksums are unkeyed; these tests show detection of the constructed inconsistency, not resistance to a privileged writer that rewrites all artifacts together.
- The migration incomplete-checkpoint and overall migration rollback behavior use the same atomic transaction path as production code; the beforeCommit hook is not enabled by the public caller workflow and is only a diagnostic seam.

## Residual limits not verified here

- Only Windows was executed. The shared SQLite VFS path is expected to use fcntl locks on Linux/POSIX, but no Linux process or lock run was performed in this environment. macOS was not run. Node 22 was not exercised; runtime was Node 24.24.0 with SQLite 3.54.1. The repository engines range is not evidence of a Node 22 test.
- No physical power cut, forced storage-cache loss, fsync-lying filesystem, NFS/SMB share, multi-host lock, antivirus/indexer interference, long-duration soak or high-volume production load was tested. WAL mode requires a suitable local filesystem.
- SQLite commit and the separate anchor rename are not one filesystem transaction. A crash after COMMIT but before the anchor rename leaves the database ahead of an ancestor anchor; on reopen that ancestor is verified and the anchor catches up. The anchor is a local corruption/rollback witness, not a MAC, not a second replica and not a backup. Deleting it re-establishes from the stored head; an attacker able to rewrite database, checksums and anchor together can forge history. A damaged commit that only survives in a corrupt WAL is not reconstructed: it fails closed if it was anchored.
- No existing product store or client was switched to this backend. The v0.4.2 adapter is callable and tested but not wired into the team store, mailboxes, recovery loop, telemetry, side-effect journal or other append-heavy files. Section 5 of the contract is wiring guidance for their owners, not a claim of integration.
- The repository may contain concurrent teammates' unrelated edits. Owned paths and hashes are listed below and in SHA256SUMS.txt; no commit, push, tag, publish or package release was performed for t6.
