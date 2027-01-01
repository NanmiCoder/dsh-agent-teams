# AgentTeams v0.5 — Direct human supervision UI

Task `t15` delivers the browser GUI for **direct human supervision and live task editing** inside the existing team dashboard. The interface is Vietnamese-first, with English and Chinese translations for all new labels, messages and backend refusal codes.

## What the tab provides

- **Live control panel** — loads `GET /plugins/dsh-agent-teams/supervision/state` for the selected team, shows the server revision, update time, halt/staged notices and read-only state for archived/trash teams. It refreshes after every confirmed action, on window focus and on a 10 second timer while visible.
- **Members & pause controls** — each member card shows role/model, working/idle/paused/stopping/removed state, pause reason and last error. Available controls are derived from state: pause an active member, resume a paused one, or open a direct-message dialog. Captain is selectable as the backend `captain` recipient.
- **Live task DAG** — interactive node buttons laid out by dependency depth, SVG dependency edges, critical-path highlighting, cycle/missing-dependency warnings, an accessible critical-chain summary, search, state/assignee filters, critical-only toggle and 50–150% zoom. Mobile keeps the canvas in its own horizontally scrollable bordered viewport and explains panning in the guidance text.
- **Task detail** — selected task shows state, assignee, priority, dependencies/direct dependents, description, server output, human-review status, reviewer/note, edit and result history. Buttons are gated by task state and reassignment state.
- **Eleven actions**, all sent as `POST /plugins/dsh-agent-teams/supervision/actions` with `sessionId`, `teamId` and `action`:
  `pause_member`, `resume_member`, `message_member`, `add_task`, `edit_task`, `delete_task`, `reassign_task`, `revoke_task`, `accept_task`, `request_rework`, `edit_task_result`.
- **Confirmation and safety** — dialogs explain effects on downstream tasks and accepted results; dependency/review choices are explicit; required notes, local length checks, assignee eligibility and task-state gates fail closed before any request. Mutations carry the displayed `expectedRevision`; only server-confirmed results are announced as success. A queued message is labelled queued/not delivered, pause/reassign/revoke pending quiescence is a warning, and stale revisions close the dialog with the refreshed state and a localized error.
- **Idempotent retries** — transient failures (network, 5xx, unavailable) retain the same generated `requestId` with the draft so a retry is safe. Permanent refusals clear it. Retained drafts are not resubmitted automatically.
- **One dialog at a time** — Escape closes unless busy; Tab/Shift+Tab stays inside the modal; initial focus goes to the primary input; validation moves focus to the first invalid field; server errors focus the alert; success moves focus to the dismissible outcome and returns focus to the opener; background is inert to pointer interaction. Busy state disables the fieldset and submit, shows a status line and ignores Escape.
- **Styling** — host design tokens with light/dark support, compact density, wrapping controls at 390 px, visible focus rings and `prefers-reduced-motion` handling. The CSS module avoids `composes` so the compiled class map is self-contained.

## Integration points

