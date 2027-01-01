# AgentTeams v0.5.0 — shared workspace, replay, reports and template studio

Owner: frontend-engineer (task t16). Evidence recorded 2027-01-01 (see `browser-evidence.json` for exact UTC timestamps and per-file SHA-256 hashes).

## What was added

- **Shared workspace / artifacts**: live notes and decisions with add/edit forms, title/body validation, optimistic `expectedRevision` conflict handling that preserves the draft for retry, focus restoration to the invoking control, type/status/text filters, task and member links, artifact preview (text rendered as escaped preformatted content) and blob downloads. The artifacts branch only offers preview and never requests a download when the host reports no blob.
- **Activity replay**: filter by event kinds, local date-time range, task, member and keyword; localized event kinds and summaries; keyboard stepping (Arrow/Home/End) in a focusable viewer; raw event JSON bounded and collapsed in a disclosure; pagination; JSON, JSONL and Markdown exports that omit paging parameters. Truncated exports are announced.
- **Run reports & advisory analytics**: run report with localized statuses/verdicts, model/token usage and explicit estimated-versus-actual cost semantics. An unpriced actual cost is shown as a dash, not as zero. JSON/Markdown downloads use the host `format=export` envelopes. The PDF action requests the host view document, builds a self-contained printable HTML document and asks the browser to open its print dialog; it never claims the server produced a PDF binary. Team comparison validates distinct teams and renders the backend comparability/outcome/metrics/caveats. Scorecards render role/model/template cohorts, minimum-sample controls, rates as percentages once, and clearly label recommendations as advisory with no automatic application.
- **Advanced template studio (v2)**: reachable from the existing template library without removing v1 behavior. Declarative variables (string, number, integer, boolean, enum), required-field validation, server preview with unresolved/issue reporting, dry-run estimates marked as advisory model estimates, and insertion into the existing composer draft only after a fresh ready preview. The studio never starts a team or sends a message. Custom template editor, dirty-close guard, required-field ARIA associations, save/update, revision history, diff between arbitrary revisions, clone, rollback (new version), export package download with redaction disclosure, import with collision policy rename/error/skip/overwrite, explicit overwrite warning and localized import warnings.
- **Integration**: `TeamDashboard` keeps the six existing tabs/Alt+1..6 shortcuts and appends Shared workspace, Replay and Reports (Alt+7..9). The template launcher receives the host locale through `bindTemplateHostLocale`, keeping the verified slot registration literal intact while the studio re-renders for vi/en/zh.
- **Presentation**: new CSS modules use host design tokens for light/dark, responsive single-column/grid rules for 390px, visible focus styles, reduced-motion handling and no CSS `composes` dependency.

## Added or changed owned files

New source: `src/client/v05-api.ts`, `v05-locales.ts`, `v05-model.ts`, `V05WorkspacePanel.tsx`, `V05ReplayPanel.tsx`, `V05ReportsPanel.tsx`, `V05TemplateStudio.tsx`, `V05Surfaces.module.css`, `V05TemplateStudio.module.css`.

Extended: `src/client/TemplateLibrary.tsx` (v2 studio entry and guarded close/leave), `src/client/TeamTemplatePicker.tsx` (locale propagation and host locale binding), `src/client/index.tsx` (binding call preserving launcher registration), `src/client/TeamDashboard.tsx`, `src/client/dashboard-locales.ts` (three new tab labels and task hint; t14 baseline files remain part of the shared uncommitted tree).

Tests: `scripts/team-v05.test.mjs`. Generated: `lib/client/v05-*.js`, `lib/client/V05*.js`, matching `lib/types/client/*.d.ts`, and rebuilt `lib/client.js` plus source map.

## Verification performed

