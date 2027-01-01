#!/usr/bin/env node
/**
 * Local browser evidence harness for the t11 runtime observability panel.
 *
 * Boundary, stated plainly: this drives the real compiled client component
 * (lib/client/Observability.js) inside headless Chromium, but the API is an
 * in-memory synthetic fixture (scripts/fixtures/observability-fixture.mjs) and
 * the surrounding host/theme is a small shim. It is NOT Desktop, NOT an
 * installed plugin, and NOT live backend data.
 *
 * Optional local tooling (not package dependencies): a cached playwright-core
 * and a Playwright Chromium build. Override with OBS_PLAYWRIGHT_CORE and
 * OBS_CHROME_PATH. The node:test suite remains scripts/observability-ui.test.mjs.
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildFixture } from './fixtures/observability-fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const outDir = join(repo, 'docs', 'observability-verification');
mkdirSync(outDir, { recursive: true });
const fixture = buildFixture();
const { DEMO } = fixture;
const require = createRequire(import.meta.url);

function firstExisting(candidates, label) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error('Missing ' + label + '; checked: ' + candidates.filter(Boolean).join(' | '));
}

function loadPlaywright() {
  const cache = 'C:/Users/Trung/AppData/Local/npm-cache/_npx';
  const dirs = [];
  if (process.env.OBS_PLAYWRIGHT_CORE) dirs.push(process.env.OBS_PLAYWRIGHT_CORE);
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache)) {
      const dir = join(cache, entry, 'node_modules', 'playwright-core');
      if (existsSync(join(dir, 'package.json'))) dirs.push(dir);
    }
  }
  dirs.push('C:/Users/Trung/AppData/Roaming/npm/node_modules/openclaw/node_modules/playwright-core');
  const dir = firstExisting(dirs.map(d => join(d, 'package.json')), 'playwright-core').replace(/[\\/]package\.json$/, '');
  return require(dir);
}

function chromePath() {
  const local = 'C:/Users/Trung/AppData/Local/ms-playwright';
  const candidates = [process.env.OBS_CHROME_PATH];
  if (existsSync(local)) {
    for (const entry of readdirSync(local)) {
      if (entry.startsWith('chromium-')) candidates.push(join(local, entry, 'chrome-win64', 'chrome.exe'));
    }
  }
  candidates.push('C:/Program Files/Google/Chrome/Application/chrome.exe');
  return firstExisting(candidates, 'Chromium executable');
}

async function bundleComponent() {
  const pnpm = join(repo, 'node_modules', '.pnpm');
  const rolldownDir = readdirSync(pnpm).find(n => n.startsWith('rolldown@'));
  if (!rolldownDir) throw new Error('rolldown runtime not found in pnpm store');
  const rolldownEntry = join(pnpm, rolldownDir, 'node_modules', 'rolldown', 'dist', 'index.mjs');
  const { rolldown } = await import(pathToFileURL(rolldownEntry).href);
  const tmp = mkdtempSync(join(repo, '.obs-evidence-'));
  try {
    const entry = join(tmp, 'entry.mjs');
    const client = (name) => pathToFileURL(join(repo, 'lib', 'client', name)).href;
    const lines = [
      "import React from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import { ObservabilityPanel } from '" + client('Observability.js') + "';",
      "import { en, zh } from '" + client('locales.js') + "';",
      'const dictionaries = { en, zh };',
      'let mounted = null;',
      'window.__ObsEvidence = {',
      '  mount(element, options) {',
      '    if (mounted) { mounted.root.unmount(); mounted = null; }',
      '    const lang = options && options.lang === "zh" ? "zh" : "en";',
      '    const dict = dictionaries[lang];',
      '    const t = (key, params) => {',
      '      let value = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;',
      '      if (params) for (const name of Object.keys(params)) value = value.split("{" + name + "}").join(String(params[name]));',
      '      return value;',
      '    };',
      '    const props = Object.assign({}, options.props || {}, { t });',
      '    if (!props.fetchImpl) props.fetchImpl = (url, init) => window.__mockFetch(url, init);',
      '    const root = createRoot(element);',
      '    root.render(React.createElement(ObservabilityPanel, props));',
      '    mounted = { root, lang };',
      '    window.__ObsEvidence.lang = lang;',
      '    return true;',
      '  },',
      '  unmount() { if (mounted) { mounted.root.unmount(); mounted = null; return true; } return false; },',
      '};',
    ];
    writeFileSync(entry, lines.join('\n'), 'utf8');
    const cssProxy = {
      name: 'evidence-css-proxy',
      resolveId(source, importer) {
        if (source.endsWith('.module.css')) return '\0evidence-css:' + resolve(dirname(importer), source) + '.mjs';
      },
      load(id) {
        if (id.startsWith('\0evidence-css:')) return 'export default new Proxy({}, { get: (_, key) => typeof key === "string" ? key : "" });';
      },
    };
    const envProxy = {
      name: 'evidence-node-env',
      transform(code) {
        if (code.includes('process.env.NODE_ENV')) return { code: code.split('process.env.NODE_ENV').join('"production"') };
      },
    };
    const bundle = await rolldown({ input: entry, platform: 'browser', plugins: [cssProxy, envProxy] });
    try {
      const generated = await bundle.generate({ format: 'iife', codeSplitting: false, sourcemap: false });
      return generated.output[0].code;
    } finally {
      await bundle.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const hostShimCss = [
  ':root { color-scheme: light;',
  '  --dsw-alias-bg-base: #f3f6fb; --dsw-alias-bg-layer-1: #ffffff; --dsw-alias-bg-module-platform: #eaf0f9;',
  '  --dsw-alias-border-l2: #d5dfed; --dsw-alias-label-primary: #172235; --dsw-alias-label-secondary: #526178;',
  '  --dsw-alias-label-tertiary: #7888a0; --dsw-alias-label-primary-inverted: #ffffff;',
  '  --dsw-alias-state-business-primary: #3f63f4; --dsw-alias-state-success-primary: #118a57; --dsw-alias-state-warn-primary: #c77706; --dsw-alias-state-error-primary: #d14343;',
  '  --dsw-alias-bg-mask-3: #0f172a;',
  '}',
  'body[data-ds-dark-theme] { color-scheme: dark;',
  '  --dsw-alias-bg-base: #0b1220; --dsw-alias-bg-layer-1: #121c2d; --dsw-alias-bg-module-platform: #172337;',
  '  --dsw-alias-border-l2: #283850; --dsw-alias-label-primary: #e7effc; --dsw-alias-label-secondary: #a8b8d1;',
  '  --dsw-alias-label-tertiary: #7f91ad; --dsw-alias-label-primary-inverted: #0b1220;',
  '  --dsw-alias-state-business-primary: #80a0ff; --dsw-alias-state-success-primary: #48cb91; --dsw-alias-state-warn-primary: #f2b255; --dsw-alias-state-error-primary: #ff7f7f;',
  '  --dsw-alias-bg-mask-3: #020617;',
  '}',
  'html, body { margin: 0; padding: 0; background: #edf2f9; }',
  'body { font-family: Inter, "Segoe UI", system-ui, -apple-system, "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; }',
  'body[data-ds-dark-theme] { background: #070d18; }',
  '.evidence-shell { min-height: 100vh; padding: 22px 20px 44px; background: radial-gradient(ellipse 70% 42% at 80% 0%, rgba(63, 99, 244, 0.10), transparent 60%), linear-gradient(160deg, #edf3fa 0%, #e6edf7 100%); }',
  'body[data-ds-dark-theme] .evidence-shell { background: radial-gradient(ellipse 70% 42% at 80% 0%, rgba(128, 160, 255, 0.12), transparent 60%), #070d18; }',
  '.evidence-banner { max-width: 1040px; margin: 0 auto 12px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; color: #526178; font-size: 12px; line-height: 1.5; }',
  '.evidence-banner strong { color: #24324a; font-weight: 650; letter-spacing: 0.01em; }',
  'body[data-ds-dark-theme] .evidence-banner { color: #9fb0ca; }',
  'body[data-ds-dark-theme] .evidence-banner strong { color: #dce7f8; }',
  '.evidence-stage { max-width: 1040px; margin: 0 auto; }',
  '@media (max-width: 640px) { .evidence-shell { padding: 10px 6px 26px; } .evidence-banner { padding: 0 4px; font-size: 10.5px; gap: 2px 8px; } .evidence-banner strong { font-size: 11px; } }',
].join('\n');

function buildHtml(bundleCode) {
  const mockPageJs = readFileSync(join(here, 'fixtures', 'observability-browser-mock.js'), 'utf8');
  const themeRaw = readFileSync(join(repo, 'src', 'client', 'ThemeTokens.module.css'), 'utf8');
  const themeCss = themeRaw.replace(':global(body[data-ds-dark-theme]) .porcelainScope', 'body[data-ds-dark-theme] .porcelainScope');
  const obsCss = readFileSync(join(repo, 'src', 'client', 'Observability.module.css'), 'utf8');
  // The real CSS module is authored with identity class names; the harness proxy maps css.name -> name.
  const safe = (text) => text.replace(/<\/script/gi, '<\\/script');
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>AgentTeams observability evidence harness</title>',
    '<style>', hostShimCss, themeCss, obsCss, '</style></head><body>',
    '<div class="evidence-shell">',
    '<div class="evidence-banner"><strong>AgentTeams runtime observability — evidence harness</strong><span>Mock host shell · synthetic API fixture · not real Desktop or backend data</span></div>',
    '<div id="stage" class="porcelainScope evidence-stage"></div>',
    '</div>',
    '<script>window.__OBS_FIXTURE = ' + safe(JSON.stringify(fixture)) + ';</script>',
    '<script>', mockPageJs, '</script>',
    '<script>', safe(bundleCode), '</script>',
    '</body></html>',
  ].join('\n');
}

const playwright = loadPlaywright();
const browser = await playwright.chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox', '--disable-gpu'] });
const context = await browser.newContext({ viewport: { width: 1360, height: 960 }, deviceScaleFactor: 1, acceptDownloads: true, locale: 'en-US' });
const page = await context.newPage();
const pageErrors = [];
page.setDefaultTimeout(6000);
page.on('pageerror', error => { pageErrors.push(String(error)); process.stderr.write('PAGEERROR ' + String(error) + '\n'); });
page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') process.stderr.write('CONSOLE ' + message.type() + ' ' + message.text().slice(0, 500) + '\n'); });
process.stderr.write('loading playwright and bundling...\n');
const bundleCode = await bundleComponent();
process.stderr.write('bundle bytes=' + bundleCode.length + '\n');
await page.setContent(buildHtml(bundleCode), { waitUntil: 'load' });
process.stderr.write('page loaded\n');
await page.waitForFunction(() => Boolean(window.__ObsEvidence));

const checks = [];
const screenshots = [];
function check(name, condition, detail) {
  const item = { name, status: condition ? 'passed' : 'failed' };
  if (condition) { if (detail !== undefined) item.detail = detail; }
  else { item.detail = detail === undefined ? 'assertion false' : String(detail); process.stderr.write('FAIL ' + name + ' — ' + item.detail + '\n'); }
  checks.push(item);
  return condition;
}
async function shot(name, options) {
  const opts = options || {};
  const path = join(outDir, name);
  await page.screenshot({ path, fullPage: opts.fullPage === true });
  screenshots.push(name);
  return path;
}
function mode(overrides) {
  return Object.assign({ overview: null, traces: null, tracesMore: null, exports: { traces: null, budget: null }, budgetDisabled: false, costUnavailable: false, tracingDisabled: false, diagnosticsWarn: false, delayMs: 0 }, overrides || {});
}
async function resetMock(overrides) { await page.evaluate(next => { window.__mockReset(); Object.assign(window.__mock.mode, next); }, mode(overrides)); }
async function patchMode(overrides) { await page.evaluate(next => { Object.assign(window.__mock.mode, next); }, overrides); }
async function calls() { return page.evaluate(() => window.__mock.calls.map(call => JSON.parse(JSON.stringify(call)))); }
async function mount(options) {
  const opts = Object.assign({ lang: 'en', pollMs: 60000, active: true }, options || {});
  await page.evaluate(input => {
    window.__ObsEvidence.mount(document.getElementById('stage'), { lang: input.lang, props: { teamId: input.teamId, sessionId: input.sessionId, active: input.active, pollMs: input.pollMs, memberOptions: ['mem-alice', 'mem-bob', 'mem-carol'], taskOptions: ['t4', 't5', 't6'] } });
  }, { lang: opts.lang, pollMs: opts.pollMs, active: opts.active, teamId: DEMO.teamId, sessionId: DEMO.sessionId });
}
async function waitReady() {
  await page.waitForSelector('[data-obs-status]');
  await page.waitForSelector('[data-obs-trace-count]');
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-obs-refresh]');
    const updated = document.querySelector('[data-obs-updated]');
    return Boolean(button && !button.disabled && updated && updated.getAttribute('data-obs-updated') === 'true');
  });
}
async function text(selector) { return page.locator(selector).first().innerText(); }
async function attr(selector, name) { return page.locator(selector).first().getAttribute(name); }
async function count(selector) { return page.locator(selector).count(); }
async function scrollTo(selector) { await page.evaluate(sel => { const node = document.querySelector(sel); if (node) node.scrollIntoView({ block: 'start' }); }, selector); await page.waitForTimeout(120); }
async function settle(ms) { await page.waitForTimeout(ms || 120); }
async function seqs() { return page.locator('[data-trace-seq]').evaluateAll(nodes => nodes.map(node => Number(node.getAttribute('data-trace-seq')))); }
async function phase(name, fn) {
  try { await fn(); } catch (error) {
    checks.push({ name: 'phase: ' + name, status: 'failed', detail: String(error && error.stack ? error.stack.split('\n').slice(0, 4).join(' / ') : error) });
    process.stderr.write('PHASE ERROR ' + name + ': ' + String(error) + '\n');
  }
}

// Phase 1: desktop EN live dashboard, loading state, data fidelity, redaction.
await phase('desktop-en-overview', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'));
  await resetMock({ delayMs: 1400 });
  await mount();
  await page.waitForSelector('[data-team-observability]');
  // Wait until both in-flight requests are actually recorded and React has painted the loading state.
  await page.waitForFunction(() => window.__mock.calls.length >= 2 && document.querySelector('[data-obs-updated]') && document.querySelector('[data-obs-updated]').getAttribute('data-obs-updated') === 'false');
  await page.waitForSelector('[data-team-observability] [role="status"]');
  const loadingText = await text('[data-obs-updated]');
  const loadingBody = await page.locator('[data-team-observability]').innerText();
  check('loading state is announced before the first response', loadingText.includes('Loading observability data') && loadingBody.includes('Loading observability data') === false || loadingText.includes('Loading observability data'), loadingText);
  check('loading status is shown while waiting for the first response', loadingBody.includes('Loading observability data') && (await count('[data-team-observability] .loading')) === 2, loadingBody.replace(/\s+/g, ' ').slice(0, 180));
  check('refresh is disabled and aria-busy while loading', (await page.locator('[data-obs-refresh]').isDisabled()) && (await attr('[data-obs-refresh]', 'aria-busy')) === 'true');
  await shot('desktop-en-loading.png');
  await waitReady();
  await patchMode({ delayMs: 0 });
  const initialCalls = await calls();
  check('initial live mount fetches overview and traces exactly once each', initialCalls.length === 2 && initialCalls[0].kind === 'overview' && initialCalls[1].kind === 'traces', initialCalls.map(c => c.kind + ' ' + c.url).join(' | '));
  check('API transport is same-origin GET with accept JSON and no-store cache', initialCalls.every(c => c.method === 'GET' && c.headers && c.headers.accept === 'application/json' && c.cache === 'no-store') && initialCalls.every(c => c.pathname === '/plugins/dsh-agent-teams/observability'));
  check('API requests carry sessionId/teamId and the requested view', initialCalls[0].params.sessionId === DEMO.sessionId && initialCalls[0].params.teamId === DEMO.teamId && initialCalls[0].params.view === 'overview' && initialCalls[1].params.view === 'traces' && !('cursor' in initialCalls[1].params));
  check('updated status and enabled refresh appear after load', (await attr('[data-obs-updated]', 'data-obs-updated')) === 'true' && !(await page.locator('[data-obs-refresh]').isDisabled()));
  check('status and warning-level budget render from the overview', (await attr('[data-obs-budget]', 'data-obs-budget')) === 'enabled' && (await attr('[data-obs-budget]', 'data-obs-budget-state')) === 'warning' && (await count('[data-obs-status]')) === 1);
  const estimated = await text('[data-obs-estimated-cost]');
  check('estimated cost preserves exact decimal without claiming a bill', estimated === '$1.2345' && (await attr('[data-obs-estimated-cost]', 'data-obs-estimated-cost')) === 'value', estimated);
  const cards = {};
  for (const name of ['tokens', 'requests', 'priced', 'unpriced']) cards[name] = await text('[data-obs-card="' + name + '"]');
  check('token total is grouped (170,000) and unpriced tokens are visible', cards.tokens.includes('170,000') && cards.unpriced.includes('3,250') && (await attr('[data-obs-card="unpriced"]', 'data-obs-unpriced')) === 'yes', JSON.stringify(cards));
  check('request count (18) and priced tokens (166,750) are shown', cards.requests.includes('18') && cards.priced.includes('166,750'));
  check('incomplete cost reasons are listed instead of hidden', (await count('[data-obs-incomplete] li[data-incomplete-reason]')) >= 1 && (await text('[data-obs-incomplete]')).toLowerCase().includes('unpriced'), await text('[data-obs-incomplete]'));
  const scopes = await page.locator('[data-obs-scope-card]').evaluateAll(nodes => nodes.map(n => ({ scope: n.getAttribute('data-obs-scope-card'), state: n.getAttribute('data-obs-scope-state'), text: n.innerText })));
  check('three active scopes render with ok/warning/exhausted states', scopes.length === 3 && scopes.map(s => s.scope + ':' + s.state).join(',') === 'team:warning,project:exhausted,day:ok', scopes.map(s => s.scope + ':' + s.state).join(','));
  const teamMeters = await page.locator('[data-obs-scope-card="team"] [role="meter"]').evaluateAll(nodes => nodes.map(n => ({ now: n.getAttribute('aria-valuenow'), min: n.getAttribute('aria-valuemin'), max: n.getAttribute('aria-valuemax'), level: n.firstElementChild && n.firstElementChild.getAttribute('data-level'), width: n.firstElementChild && n.firstElementChild.style.width, label: n.getAttribute('aria-label') })));
  check('team token and cost meters expose bounded ARIA values (85%, 62%) with warning level on tokens', teamMeters.length === 2 && teamMeters[0].min === '0' && teamMeters[0].max === '100' && teamMeters[0].now === '85' && teamMeters[0].level === 'warning' && teamMeters[0].width === '85%' && teamMeters[1].now === '62' && teamMeters[1].level === 'ok', JSON.stringify(teamMeters));
  const projectMeters = await page.locator('[data-obs-scope-card="project"] [role="meter"]').evaluateAll(nodes => nodes.map(n => ({ now: n.getAttribute('aria-valuenow'), level: n.firstElementChild && n.firstElementChild.getAttribute('data-level'), width: n.firstElementChild && n.firstElementChild.style.width, card: n.closest('[data-obs-scope-card]').innerText })));
  check('exhausted project usage clamps the meter at 100% while the card shows over-budget percentage', projectMeters.length === 1 && projectMeters[0].now === '100' && projectMeters[0].level === 'exhausted' && projectMeters[0].width === '100%' && /\b113%/.test(projectMeters[0].card), JSON.stringify(projectMeters.map(m => ({ now: m.now, level: m.level, width: m.width, has113: /\b113%/.test(m.card) }))));
  const actions = await page.locator('[data-obs-action]').evaluateAll(nodes => nodes.map(n => ({ kind: n.getAttribute('data-obs-action'), state: n.getAttribute('data-obs-action-state'), text: n.innerText })));
  check('budget action history shows downgrade_model/warning and pause/exhausted with suggested model', actions.length === 2 && actions[0].kind === 'downgrade_model' && actions[0].state === 'warning' && actions[0].text.includes('deepseek-chat-lite') && actions[1].kind === 'pause' && actions[1].state === 'exhausted', actions.map(a => a.kind + ':' + a.state).join(','));
  const dayRows = await count('[data-obs-day]');
  const modelRows = await page.locator('[data-obs-model]').evaluateAll(nodes => nodes.map(n => n.innerText));
  check('daily usage table has active and previous days; model table marks an unpriced model unavailable', dayRows === 2 && modelRows.length === 2 && modelRows.some(row => row.includes('deepseek-reasoner') && row.includes('—')), modelRows.join(' || ').slice(0, 260));
  const requestInfo = await page.locator('[data-obs-request-source]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-obs-request-source')));
  const firstRequest = await page.locator('[data-obs-requests] li').first().innerText();
  check('recent requests are newest-first, capped at 12, and distinguish estimated sources', requestInfo.length === 12 && requestInfo[0] === 'actual' && firstRequest.includes('req-014') && requestInfo.includes('estimate') && requestInfo.filter(s => s === 'actual').length === 10, requestInfo.join(','));
  const statusText = await text('[data-obs-status]');
  check('runtime status lists a redacted budget poll diagnostic', (await count('[data-obs-diagnostic-code="budget_poll_failed"]')) === 1 && statusText.includes('authorization: [redacted]') && statusText.includes('api_key=[redacted]') && !statusText.includes('Bearer demo-budget-poll-secret'), 'diagnostic code and redacted credential markers');
  check('status shows current and other-root evaluations, notice, and polling meta', (await count('[data-obs-evaluation-root="current"]')) === 1 && (await count('[data-obs-evaluation-root="other"]')) === 1 && (await count('[data-obs-notice="downgrade_model"]')) === 1 && statusText.includes('Evaluator: running') && statusText.includes('Last poll: 2026-12-31 11:59:59 UTC') && statusText.includes('Every 5s') && statusText.includes('Actions: act-001, act-002') && statusText.includes('E:/other-state/agent-teams'), 'both evaluation roots, downgrade notice, and last-poll/interval metadata');
  const rows = await seqs();
  check('trace timeline renders the first four records in order for kinds model/tool/retry/approval', rows.join(',') === '101,102,103,104', rows.join(','));
  const recordInfo = await page.locator('[data-trace-seq]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-trace-seq') + ':' + n.getAttribute('data-trace-kind') + ':' + n.getAttribute('data-trace-status')));
  check('trace kind/status attributes match contract data', recordInfo.join(',') === '101:model:ok,102:tool:error,103:retry:pending,104:approval:cancelled', recordInfo.join(','));
  const traceText = await text('[data-obs-traces]');
  const allText = await text('[data-team-observability]');
  check('redaction removes every synthetic secret from rendered status and trace text', ![DEMO.dummySecret, 'demo-secret-value-0001', 'demo-budget-poll-secret-0002', 'demo-poll-secret-0003'].some(secret => allText.includes(secret)), 'checked 4 synthetic secret markers');
  // Closed <details> are excluded from innerText, so inspect textContent here; the keyboard phase below expands them and checks visible redaction.
  const traceDomText = await page.locator('[data-obs-traces]').evaluate(el => el.textContent || '');
  check('redaction leaves [redacted] markers inside collapsed trace metadata', traceDomText.includes('[redacted]') && traceDomText.includes('[redacted-key]') && !traceDomText.includes('api_key=demo-secret') && !traceDomText.includes('demo-secret-value-0001'), 'DOM textContent of collapsed trace details');
  check('trace count tag and load-more affordance reflect page one', (await text('[data-obs-trace-count]')).includes('4') && (await count('[data-obs-load-more]')) === 1 && (await attr('[data-obs-export="traces"]', 'disabled')) === null && (await attr('[data-obs-export="budget"]', 'disabled')) === null);
  check('clean trace diagnostics are shown after the timeline', (await attr('[data-obs-trace-diagnostics]', 'data-obs-diagnostics-warn')) === 'false' && (await text('[data-obs-trace-diagnostics]')) === 'Scanned 2 segments, 180 lines · corrupt 0 · oversize 0 · out-of-order 0');
  check('no raw locale keys or unresolved placeholders are visible in EN', !/obs\.[a-z]/.test(allText) && !/\{[a-zA-Z]+\}/.test(allText));
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('desktop-en-overview.png', { fullPage: true });
  await shot('desktop-en-top.png');
  await scrollTo('[data-obs-budget]');
  await shot('desktop-en-budget.png');
  await scrollTo('[data-obs-traces]');
  await shot('desktop-en-traces.png');
});

// Phase 2: keyboard expansion, filters, invalid input, empty result, reset.
await phase('desktop-keyboard-and-filters', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await resetMock();
  await mount();
  await waitReady();
  const labels = await page.locator('form').first().locator('label[for]').evaluateAll(nodes => nodes.map(n => ({ for: n.getAttribute('for'), text: n.innerText })));
  check('all six trace text-filter labels resolve to localized copy, not raw keys', ['memberId', 'taskId', 'attemptId', 'requestId', 'spanId', 'parentSpanId'].every(suffix => labels.some(l => l.for.endsWith('-' + suffix) && l.text.trim().length > 0 && !l.text.startsWith('obs.'))), labels.map(l => l.text).join(' | '));
  check('filter text field labels include Member ID, Task ID and Span ID in EN', ['Member ID', 'Task ID', 'Span ID'].every(expect => labels.some(l => l.text === expect)));
  const summary102 = page.locator('[data-trace-seq="102"] summary');
  await summary102.focus();
  check('details summary is keyboard focusable', await summary102.evaluate(el => document.activeElement === el));
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-trace-seq="102"] details[open]');
  const detail102 = await text('[data-trace-seq="102"]');
  check('Enter expands event details showing correlation IDs and redacted metadata', detail102.includes('E_TOOL_TIMEOUT') && detail102.includes('req-102') && detail102.includes('attempt-b1') && detail102.includes('span-101') && detail102.includes('[redacted]') && !detail102.includes('demo-secret-value-0001') && !detail102.includes(DEMO.dummySecret), detail102.replace(/\s+/g, ' ').slice(0, 240));
  const metaKeys = await page.locator('[data-trace-seq="102"] [data-obs-meta-key]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-obs-meta-key')));
  check('expanded metadata preserves unknown keys verbatim alongside labeled keys', metaKeys.includes('phase') && metaKeys.includes('errorCode') && metaKeys.includes('detail'), metaKeys.join(','));
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-trace-seq="102"]');
  await shot('desktop-en-trace-details.png');
  const kindModel = page.locator('[data-obs-traces] input[type="checkbox"]').first();
  await kindModel.focus();
  await page.keyboard.press('Space');
  check('Space toggles the Model kind checkbox', await kindModel.isChecked());
  const apply = page.locator('[data-obs-filter-apply]');
  await apply.focus();
  const beforeApply = (await calls()).length;
  await page.keyboard.press('Enter');
  await page.waitForFunction(n => window.__mock.calls.length > n, beforeApply);
  await page.waitForFunction(() => document.querySelectorAll('[data-trace-seq]').length === 1 && document.querySelector('[data-trace-seq]') && document.querySelector('[data-trace-seq]').getAttribute('data-trace-seq') === '101');
  const afterApply = await calls();
  const filterCall = afterApply[afterApply.length - 1];
  check('Enter on Apply refetches traces only with canonical kinds=model (label bug regression)', afterApply.length === beforeApply + 1 && filterCall.kind === 'traces' && filterCall.params.kinds === 'model' && !('statuses' in filterCall.params) && filterCall.params.view === 'traces', filterCall.url);
  check('filtered result shows only the matching model event and no stale load-more control', (await seqs()).join(',') === '101' && (await count('[data-obs-load-more]')) === 0 && (await text('[data-obs-trace-count]')).includes('1'));
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-obs-traces]');
  await shot('desktop-en-filter-model.png');
  await page.locator('[data-obs-filter-reset]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-trace-seq]').length === 4);
  await page.locator('input[id$="-memberId"]').fill('mem-bob');
  const beforeMember = (await calls()).length;
  await page.locator('[data-obs-filter-apply]').click();
  await page.waitForFunction(n => window.__mock.calls.length > n, beforeMember);
  await page.waitForFunction(() => document.querySelectorAll('[data-trace-seq]').length === 3);
  const memberCall = (await calls()).slice(-1)[0];
  check('Member ID filter sends memberId=mem-bob and renders only that member trace chain', memberCall.params.memberId === 'mem-bob' && (await seqs()).join(',') === '102,103,104' && (await page.locator('input[id$="-memberId"]').inputValue()) === 'mem-bob', memberCall.url);
  await page.locator('input[id$="-from"]').fill('2026-12-31T12:00');
  await page.locator('input[id$="-to"]').fill('2026-12-31T11:00');
  const beforeInvalid = (await calls()).length;
  await page.locator('[data-obs-filter-apply]').click();
  await page.waitForSelector('[data-obs-filter-error="rangeInverted"]');
  const errorInfo = await page.evaluate(() => { const err = document.querySelector('[data-obs-filter-error]'); const to = document.querySelector('input[id$="-to"]'); return { role: err && err.getAttribute('role'), id: err && err.id, describedBy: to && to.getAttribute('aria-describedby'), invalid: to && to.getAttribute('aria-invalid'), text: err && err.innerText }; });
  check('inverted range is rejected client-side with no extra API call', (await calls()).length === beforeInvalid);
  check('range error is an accessible alert wired to the invalid field', errorInfo.role === 'alert' && errorInfo.describedBy === errorInfo.id && errorInfo.invalid === 'true' && errorInfo.text.length > 0, JSON.stringify(errorInfo));
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-obs-traces]');
  await shot('desktop-en-filter-error.png');
  await page.locator('[data-obs-filter-reset]').click();
  await page.waitForFunction(() => !document.querySelector('[data-obs-filter-error]') && document.querySelectorAll('[data-trace-seq]').length === 4);
  check('Reset clears the invalid fields/error and refetches unfiltered traces', (await page.locator('input[id$="-memberId"]').inputValue()) === '' && (await page.locator('input[id$="-to"]').inputValue()) === '' && !('memberId' in (await calls()).slice(-1)[0].params));
  await page.locator('[data-obs-traces] input[type="checkbox"]').first().check();
  const boxes = page.locator('[data-obs-traces] fieldset').nth(1).locator('input[type="checkbox"]');
  await boxes.nth(1).check();
  const beforeEmpty = (await calls()).length;
  await page.locator('[data-obs-filter-apply]').click();
  await page.waitForFunction(n => window.__mock.calls.length > n, beforeEmpty);
  await page.waitForSelector('[data-obs-trace-empty]');
  check('empty filtered result explains the mismatch instead of showing unfiltered records', (await text('[data-obs-trace-empty]')) === 'No trace events match the current filters.' && (await count('[data-trace-seq]')) === 0 && (await count('[data-obs-load-more]')) === 0);
  const emptyCall = (await calls()).slice(-1)[0];
  check('combined filter sends canonical kinds/statuses values', emptyCall.params.kinds === 'model' && emptyCall.params.statuses === 'error', emptyCall.url);
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-obs-traces]');
  await shot('desktop-en-filtered-empty.png');
  await page.locator('[data-obs-filter-reset]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-trace-seq]').length === 4);
});

// Phase 3: pagination, load-more failure/recovery, refresh merge.
await phase('desktop-pagination', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await resetMock();
  await mount();
  await waitReady();
  await patchMode({ tracesMore: { status: 503, code: 'lock_timeout' } });
  await page.locator('[data-obs-load-more]').click();
  await page.waitForSelector('[data-obs-more-error="lock_timeout"]');
  const moreError = await text('[data-obs-more-error]');
  check('load-more failure keeps the existing four events and localizes the error', (await seqs()).join(',') === '101,102,103,104' && (await count('[data-obs-load-more]')) === 1 && (await attr('[data-obs-more-error]', 'role')) === 'alert' && (await attr('[data-obs-more-error]', 'data-obs-more-error')) === 'lock_timeout' && moreError.includes('Could not load more: Timed out waiting for the data file. Try again.'), moreError);
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-trace-seq="101"]');
  await shot('desktop-en-load-more-error.png');
  await patchMode({ tracesMore: null });
  await page.locator('[data-obs-load-more]').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-trace-seq]').length === 7);
  const allSeqs = await seqs();
  const moreCall = (await calls()).filter(c => c.kind === 'tracesMore').slice(-1)[0];
  check('retrying load-more sends cursor=cursor-demo-2 and appends seq 105-107 ascending', allSeqs.join(',') === '101,102,103,104,105,106,107' && moreCall.params.cursor === 'cursor-demo-2', allSeqs.join(','));
  check('paginated status trace budget action is shown as status/skipped', (await attr('[data-trace-seq="106"]', 'data-trace-kind')) === 'status' && (await attr('[data-trace-seq="106"]', 'data-trace-status')) === 'skipped' && (await text('[data-trace-seq="106"]')).includes('budget-downgrade_model'));
  check('load-more error clears and button disappears when hasMore becomes false', (await count('[data-obs-more-error]')) === 0 && (await count('[data-obs-load-more]')) === 0 && (await text('[data-obs-trace-count]')).includes('7'));
  const beforeRefresh = (await calls()).length;
  await page.locator('[data-obs-refresh]').click();
  await page.waitForFunction(n => window.__mock.calls.slice(n).filter(c => c.kind === 'overview').length >= 1 && window.__mock.calls.slice(n).filter(c => c.kind === 'traces').length >= 1, beforeRefresh);
  await page.waitForFunction(() => { const b = document.querySelector('[data-obs-refresh]'); return b && !b.disabled; });
  await settle(180);
  const afterRefreshSeqs = await seqs();
  const traceRefresh = (await calls()).slice(beforeRefresh).find(c => c.kind === 'traces');
  check('Refresh after pagination refetches page one without cursor but keeps all 7 loaded events ascending', traceRefresh && !('cursor' in traceRefresh.params) && afterRefreshSeqs.join(',') === '101,102,103,104,105,106,107', afterRefreshSeqs.join(','));
  check('merged feed does not resurrect load-more after a page-one refresh', (await count('[data-obs-load-more]')) === 0 && (await text('[data-obs-trace-count]')).includes('7'));
});

// Phase 4: exports through real browser blob downloads, failures, retry.
await phase('exports', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await resetMock();
  await mount();
  await waitReady();
  const [traceDownload] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.locator('[data-obs-export="traces"]').click()]);
  const traceBody = readFileSync(await traceDownload.path(), 'utf8');
  await page.waitForSelector('[data-obs-export-notice="traces"]');
  const traceExportCall = (await calls()).find(c => c.kind === 'exportTraces');
  check('trace export downloads the server-named JSON file with the synthetic 7-event body', traceDownload.suggestedFilename() === 'agent-teams-traces-demo.json' && traceBody === fixture.traceExportText && traceExportCall && traceExportCall.params.sessionId === DEMO.sessionId && traceExportCall.params.teamId === DEMO.teamId, traceDownload.suggestedFilename() + ' bytes=' + traceBody.length);
  check('trace export exposes localized success notice with filename and event count', (await text('[data-obs-export-notice="traces"]')).includes('agent-teams-traces-demo.json') && (await text('[data-obs-export-notice="traces"]')).includes('7'), await text('[data-obs-export-notice="traces"]'));
  await patchMode({ exports: { traces: { status: 503, code: 'lock_timeout' }, budget: { status: 503, code: 'budget_lock_timeout' } } });
  await page.locator('[data-obs-export="traces"]').click();
  await page.waitForSelector('[data-obs-export-error="lock_timeout"]');
  const traceExportError = await text('[data-obs-export-error="lock_timeout"]');
  check('trace export failure is an accessible localized alert carrying the error code attribute', (await attr('[data-obs-export-error="lock_timeout"]', 'role')) === 'alert' && traceExportError.includes('Export failed: Timed out waiting for the data file. Try again.') && (await page.locator('[data-obs-export="traces"]').isEnabled()), traceExportError);
  await page.locator('[data-obs-export="budget"]').click();
  await page.waitForSelector('[data-obs-export-error="budget_lock_timeout"]');
  const budgetExportError = await text('[data-obs-export-error="budget_lock_timeout"]');
  check('budget export failure is shown independently and the button recovers', budgetExportError.includes('Export failed: Timed out waiting for the budget ledger. Try again.') && (await attr('[data-obs-export-error="budget_lock_timeout"]', 'role')) === 'alert' && (await count('[data-obs-export-error="lock_timeout"]')) === 1 && (await page.locator('[data-obs-export="budget"]').isEnabled()), budgetExportError);
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-obs-budget]');
  await shot('desktop-en-export-errors.png');
  await patchMode({ exports: { traces: null, budget: null } });
  const [budgetDownload] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.locator('[data-obs-export="budget"]').click()]);
  const budgetBody = readFileSync(await budgetDownload.path(), 'utf8');
  await page.waitForSelector('[data-obs-export-notice="budget"]');
  check('retrying budget export downloads the server-named report matching the mocked payload', budgetDownload.suggestedFilename() === 'agent-teams-budget-demo.json' && budgetBody === fixture.budgetExportText && (await text('[data-obs-export-notice="budget"]')).includes('agent-teams-budget-demo.json'), budgetDownload.suggestedFilename() + ' bytes=' + budgetBody.length);
});

// Phase 5: hard errors, stale retention, retry/network recovery.
await phase('errors-and-stale', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await resetMock({ overview: { status: 503, code: 'lock_timeout' } });
  await mount();
  await page.waitForSelector('[data-obs-error="lock_timeout"]');
  const hard = await page.evaluate(() => { const el = document.querySelector('[data-obs-error]'); return { role: el.getAttribute('role'), text: el.innerText, hasStatus: Boolean(document.querySelector('[data-obs-status]')), stale: el.getAttribute('data-obs-stale') }; });
  check('hard overview failure shows an accessible localized lock-timeout guidance and code', hard.role === 'alert' && hard.text.includes('lock_timeout') && hard.text.toLowerCase().includes('lock') && hard.hasStatus === false && hard.stale === null, hard.text.replace(/\s+/g, ' ').slice(0, 220));
  await page.waitForSelector('[data-obs-trace-count]');
  await settle();
  await shot('desktop-en-hard-error.png');
  await patchMode({ overview: null });
  await page.locator('[data-obs-error="lock_timeout"] button').click();
  await waitReady();
  check('Retry after a hard overview error recovers status and budget data', (await count('[data-obs-status]')) === 1 && (await count('[data-obs-error]')) === 0 && (await attr('[data-obs-budget]', 'data-obs-budget')) === 'enabled');
  await patchMode({ overview: { status: 503, code: 'lock_timeout' }, traces: { status: 500, code: 'internal_error' } });
  const beforeStale = (await calls()).length;
  await page.locator('[data-obs-refresh]').click();
  await page.waitForFunction(n => window.__mock.calls.slice(n).length >= 2, beforeStale);
  await page.waitForSelector('[data-obs-error="lock_timeout"][data-obs-stale="true"]');
  await page.waitForSelector('[data-obs-trace-stale][data-obs-error="internal_error"]');
  const staleOverview = await page.evaluate(() => { const el = document.querySelector('[data-obs-error="lock_timeout"]'); return { role: el.getAttribute('role'), text: el.innerText }; });
  const staleTrace = await page.evaluate(() => { const el = document.querySelector('[data-obs-trace-stale]'); return { role: el.getAttribute('role'), text: el.innerText }; });
  check('stale overview is a polite status notice stating last successful data is retained', staleOverview.role === 'status' && staleOverview.text.includes('Refresh failed; showing the last successful data.') && staleOverview.text.includes('lock_timeout'), staleOverview.text.replace(/\s+/g, ' ').slice(0, 220));
  check('stale overview keeps prior status, budget and cost cards visible', (await count('[data-obs-status]')) === 1 && (await count('[data-obs-budget="enabled"]')) === 1 && (await text('[data-obs-estimated-cost]')) === '$1.2345');
  check('stale trace refresh is a polite status notice distinct from a hard error and retains the four events', staleTrace.role === 'status' && staleTrace.text.includes('Trace refresh failed; showing the last successfully fetched events.') && staleTrace.text.includes('Internal server error. Try again later.') && (await attr('[data-obs-trace-stale]', 'data-obs-error')) === 'internal_error' && (await seqs()).join(',') === '101,102,103,104', staleTrace.text.replace(/\s+/g, ' ').slice(0, 180));
  check('refresh control returns to enabled after both stale failures settle', await page.locator('[data-obs-refresh]').isEnabled());
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('desktop-en-stale.png');
  await scrollTo('[data-obs-trace-stale]');
  await shot('desktop-en-trace-stale.png');
  await patchMode({ overview: null, traces: null });
  const beforeRecover = (await calls()).length;
  await page.locator('[data-obs-error="lock_timeout"][data-obs-stale="true"] button').click();
  // Keyboard activation: the spinning header indicator makes pointer stability checks flaky in this headless harness.
  const staleTraceRetry = page.locator('[data-obs-trace-stale] button');
  await staleTraceRetry.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-obs-stale="true"]') && !document.querySelector('[data-obs-trace-stale]'));
  await page.waitForFunction(() => { const b = document.querySelector('[data-obs-refresh]'); return b && !b.disabled; });
  await settle(180);
  check('Retry on both stale notices refetches and clears stale state while preserving data', (await calls()).slice(beforeRecover).filter(c => c.kind === 'overview').length >= 1 && (await calls()).slice(beforeRecover).filter(c => c.kind === 'traces').length >= 1 && (await count('[data-obs-status]')) === 1 && (await seqs()).join(',') === '101,102,103,104');
  await patchMode({ overview: { network: true } });
  await page.locator('[data-obs-refresh]').click();
  await page.waitForSelector('[data-obs-error="network"][data-obs-stale="true"]');
  const networkError = await text('[data-obs-error="network"]');
  check('transport failure maps to the localized network error code while retaining data', networkError.includes('Could not reach the server. Check your connection and try again.') && networkError.includes('network') && (await count('[data-obs-status]')) === 1, networkError.replace(/\s+/g, ' ').slice(0, 180));
  await patchMode({ overview: null });
  await page.locator('[data-obs-error="network"] button').click();
  await page.waitForFunction(() => !document.querySelector('[data-obs-error]') && document.querySelector('[data-obs-status]'));
  await resetMock({ traces: { status: 503, code: 'lock_timeout' } });
  await mount();
  await page.waitForSelector('[data-obs-status]');
  await page.waitForSelector('[data-obs-traces] [data-obs-error="lock_timeout"]');
  const traceHard = await page.evaluate(() => { const el = document.querySelector('[data-obs-traces] [data-obs-error]'); return { role: el.getAttribute('role'), text: el.innerText, stale: el.getAttribute('data-obs-stale') }; });
  check('overview can succeed while trace loading alone shows a hard error with no fabricated events', traceHard.role === 'alert' && traceHard.stale === null && (await count('[data-trace-seq]')) === 0 && (await count('[data-obs-trace-count]')) === 0 && (await count('[data-obs-status]')) === 1);
  await patchMode({ traces: null });
  await page.locator('[data-obs-traces] [role="alert"][data-obs-error="lock_timeout"] button').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-trace-seq]').length === 4);
  check('Retry inside the trace section recovers the timeline independently', (await count('[data-obs-traces] [data-obs-error]')) === 0 && (await seqs()).join(',') === '101,102,103,104');
});

// Phase 6: cost unavailable, budget/tracing disabled, diagnostic warnings.
await phase('budget-unavailable-disabled-warnings', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await resetMock({ costUnavailable: true });
  await mount();
  await waitReady();
  const unavailable = await text('[data-obs-estimated-cost]');
  check('unavailable rate card renders "Unavailable (no applicable rates)", never $0', unavailable === 'Unavailable (no applicable rates)' && (await attr('[data-obs-estimated-cost]', 'data-obs-estimated-cost')) === 'unavailable' && (await attr('[data-obs-card="unpriced"]', 'data-obs-unpriced')) === 'yes');
  const reasons = await page.locator('[data-obs-incomplete] li[data-incomplete-reason]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-incomplete-reason')));
  check('unavailable estimate explains missing explicit rates and unpriced tokens', reasons.includes('no_explicit_rates') && reasons.includes('unpriced_tokens'), reasons.join(','));
  const unavailableText = await text('[data-obs-budget]');
  check('unavailable budget shows em dash for unpriced table rows instead of fabricating costs', unavailableText.includes('—') && !unavailableText.includes('$0.00'), await text('[data-obs-card="estimated-cost"]'));
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('desktop-en-cost-unavailable-top.png');
  await scrollTo('[data-obs-budget]');
  await shot('desktop-en-cost-unavailable.png');
  await resetMock({ budgetDisabled: true, tracingDisabled: true });
  await mount();
  await waitReady();
  check('disabled budget explains itself and removes budget cards/export control', (await count('[data-obs-budget="disabled"]')) === 1 && (await count('[data-obs-card="estimated-cost"]')) === 0 && (await count('[data-obs-export="budget"]')) === 0 && (await text('[data-obs-budget]')).length > 30);
  check('disabled tracing disables trace export and shows explicit unavailable info', (await page.locator('[data-obs-export="traces"]').isDisabled()) && (await count('[data-obs-trace-disabled]')) === 1 && (await count('[data-trace-seq]')) === 0);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('desktop-en-disabled-top.png');
  await scrollTo('[data-obs-budget]');
  await shot('desktop-en-budget-disabled.png');
  await scrollTo('[data-obs-traces]');
  await shot('desktop-en-tracing-disabled.png');
  await resetMock({ diagnosticsWarn: true });
  await mount();
  await waitReady();
  check('corrupt/oversize/out-of-order trace diagnostics use the warning presentation', (await attr('[data-obs-trace-diagnostics]', 'data-obs-diagnostics-warn')) === 'true' && (await text('[data-obs-trace-diagnostics]')) === 'Scanned 3 segments, 245 lines · corrupt 2 · oversize 1 · out-of-order 4', await text('[data-obs-trace-diagnostics]'));
  await page.evaluate(() => window.scrollTo(0, 0));
  await scrollTo('[data-obs-trace-diagnostics]');
  await shot('desktop-en-diagnostics-warn.png');
});

// Phase 7: polling cadence, focus/visibility handling, unmount cleanup.
const pollingSummary = {};
await phase('polling-lifecycle', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await resetMock();
  await mount({ pollMs: 400 });
  await waitReady();
  await page.waitForFunction(() => window.__mock.calls.filter(c => c.kind === 'overview').length >= 2, null, { timeout: 3500 });
  let snapshot = await calls();
  pollingSummary.afterPeriodicTick = { overview: snapshot.filter(c => c.kind === 'overview').length, traces: snapshot.filter(c => c.kind === 'traces').length };
  check('live polling refreshes overview and traces on the configured cadence', snapshot.filter(c => c.kind === 'overview').length >= 2 && snapshot.filter(c => c.kind === 'traces').length >= 2, JSON.stringify(pollingSummary.afterPeriodicTick));
  await page.waitForFunction(n => window.__mock.calls.filter(c => c.kind === 'overview').length > n, snapshot.filter(c => c.kind === 'overview').length, { timeout: 2000 });
  await settle(60);
  snapshot = await calls();
  const beforeFocus = { overview: snapshot.filter(c => c.kind === 'overview').length, traces: snapshot.filter(c => c.kind === 'traces').length };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(input => window.__mock.calls.filter(c => c.kind === 'overview').length >= input.overview + 1 && window.__mock.calls.filter(c => c.kind === 'traces').length >= input.traces + 1, beforeFocus, { timeout: 250 });
  pollingSummary.focus = { before: beforeFocus, after: (await calls()).reduce((acc, c) => { if (c.kind === 'overview' || c.kind === 'traces') acc[c.kind] = (acc[c.kind] || 0) + 1; return acc; }, {}) };
  check('window focus triggers an immediate refresh of both feeds', pollingSummary.focus.after.overview > beforeFocus.overview && pollingSummary.focus.after.traces > beforeFocus.traces, JSON.stringify(pollingSummary.focus));
  const hiddenProbe = await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); return document.hidden; });
  await settle(80);
  const hiddenStart = (await calls()).length;
  await settle(1250);
  const hiddenEnd = (await calls()).length;
  pollingSummary.hidden = { override: hiddenProbe, callsAtStart: hiddenStart, callsAfterThreeIntervals: hiddenEnd };
  check('no polling requests are issued while the document is hidden', hiddenProbe === true && hiddenEnd === hiddenStart, JSON.stringify(pollingSummary.hidden));
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(n => window.__mock.calls.length >= n + 2, hiddenEnd, { timeout: 1000 });
  pollingSummary.visibleAgain = (await calls()).length;
  check('returning to visible triggers an immediate refresh of both feeds', pollingSummary.visibleAgain >= hiddenEnd + 2, JSON.stringify(pollingSummary));
  await page.evaluate(() => { window.__ObsEvidence.unmount(); });
  await settle(120);
  const atUnmount = (await calls()).length;
  await settle(1250);
  const afterUnmount = (await calls()).length;
  pollingSummary.unmounted = { callsAtUnmount: atUnmount, callsAfterThreeIntervals: afterUnmount };
  check('unmount clears timers and listeners so no further requests arrive', afterUnmount === atUnmount, JSON.stringify(pollingSummary.unmounted));
  await resetMock();
  await mount({ active: false, pollMs: 120 });
  await settle(420);
  const inactive = { calls: (await calls()).length, nodes: await page.locator('#stage > *').count() };
  check('inactive live scope renders nothing and issues no requests or timers', inactive.calls === 0 && inactive.nodes === 0, JSON.stringify(inactive));
  pollingSummary.inactive = inactive;
});

// Phase 8: desktop ZH + dark theme visual evidence.
await phase('desktop-zh-and-dark', async () => {
  await page.setViewportSize({ width: 1360, height: 960 });
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'));
  await resetMock();
  await mount({ lang: 'zh' });
  await waitReady();
  const zhText = await text('[data-team-observability]');
  check('ZH carries localized title, refresh and budget/export controls', zhText.includes('运行观测') && zhText.includes('刷新') && zhText.includes('成本与预算') && zhText.includes('导出追踪包') && zhText.includes('导出预算报告'));
  check('ZH renders grouped counts, health, action kinds and scoped budgets', zhText.includes('预警') && zhText.includes('已耗尽') && zhText.includes('降级模型') && zhText.includes('暂停') && zhText.includes('按日') && zhText.includes('估算费用') && (await text('[data-obs-estimated-cost]')) === '$1.2345');
  check('ZH locale leaves no raw keys/unresolved placeholders and redacts secrets', !/obs\.[a-z]/.test(zhText) && !/\{[a-zA-Z]+\}/.test(zhText) && !zhText.includes('demo-budget-poll-secret-0002') && zhText.includes('[redacted]'));
  await page.locator('[data-trace-seq="102"] summary').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-trace-seq="102"] details[open]');
  const zhDetail = await text('[data-trace-seq="102"]');
  check('ZH localizes trace kind/status/details labels while keeping opaque IDs verbatim', zhDetail.includes('attempt-b1') && zhDetail.includes('[redacted]') && zhDetail.includes('工具') && zhDetail.includes('错误'), zhDetail.replace(/\s+/g, ' ').slice(0, 200));
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot('desktop-zh-overview.png', { fullPage: true });
  await shot('desktop-zh-top.png');
  await scrollTo('[data-obs-budget]');
  await shot('desktop-zh-budget.png');
  await scrollTo('[data-trace-seq="102"]');
  await shot('desktop-zh-trace-details.png');
  await resetMock();
  await mount({ lang: 'en' });
  await waitReady();
  await page.evaluate(() => { document.body.setAttribute('data-ds-dark-theme', ''); window.scrollTo(0, 0); });
  await settle(200);
  const darkColors = await page.evaluate(() => { const obs = document.querySelector('[data-team-observability]'); const title = obs.querySelector('h3'); const card = obs.querySelector('[data-obs-card="tokens"]'); return { bodyBg: getComputedStyle(document.body).backgroundColor, title: getComputedStyle(title).color, cardBg: getComputedStyle(card).backgroundColor }; });
  check('dark host-theme shim flows through tokens (dark page/title/card colors differ from light)', darkColors.title !== 'rgb(23, 34, 53)' && darkColors.cardBg !== 'rgb(255, 255, 255)', JSON.stringify(darkColors));
  await shot('desktop-en-dark-overview.png', { fullPage: true });
  await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'));
});

// Phase 9: 390px mobile layouts (EN + ZH), measured overflow, details open.
let mobileMeasurements = {};
await phase('mobile-390', async () => {
  const measure = () => page.evaluate(() => {
    const vw = window.innerWidth;
    const obs = document.querySelector('[data-team-observability]');
    const rect = obs.getBoundingClientRect();
    const wrapped = (el) => el.closest('.tableWrap') !== null;
    const offenders = [];
    for (const el of obs.querySelectorAll('*')) {
      if (wrapped(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.right > vw + 0.75 || r.left < -0.75) offenders.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 42), left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10 });
    }
    const tracks = (sel) => { const el = obs.querySelector(sel); return el ? getComputedStyle(el).gridTemplateColumns : null; };
    const wraps = Array.from(obs.querySelectorAll('.tableWrap')).map(el => ({ clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, within: el.getBoundingClientRect().right <= vw + 0.75 }));
    return {
      viewport: { width: vw, height: window.innerHeight },
      document: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth },
      panel: { left: Math.round(rect.left * 10) / 10, right: Math.round(rect.right * 10) / 10, width: Math.round(rect.width * 10) / 10 },
      horizontalDocumentOverflow: document.documentElement.scrollWidth > vw,
      panelWithinViewport: rect.left >= -0.75 && rect.right <= vw + 0.75,
      overflowingDescendants: offenders,
      overflowingDescendantCount: offenders.length,
      cardsColumns: tracks('.cards'), scopeColumns: tracks('.scopeList'), cardListColumns: tracks('.cardList'), textGridColumns: tracks('.textGrid'), timeGridColumns: tracks('.timeGrid'),
      tableWraps: wraps,
      traceRows: obs.querySelectorAll('[data-trace-seq]').length,
    };
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await resetMock();
  await mount({ lang: 'en' });
  await waitReady();
  await page.evaluate(() => window.scrollTo(0, 0));
  mobileMeasurements.enCollapsed = await measure();
  const mc = mobileMeasurements.enCollapsed;
  check('390px EN: no document or panel horizontal overflow; panel fills 378px inside shell', mc.document.scrollWidth === 390 && mc.horizontalDocumentOverflow === false && mc.panelWithinViewport === true && mc.panel.width === 378, JSON.stringify({ doc: mc.document, panel: mc.panel }));
  check('390px EN: every visible descendant stays inside viewport; only table cells scroll inside tableWrap', mc.overflowingDescendantCount === 0 && mc.tableWraps.length === 2 && mc.tableWraps.every(w => w.within === true), JSON.stringify({ offenders: mc.overflowingDescendants, wraps: mc.tableWraps }));
  check('390px EN responsive layout collapses to two cards columns, single-column scopes/lists, single-column filter grids', mc.cardsColumns.split(' ').length === 2 && mc.scopeColumns.split(' ').length === 1 && mc.cardListColumns.split(' ').length === 1 && mc.textGridColumns.split(' ').length === 1 && mc.timeGridColumns.split(' ').length === 1, JSON.stringify({ cards: mc.cardsColumns, scope: mc.scopeColumns, list: mc.cardListColumns, text: mc.textGridColumns, time: mc.timeGridColumns }));
  await shot('mobile-390-en-top.png');
  await shot('mobile-390-en-overview.png', { fullPage: true });
  await scrollTo('[data-obs-budget]');
  await shot('mobile-390-en-budget.png');
  await scrollTo('[data-obs-traces]');
  await shot('mobile-390-en-traces-filters.png');
  await page.locator('[data-trace-seq="102"] summary').focus();
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-trace-seq="102"] details[open]');
  mobileMeasurements.enExpanded = await measure();
  check('390px EN with details expanded: still zero overflowing descendants and intact table wrappers', mobileMeasurements.enExpanded.overflowingDescendantCount === 0 && mobileMeasurements.enExpanded.horizontalDocumentOverflow === false && mobileMeasurements.enExpanded.tableWraps.every(w => w.within === true), JSON.stringify(mobileMeasurements.enExpanded.overflowingDescendants));
  await scrollTo('[data-trace-seq="102"]');
  await shot('mobile-390-en-trace-details.png');
  await scrollTo('[data-obs-budget] [data-obs-scope-card="team"]');
  await shot('mobile-390-en-budget-meters.png');
  await resetMock();
  await mount({ lang: 'zh' });
  await waitReady();
  await page.evaluate(() => window.scrollTo(0, 0));
  mobileMeasurements.zhCollapsed = await measure();
  const zhc = mobileMeasurements.zhCollapsed;
  check('390px ZH: no overflow, two card columns and localized title remain visible', zhc.horizontalDocumentOverflow === false && zhc.panelWithinViewport === true && zhc.overflowingDescendantCount === 0 && zhc.cardsColumns.split(' ').length === 2 && (await text('[data-team-observability]')).includes('成本与预算'));
  await shot('mobile-390-zh-top.png');
  await shot('mobile-390-zh-overview.png', { fullPage: true });
  await scrollTo('[data-obs-budget]');
  await shot('mobile-390-zh-budget.png');
  await page.setViewportSize({ width: 360, height: 800 });
  await resetMock();
  await mount({ lang: 'en' });
  await waitReady();
  mobileMeasurements.en360 = await measure();
  check('360px EN guard: still no horizontal overflow', mobileMeasurements.en360.horizontalDocumentOverflow === false && mobileMeasurements.en360.panelWithinViewport === true && mobileMeasurements.en360.overflowingDescendantCount === 0, JSON.stringify({ doc: mobileMeasurements.en360.document, panel: mobileMeasurements.en360.panel, offenders: mobileMeasurements.en360.overflowingDescendants }));
  await page.setViewportSize({ width: 1360, height: 960 });
});

const failed = checks.filter(c => c.status === 'failed');
const passed = checks.length - failed.length;
const report = {
  status: failed.length === 0 && pageErrors.length === 0 ? 'passed' : 'failed',
  generatedAt: new Date().toISOString(),
  task: 't11',
  passed_assertions: passed,
  total_assertions: checks.length,
  failed_assertions: failed.length,
  checks,
  pageErrors,
  screenshots,
  redaction: {
    fixture: 'synthetic fixture embeds dummy secrets only',
    checked_markers: [DEMO.dummySecret, 'demo-secret-value-0001', 'demo-budget-poll-secret-0002', 'demo-poll-secret-0003'],
    observed: 'No synthetic secret marker appeared in rendered status, budget or trace text; redaction markers shown.',
  },
  polling: pollingSummary,
  mobile_measurements: mobileMeasurements,
  harness: {
    browser: 'Playwright cached Chromium build 1228 (headless)',
    executable: chromePath(),
    viewport_desktop: '1360x960',
    viewport_mobile: ['390x844', '360x800'],
    entry: 'lib/client/Observability.js (compiled by tsc) bundled with its imported lib/client modules and React 18 into the evidence page by rolldown',
    stylesheets: 'src/client/Observability.module.css raw identity class names + src/client/ThemeTokens.module.css porcelain tokens; CSS-module class map proxy maps css.name -> name',
    boundary: 'MOCK API: in-memory synthetic fixture and mock fetch responses, not the integrated backend or real Desktop host. MOCK HOST: static evidence page with a host-token shim, not the installed Desktop plugin UI. Not real Desktop evidence.',
  },
  limitations_observed: [
    'The component was exercised from its compiled lib/client module in a headless Chromium evidence page, not inside DeepSeek Harness Desktop or against the live backend HTTP server.',
    'Host theme variables and the surrounding page are a local shim derived from project tokens; screenshots are not pixel comparisons against the production Desktop shell.',
    'Document visibility was simulated with a configurable document.hidden override and visibilitychange event; polling cadence, focus, hidden pause, visible resume and unmount cleanup were verified in that browser session.',
    'Mobile screenshots use headless Chromium at 390x844 and 360x800; no touch-device, screen-reader, or real mobile OS verification was performed.',
    'Downloaded export bodies are synthetic fixture payloads saved through real browser blob downloads; exports were not compared against live backend data.',
  ],
};
writeFileSync(join(outDir, 'browser-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
await browser.close();
process.stdout.write(JSON.stringify({ status: report.status, passed: passed, total: checks.length, failed: failed.map(f => f.name), screenshots: screenshots.length, polling: pollingSummary }, null, 2) + '\n');
if (report.status !== 'passed') process.exitCode = 1;