- `src/client/supervision-api.ts`: typed GET/POST client, fail-closed validation of session/team/revision/requestId, reuse of `requestDashboardJson` and its `DashboardApiError` envelope.
- `src/client/supervision-locales.ts`: 310 Vietnamese/English/Chinese message rows with placeholder parity, validation strings and localized mapping for backend refusal codes.
- `src/client/supervision-model.ts`: conservative snapshot normalization, member availability, review gates, critical path through `analyzeTaskGraph`, layout, request-id retention and outcome descriptions.
- `src/client/SupervisionGraph.tsx`, `src/client/SupervisionPanel.tsx`, `src/client/Supervision.module.css`: GUI.
- `src/client/TeamDashboard.tsx` and `src/client/dashboard-locales.ts`: add the `supervise` tab (also reachable through the dashboard's existing tab keyboard shortcuts and command palette command generation) using the team-resolved workspace session and lifecycle state.
- `scripts/team-supervision.test.mjs`: runtime API/model/SSR checks plus source-contract regressions for accessibility wiring, focus stability, revoke/delete autofocus and post-refresh selection of an added task.

The GUI does not create or restart agents, bypass the backend revision check, or claim a paused member has stopped when the server reports quiescence pending.

## Verification executed (2027-01-02, local time; 2027-01-01 UTC evidence)

All commands ran in the repository on the shared working tree. No commit, push, tag, publish or desktop-profile installation was performed.

| Check | Result |
| --- | --- |
| `npx tsc -p tsconfig.client.json` | exit 0; emitted client JS and declarations |
| `npx tsdown` | exit 0; `lib/client.js` 2,621,711 bytes (2.62 MB), SHA-256 `652502bdab69e758aae998fe07a35b9a3bf3f1725391a070fd52abb628414931`; source map 2,866,567 bytes, SHA-256 `55446c1c68b0520a3935ccc7edbc06804bc09c876395631bc293db19e50984ab` |
| `node --test scripts/team-supervision.test.mjs scripts/team-v05.test.mjs scripts/team-dashboard.test.mjs scripts/team-console-state.test.mjs scripts/team-console-ui.test.mjs` | exit 0; **85 tests, 85 passed, 0 failed, 0 skipped** (11 supervision tests, including the new regression) |
| `node scripts/verify.mjs` | exit 0; all checks passed |
| synthetic harness build `npx tsdown --config .tmp-t15-browser/tsdown.harness.config.mjs` | exit 0; temporary harness only, removed after evidence |
| `node .tmp-t15-browser/evidence.mjs` | exit 0; **131 assertions passed, 0 failed, 0 section errors, 0 runtime exceptions, 0 console errors**, 34 screenshots |

The production artifact build and unit/verify runs happened after the final source edits; the temporary harness itself is not shipped.

## Browser evidence — synthetic target only

`browser-evidence.json` (48,428 bytes, SHA-256 `b3d07000c9f24456e76ac89ebe0723d95030660114050f15876a7e5f111527fd`) uses schema `agent-teams.supervision-v05.browser-evidence.v1`. It records every assertion, the environment string, started/finished timestamps and each screenshot's path, SHA-256, bytes and dimensions. Evidence window: `2027-01-01T18:16:41.655Z` to `2027-01-01T18:17:08.688Z`.

**Scope limit:** this is a local, file-based standalone React harness rendering the real supervision components against an **in-page mock `fetch` and synthetic fixture state**. It is **not** the real DSH Desktop or Web host, not the real backend, not a real provider/model, and not a real Windows notification or OS-level test. The page header visible in screenshots states that it is a synthetic local mock. All teams, members, revisions, messages and results are fixtures. The harness verified client behaviour against the documented request/response contract encoded in that mock; real server enforcement is tested separately by backend suites, not claimed here.

Assertion groups (131 total):

| Group | Count | Representative verified behaviour |
| --- | ---: | --- |
| setup / baseline | 19 | six member cards and statuses; paused reason; nine nodes/six edges; critical path only t2→t3; localized states; default pending-review selection; archive summary; no document overflow; complete desktop filter widths; no truncated review badge; every node fits its card |
| graph / filter / zoom / keyboard | 13 | search, state and assignee filters, critical toggle, empty result + clear filters, 90%↔100% zoom, node selection updates detail, keyboard reachable buttons |
| status / refresh / read-only nudge | 6 | staged + halted banners disable mutation controls; focus refresh restores running state and controls |
| compose / focus / validation / idempotency | 20 | content autofocus survives typing; empty validation has no POST; captain recipient; delivered success with notice focus; queued warning for Bình; Escape restores opener; transient HTTP 500 keeps draft and requestId, retry reuses it; busy ignores Escape |
| members / pause / resume | 11 | paused member cards, pause confirmation, delayed action busy state, pending-quiescence warning, new pause reason displayed, resume with server wake confirmation |
| tasks add / edit | 14 | add-task fields incl. dependencies/review; new t10 selected only after refresh; priority-only edit sends only priority; full edit updates content/dependency/review |
| tasks reassign / revoke / delete | 15 | only eligible available members offered; validation; confirmed reassign updates detail/node; revoke focuses optional reason and returns task to open; delete focuses reason, removes node |
| review accept / rework / edit result | 16 | accept focuses note, displays reviewer/note; rework requires note, warns about accepted result, archives previous result; edit-result preserves multiline output exactly and marks pending with archived edit/history |
| errors / revision conflict | 3 | permanent stale-revision error closes dialog, shows localized conflict code/HTTP status, refreshes; focus lands on notice dismiss |
| locales / themes / mobile | 14 | EN/ZH titles/status/review controls; dark and light; 390px layout, member stacking, no page overflow; widened assignee filter; horizontally pannable graph and reachable far-right card; localized mobile pan guidance; contained dark dialog and Escape focus return |

### Screenshot inventory (`docs/supervision-v05-verification/screenshots/`)

34 PNGs captured at 1280×900 desktop or 390×844 mobile. SHA-256 and byte sizes are in the JSON.

- `01-overview-light-vi.png`, `02-graph-light-vi.png`, `03-staged-halted-vi.png`
- `04-compose-validation-focus-vi.png` … `11-member-resumed-vi.png`: compose validation, ready draft, delivered, queued, transient error, pause busy, paused warning, resumed.
- `12-add-task-dialog-vi.png` … `20-delete-confirm-vi.png`: add/edit/priority-only, edited detail, reassign, revoke, delete.
- `21-accept-review-dialog-vi.png` … `26-result-edited-archive-vi.png`: accept, rework, edit result and review archives.
- `27-revision-conflict-vi.png`, `28-dark-overview-vi.png`, `29-dark-detail-vi.png`, `30-dark-graph-en.png`, `31-dark-graph-zh.png`
- `32-mobile390-light-overview-vi.png`, `33-mobile390-graph-vi.png`, `34-mobile390-dark-compose-vi.png`

### Visual QA and fixes

Screenshots were inspected during development with the available vision bridge (text/OCR/layout review), supplemented by DOM geometry assertions. Three real presentation defects found were fixed before the final evidence run:

1. Desktop DAG selects at 132 px truncated “Mọi người phụ trách”. Both filters are now 176 px on desktop; mobile uses a 176 px basis so they grow to about 187 px. Evidence asserts desktop ≥176 px and mobile ≥176 px.
2. Node review badges were absolutely overlaid at a 104 px ellipsis limit, cutting “Kết quả đã được chấp nhận”. Badges now flow in a wrapping row below assignee/priority with no ellipsis at their natural width. Evidence asserts every badge has `scrollWidth <= clientWidth` and every node's content fits within its fixed bounds (scroll equals client at 114 px height / 228 px width).
3. The 390 px graph intentionally exceeds its viewport. It is now explicitly scrollable inside its border, the help text in all three languages says to pan horizontally on narrow screens, and evidence confirms the far-right task t3 can be brought fully into view (node 126–333 inside viewport right 358) without document overflow.

Earlier vision passes also guided focus handling and card/dialog layout. The vision bridge is a secondary review aid, not a human visual acceptance or screen-reader certification.

## Residual limits

- No real DSH Desktop/Web host, backend process, provider, Windows notification or OS dialog was exercised for this evidence. Real backend and host tests must be run by their owners.
- No physical touch device, screen reader (NVDA/VoiceOver), or browser other than headless Chrome was tested. Accessibility is supported by semantic roles/labels, focus management and DOM assertions, not a certified audit.
- The synthetic harness covers queued/pending outcomes, transient failures and stale revisions through injected mock responses; it does not prove real timing under provider load. The 10-second wall-clock refresh interval was not awaited in the evidence run; explicit refresh, post-action reload and focus-driven refresh were exercised.
- The final production bundle is verified by TypeScript emit, tsdown, unit tests and verify.mjs; browser interaction evidence used the temporary source harness, not an install into the normal desktop profile.