| Command | Result |
| --- | --- |
| `npx tsc -p tsconfig.client.json` | exit 0 |
| `npx tsdown` | exit 0; `lib/client.js` 2,388,881 bytes; SHA-256 `e18793db93b1cbc17a423713aab65ebbe733545514ed6305e07ef021f94be95a` |
| `node --test scripts/team-v05.test.mjs scripts/team-dashboard.test.mjs scripts/team-console-state.test.mjs scripts/team-console-ui.test.mjs` | exit 0; 74 tests passed, 0 failed, 0 skipped |
| `node scripts/verify.mjs` | exit 0; all checks passed (includes bundle, locale parity and launcher registration checks) |
| Synthetic browser harness build `npx tsdown --config .tmp-t16-browser/tsdown.harness.config.ts` | exit 0 (temporary local harness, not shipped) |
| `node .tmp-t16-browser/evidence.mjs` | exit 0; 100/100 assertions, 0 section errors, 0 runtime exceptions, 0 browser console errors, 32 screenshots |

The focused regression tests cover tri-lingual dictionary parity and placeholders, backend error-code mapping, enum localization with raw fallback for unknown values, formatting/escaping, every v05 API family (including export formats and attachment headers), SSR loading shells, Unicode export slugs, single percent formatting, localized revision actions, workspace editor focus restoration, distinct import/export warning labels, and editor error ARIA wiring.

## Browser evidence — synthetic fixtures only

`browser-evidence.json` uses schema `agent-teams.v05-surfaces.browser-evidence.v1`. It was produced by Headless Chrome 159 loading a temporary local file-based React harness that renders the real v05 client components over an **in-page mock fetch host**. The harness top bar marks it as synthetic.

| Evidence section | Passed |
| --- | ---: |
| workspace-notes-evidence | 23/23 |
| replay-evidence | 18/18 |
| reports-evidence | 21/21 |
| template-studio | 25/25 |
| dark-locales-responsive | 13/13 |

Assertions exercise Vietnamese light defaults, English dark variants of all four surfaces, Chinese light variants, and 390×844 Vietnamese mobile layouts for workspace, replay, reports and studio preview/estimate. Each PNG under `screenshots/` is listed in the JSON with its SHA-256, byte size and dimensions. Visual checks covered readable hierarchy, localized labels, wrapped tables/controls and absence of horizontal overflow at 390px. The harness asserted its final ready previews, request bodies/routes, draft insertion through the official callback, revision/diff/import outcomes and focus/ARIA behavior.

## Limits and non-claims

- **No real host, backend, Desktop app, provider, Windows OS notification or installer was exercised for this evidence.** Everything above is synthetic in-page host data; real DSH/Desktop integration and actual backend/provider behavior remain with their owning tasks.
- **PDF**: the backend contract only describes PDF capability (`producedByEngine: false`); no binary PDF was generated or server-produced. The UI created the printable frame and invoked `print()`, but headless Chrome cannot confirm that an OS print dialog appeared or that a user saved a PDF.
- **Screen readers / real devices**: keyboard handling, ARIA attributes, focus return and 390px layouts were tested in Chrome and unit/static tests; no NVDA/VoiceOver or physical-device pass is claimed.
- **Advisory content**: estimates and scorecard recommendations are informational and never auto-applied. Backend explanatory prose, technical IDs, role codes and raw exported JSON are displayed as data; UI-owned chrome and known enums are localized.
- The browser evidence run preceded the final host-locale binding refactor in `TeamTemplatePicker.tsx`/`index.tsx` (the harness renders v05 components directly). Final TypeScript compilation, real bundle build, 74 tests and repository verification were rerun after that refactor.

## Visual highlights

- `screenshots/01-workspace-light-vi.png`, `02-workspace-conflict-light-vi.png`, `03-workspace-artifact-preview-light-vi.png`
- `screenshots/04-replay-light-vi.png`, `05-replay-filtered-light-vi.png`
- `screenshots/06-reports-run-light-vi.png`, `07-reports-compare-light-vi.png`, `08-reports-scorecards-light-vi.png`
- `screenshots/11-template-preview-ready-light-vi.png`, `12-template-estimate-light-vi.png`, `15-template-diff-light-vi.png`
- Dark English: `screenshots/18`–`21`; Chinese light: `screenshots/22`–`25`; mobile 390px: `screenshots/26`–`32`.
