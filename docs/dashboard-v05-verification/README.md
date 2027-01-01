# AgentTeams v0.5.0 — compact dashboard verification (t14)

## What was verified, and how

- **Real shipped client code:** `src/client/TeamConsole.tsx`, `TeamDashboard.tsx`, `DashboardPanels.tsx`, `dashboard-model.ts`, `dashboard-api.ts`, `dashboard-native.ts`, `dashboard-locales.ts`, `locale-vi.ts`, `TeamDashboard.module.css`, `index.tsx` and the generated `lib/client` / `lib/client.js` bundle.
- **Contract-derived API shapes:** the dashboard calls the v0.5 routes documented in `docs/lifecycle-retention-contract.md`, `docs/team-reports-contract.md` and `docs/shared-workspace-replay-contract.md` (lifecycle team/storage/retention, lifecycle actions, global search, run report JSON, shared handoff and replay).
- **Synthetic browser harness (not a real host):** `browser-evidence.json` and `screenshots/` were produced by driving the compiled React dashboard in headless Google Chrome (CDP, loopback) on a local file page with an in-page `fetch` mock and `MockNotification`. The harness was temporary and is not part of the shipped package. No real DSH Desktop window, Electron/WebView2 host, running backend route, user profile or operating-system notification centre was exercised here. The evidence JSON records this target explicitly.
- **Unit and SSR tests (real compiled modules):** `node --test scripts/team-dashboard.test.mjs scripts/team-console-state.test.mjs scripts/team-console-ui.test.mjs` — 57 passed, 0 failed. These render the real compiled components server-side and exercise the real API client against a fake `fetch`; they do not require browser globals at render time.

## Recorded run

- Browser evidence schema: `agent-teams.dashboard-v05.browser-evidence.v1`.
- Run window (UTC): 2027-01-01T14:07:31Z – 14:08:14Z.
- Result: **126 assertions passed, 0 failed, 0 section errors, 0 runtime exceptions, 0 console errors; 37 screenshots** (1280×900 desktop and 390×844 mobile, Vietnamese/English/Chinese, light/dark, compact/comfortable).
- Evidence manifest SHA-256: `816c0867a42d8ef3275bc632e55e8e6e72d93edcbb48dc07c88d54ba34111c69`.
- Shipped bundle `lib/client.js` SHA-256: `b9683f7cf754f5224373a9e853e47be8a94c489a795e21d0f6425a18a94d5995`.
- `node scripts/verify.mjs` — all checks passed (exit 0).

## Behaviour covered by the browser pass

1. Overview-first compact dashboard, density toggle, theme switch, Vietnamese default with English and Chinese switching.
2. Members, Tasks, Review & Integration, Cost and Logs tabs: localized state/verdict/replay-kind labels, progressive disclosure of raw data, action+raw timeline, estimated-versus-actual cost wording, replay filters and focused event search.
3. Grouped notification centre, unread counts/mark-read, completion digest, explicit native-notification opt-in through a mocked Web Notification bridge, bounded burst delivery, and safe fallback states.
4. Ctrl+K command palette, command navigation, real backend `/search` queries over teams/tasks/messages/errors, global keyboard shortcuts and focus return.
5. Lifecycle controls: rename with validation and typed error mapping, pin/unpin, archive confirmation/cancel, restore, move-to-trash with reason; active teams visibly explain refusal and disable destructive controls; trash hides rename.
6. Storage & retention dialog: totals, per-team disk table, orphan listing with localized kind labels, retention policy validation/save, dry-run preview, confirmed bulk purge, individual purge preview with counts/bytes/paths and expiring confirmation token, expired/stale retry, forced-failure error mapping and refresh.
7. Responsive layout at 390×844: no horizontal page overflow, drawer and modal scrim truly fixed and scrollable inside the viewport, English log toolbar wraps inside its card. Computed geometry was asserted, not only inspected by eye.
8. Defects found and fixed during this pass: lifecycle mutations omitted `teamId` (fixed in the component and now fail closed in the API client); rename shown in trash; active-team refusal only a tooltip; CSS `composes` producing unresolved overlay classes; raw status/verdict/replay-kind/orphan enums; doubled “Cập nhật” prefix; duplicate log filter/button label and cramped toolbar; misleading storage count label; mobile screenshots starting mid-scroll; orphan kind badge.

## Deliberately untranslated data

Backend prose is shown verbatim: model/provider/role identifiers, technical event actions and paths, report notices/caveats, risk summaries, member error details, team names and people names. These are data, not UI chrome. Raw JSON/event payloads stay collapsed behind disclosure controls. Estimates are always labelled as estimates; unpriced actual usage shows as unknown, never zero.

## Residual limits

- No real host/OS/provider/backend evidence is claimed for the dashboard pass. In particular, a real Windows toast was not observed: native delivery is implemented against the standard Web Notification API with explicit opt-in and safe fallback, and was exercised only with an in-page mock.
- The real HTTP server was not started for this UI pass; request/response shapes come from the documented contracts and are unit-tested against fake responses. End-to-end host smoke belongs to the integration/desktop dogfood stage.
- CSP, real WebView2 notification permissions, service-worker absence and host theming tokens should be rechecked in the actual desktop host at integration time. The synthetic page supplies equivalent shell CSS variables.
