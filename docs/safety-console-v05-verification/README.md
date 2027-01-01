# Safety console v0.5 — verification evidence

Status: verification run completed 2027-01-02 for task t18 under the captain’s scope freeze.

## Important scope of the evidence

- **Synthetic browser evidence only.** The screenshots and `browser-evidence.json` come from a local file-based Chrome headless harness rendering the compiled React `SafetyCenter` against an **in-page synthetic integration facade** (`.tmp-t18-browser`).
- This is **not** the real DSH Desktop application, not a live host API server, not a real vault or OS keychain, and not the Windows native notification system. No provider was contacted.
- The synthetic browser runner covers the overview role-permission matrix and effective member routes, locales/themes, approvals, secret reference registration/lease issue/revoke, audit export/tamper/trusted-head verification, and emergency stop/clear.
- Gaps in the frozen official browser evidence: the additional cost report/forecast/preflight/estimate flows, archived read-only gating and 390px mobile captures were exercised only in earlier synthetic probes during development and are covered by unit/SSR checks where applicable; they are not claimed as official browser-evidence passes here.

## Product changes verified

- `src/client/SafetyCenter.tsx`: overview cards for the role permission matrix (enforced/advisory honesty, policy metadata, five canonical roles and capability grants, unpublished grants not fabricated) and members/effective roles with conservative unknown-role mapping, fallback indicator, initial model route and route source.
- `src/client/safety-model.ts`: pure closed-vocabulary helpers `grantLevelText`, `routeSourceText`, alongside `roleMatrixRows`, `projectMembers`, `roleEnforced` and `toolsGrantText`.
- `src/client/SafetyCenter.module.css`: fit desktop matrix, focus-visible scrollable region, mobile horizontal scrolling for the matrix and stacked member rows without page overflow.
- `src/client/safety-locales.ts`: five additional localized member/route labels; 639 rows with VI/EN/ZH parity.
- `scripts/team-safety.test.mjs`: role matrix/member mapping and accessibility/responsive regressions added; dictionary count assertion updated to 639.
- Generated client output rebuilt: `npx tsc -p tsconfig.client.json` then `npx tsdown` (reported `lib/client.js` 2.99 MB and source map).

## Commands and results

| Command | Exit | Result |
| --- | --- | --- |
| `node .tmp-t18-browser/evidence.mjs` (workdir repository) | 0 | 74 assertions, 74 passed, 0 failed; 22 screenshots; 0 runtime exceptions; 0 console errors |
| `npx tsc -p tsconfig.client.json` | 0 | emitted final client JS/types |
| `npx tsdown` | 0 | production client bundle rebuilt |
| `node --test scripts/team-safety.test.mjs scripts/team-dashboard.test.mjs scripts/team-console-ui.test.mjs scripts/team-console-state.test.mjs` | 0 | 75 tests passed, 0 failed (18 safety tests) |
| `node scripts/verify.mjs` | 0 | all checks passed |

A full repository-wide `pnpm verify` was not run before reporting. The harness is temporary build input and is not a durable host integration.

## Browser evidence sections

- baseline, role matrix, effective members and locales
- approvals disclosure and direct-owner tabs
- secrets register, issue, revoke lease with synthetic mock facade
- audit export, tamper verification, stale result, independent head pin
- emergency stop requires a reason, revokes leases after confirm, and clear resumes

## Artifacts

- `browser-evidence.json`: environment, assertion results (with runtime observations), screenshot byte sizes and summary.
- `screenshots/`: 22 PNG captures numbered 01–22.
- `SHA256SUMS`: SHA-256 of the report, PNGs and this README.
