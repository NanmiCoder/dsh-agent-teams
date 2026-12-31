# Template draft insertion — real Desktop probe

Status: **passed** (11/11 assertions). Probe generated: 2026-12-31T20:26:43.091Z.

## Scope and honesty boundary

- **Real packaged Desktop:** the installed `DeepSeek Harness.exe` launched the actual `dsh-app://` page with its real Electron 44.11.5 / Lexical rich composer. Input was entered with real keyboard events.
- **Disposable isolated profile:** the installed host was pointed at a fresh temporary copy of the isolated t17 verification root. The repository compiled client bundle was overlaid into that copy’s plugin directory. The original t17 evidence root and normal user profile were not edited. This is not a repacked tarball installation or t30’s durable regression.
- **No send:** an offline localhost placeholder endpoint was set and no model call was made. The probe only replaced an editable draft; the message was not submitted. The saved template store was byte-for-byte unchanged.

## What was observed

1. The probe clicked the real rich composer, selected existing content and typed a distinct 142-character one-line old draft.
2. It opened **Templates → Library**, located the saved **Desktop E2E Verified Template**, and clicked its real **Use draft** button.
3. Immediately after the click, and at +300, +700, +1500 and +3000 ms, the visible Lexical editor’s 13 managed top-level paragraphs joined with newlines exactly equal the independently rebuilt intended draft (779 chars). The old prompt was absent and the editor remained focused.
4. The host showed the success status, the dialog/library closed, and the draft remained editable in the composer; nothing was sent.

### Lexical paragraph detail

Chromium’s raw `innerText` for the real editor is 796 characters because it adds extra visual newlines around managed empty paragraphs. The actual paragraph contents and the host text projection are the intended 779 characters. Verification reads managed paragraph DOM instead of treating those spacing artifacts as user-visible text differences.

The first diagnostic run on an already-populated old profile fail-closed (truthful `insertFailed`): the old draft already semantically equaled the template, while raw `innerText` appeared to differ. The final probe above deliberately replaced that premise with a distinct typed old draft and exercised actual replacement. The already-equal host no-op case is covered by unit tests, not separately asserted as a real-host run here.

## Fix

- `composer-draft.ts` no longer uses `execCommand` or direct `textContent` writes. It calls the host-provided official `inputActions.setDraft` for the matching mounted rich editor, once, then compares the resulting managed paragraph text with the intended draft. Missing writer, exceptions, partial/stale content return `false`.
- The toolbar registers its official host writer only while mounted and only for its own editor. Textarea insertion verifies `value` after the native setter and input event.
- Quick dialog and library async insertion remain open, show pending localized state and only close on a verified `true`. Deferred console return resolves `true` only after verification, `false` at bounded exhaustion, and never claims early success.

## Verification commands

```text
npx tsc -p tsconfig.client.json --noEmit                  exit 0
node --test --test-reporter=spec scripts/team-console-ui.test.mjs
  → 16 tests, 16 pass, 0 fail
node --test --test-reporter=spec scripts/team-console-ui.test.mjs scripts/template-library.test.mjs scripts/template-studio-ui.test.mjs scripts/control-center-ui.test.mjs scripts/observability-ui.test.mjs scripts/fallback-policy-ui.test.mjs scripts/member-controls.test.mjs scripts/operations-hub-ui.test.mjs scripts/operations-ui.test.mjs
  → 146 tests, 146 pass, 0 fail, 0 skipped
npx tsdown                                               exit 0
```

Built client bundle: `lib/client.js`, 1726997 bytes, SHA-256 `4cfbc90dae98ff42a1ccc1044ad936a568b96b33d8c416ab2f89a110dcc07568`.

## Evidence files

- [desktop-report.json](desktop-report.json): machine-readable assertions, boundary, observed texts/hashes and artifact hashes.
- [probe-desktop.mjs](probe-desktop.mjs): archived probe source (offline placeholder credential literal normalized; behavior otherwise identical).
- `desktop-before-use-typed.png`: real Desktop with the old draft before invoking the template.
- `desktop-library-row-visible.png`: real saved template library with Use draft.
- `desktop-after-use-immediate.png`, `desktop-after-use-300.png`, `desktop-after-use-700.png`, `desktop-after-use-1500.png`, `desktop-after-use-3000.png`: verified replaced draft in the real composer.

## Residual limits

- Real-host evidence is EN library path replacing an existing draft. ZH strings and quick-dialog/deferred console async states are verified in client unit tests using host-shaped doubles, not claimed as real Desktop screenshots here.
- Lexical markup is host-owned; future host changes may require updating recognized managed paragraph markers. Unknown markup fails closed with a truthful retryable error.
- This probe does not validate a live provider, actual message send, OS sandbox or durable test automation (t30).

## Follow-up packaged regression

A separate t30 run installed the repaired compiled checkout into a fresh disposable profile of the packaged Desktop and passed 22/22 assertions (13.868 s, `realProviderUsed:false`) for durable template-draft replacement. It is documented in [the Desktop E2E guide](../desktop-e2e.md) with evidence at `docs/template-draft-e2e-evidence/evidence.json`. That run is not this t29 probe and did not install the final repacked v0.4.0 archive.
