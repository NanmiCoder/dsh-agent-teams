# Security hardening v0.5 verification evidence (task t5)

Repository: `E:\Projeccctt\dsh-agent-teams`, branch `fix/dsh-0.4.1-support`, baseline `025fc3a` (v0.4.2). No commit, push, tag, publish, release or desktop-profile install was performed for this task.

## Recorded commands (2027-01-01, Asia/Saigon)

| Command | Exit code | Result | Captured output |
| --- | --- | --- | --- |
| `pnpm build` | 0 | Whole-repo TypeScript, client tsc, tsdown bundle and git-artifacts generator completed. | `build.stdout.txt`, `build.stderr.txt` |
| `node --test scripts/team-security.test.mjs scripts/security-hardening.test.mjs scripts/security-hardening-v05.test.mjs scripts/security-audit-export.test.mjs` | 0 | 38 tests, 38 pass, 0 fail, 0 skipped: 27 baseline + 7 new v0.5 + 4 new audit-export tests. | `security-tests.stdout.txt`, `security-tests.stderr.txt` |
| `node scripts/probe-real-host-vault.mjs` | 0 | Real Windows key file created and ACL verified: `verified_acl_restricted_to_current_user`. | `probe-real-host-vault.stdout.json`, `probe-real-host-vault.stderr.txt` |

`SHA256SUMS.txt` covers the owned source, tests, probe, built library files, contract and captured evidence. It does not hash itself or this note.

## Real host evidence versus synthetic fixtures

- **Real OS evidence:** the probe calls `createFileVaultKeyProvider()` with a fresh key path under the OS temp directory. The provider creates an exclusive 32-byte hex key file and invokes the real `icacls` binary to restrict and verify its DACL. The probe then independently reads the ACL with `icacls <keyFile>`. Recorded result: account `DESKTOP-F1G0ED2\Trung`, key 32 bytes matching the 64-hex-char file, key id `file-ad235169`, `icacls` exit 0, one explicit non-inherited ACE for the current account on the path line, no inherited ACE, and no other principal. Temp directory removed; key material never printed. Leftover probe temp directories checked: 0.
- **What the probe does not show:** it reads the DACL, it does not attempt access as another Windows principal, so it is not an access-denial measurement. Administrators/SYSTEM can still take ownership of a user-profile-adjacent file. This is not a hardware key store or KMS.
- **Synthetic test fixtures:** approval and role enforcement tests use a harness with fake host tool hooks, an in-memory approval prompt and synthetic host sandbox capability services where stated. Vault cryptographic tests use an injected in-memory key provider. Those tests prove module/hook behavior, not OS-level sandboxing, process killing or network egress enforcement.
- **Host confinement limit:** the host sandbox is unavailable in this extracted harness probe context, so hardened role `process: 'confined'` and `requireHostSandbox` fail closed with `AGENT_TEAMS_SANDBOX_UNAVAILABLE`; real confined child execution remains unverified here.

## Delivered scope

- `src/security-hardening-policy.ts`: optional hardened-only role matrix, narrowing-only overrides, keyword classification of free-form roles (unknown nonempty roles fail closed to observer; missing roles stay legacy member by default), tool/network/process checks and read-only sandbox narrowing.
- `src/security-hardening-vault.ts`: per-team AES-256-GCM versioned vault with AAD, atomic writes and locks; file/env/memory key providers; Windows real `icacls` protection and strict parser; execution-boundary secret broker for single secret and environment map; exact-value scrubbing. No plaintext in metadata, snapshots, leases or audit.
- `src/security-hardening-emergency.ts`: durable per-team stop flag, fail-closed corrupt/missing handling, generation counter, in-flight AbortSignal cancellation and lease revocation on stop, operator clear.
- `src/security-audit.ts`: whitelisted portable audit export and offline verifier with hash chain, declared local verification checks, filtered team views, limited-tail windows after rotation and optional trusted head. Tamper-evident only, not tamper-proof; filtered views cannot prove same-team completeness.
- `src/security-hardening-preview.ts`: sanitized origin-only network targets and private/special destination risk signals in approval previews; heuristic labels only, never auto-approval.
- `src/team-security.ts`: host runtime wiring of the above with additive snapshot fields; legacy standard-mode default config unchanged. No client, index or tools edits.

## Residual limits and external integration

The full authoritative list is in `docs/security-contract.md` section 9. Key limits: cooperative in-process emergency abort cannot kill uncooperative OS processes; file key protection relies on OS ACL/0600 for the current account; a principal that can read both key and vault can decrypt; scrubbing only detects exact plaintext occurrences; preview extraction only sees declared arguments; exported audit is unsigned self-describing evidence whose tail requires an out-of-band trusted head. During shared-workspace work the whole-repo build was transiently blocked by a concurrent out-of-scope `src/usage-forecast-preflight.ts` edit; the owner fixed it and the final whole-repo build recorded above is green.
