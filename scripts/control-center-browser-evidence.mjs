#!/usr/bin/env node
/**
 * Local browser evidence harness for t12: control center collaboration UX,
 * instruction safety and the accessible task dependency view.
 *
 * Boundary: the REAL compiled client components (lib/client/ControlCenter.js,
 * lib/client/TaskGraphInsights.js) run inside headless Chromium. Everything
 * around them is a harness: API = synthetic in-memory fixture
 * (fixtures/control-center-browser-mock.js); theme = host token shim; Modal =
 * fixtures/host-modal-stub.mjs. This is NOT Desktop, NOT the installed host
 * Modal and NOT backend data. The node:test suite is control-center-ui.test.mjs.
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const outDir = join(repo, 'docs', 'control-center-verification');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const require = createRequire(import.meta.url);
const locales = await import(pathToFileURL(join(repo, 'lib', 'client', 'locales.js')).href);
const dicts = { en: locales.en, zh: locales.zh };
function fmt(dict, key, params) {
  let value = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : 'MISSING:' + key;
  if (params) for (const name of Object.keys(params)) value = value.split('{' + name + '}').join(String(params[name]));
  return value;
}

function firstExisting(candidates, label) {
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  throw new Error('Missing ' + label + '; checked: ' + candidates.filter(Boolean).join(' | '));
}
function loadPlaywright() {
  const cache = 'C:/Users/Trung/AppData/Local/npm-cache/_npx';
  const dirs = [];
  if (process.env.CC_PLAYWRIGHT_CORE) dirs.push(process.env.CC_PLAYWRIGHT_CORE);
  if (existsSync(cache)) for (const entry of readdirSync(cache)) {
    const dir = join(cache, entry, 'node_modules', 'playwright-core');
    if (existsSync(join(dir, 'package.json'))) dirs.push(dir);
  }
  dirs.push('C:/Users/Trung/AppData/Roaming/npm/node_modules/openclaw/node_modules/playwright-core');
  const dir = firstExisting(dirs.map(d => join(d, 'package.json')), 'playwright-core').replace(/[\\/]package\.json$/, '');
  return require(dir);
}
function chromePath() {
  const local = 'C:/Users/Trung/AppData/Local/ms-playwright';
  const candidates = [process.env.CC_CHROME_PATH];
  if (existsSync(local)) for (const entry of readdirSync(local)) if (entry.startsWith('chromium-')) candidates.push(join(local, entry, 'chrome-win64', 'chrome.exe'));
  candidates.push('C:/Program Files/Google/Chrome/Application/chrome.exe');
  return firstExisting(candidates, 'Chromium executable');
}
async function bundleComponent() {
  const pnpm = join(repo, 'node_modules', '.pnpm');
  const rolldownDir = readdirSync(pnpm).find(n => n.startsWith('rolldown@'));
  if (!rolldownDir) throw new Error('rolldown runtime not found in pnpm store');
  const rolldownEntry = join(pnpm, rolldownDir, 'node_modules', 'rolldown', 'dist', 'index.mjs');
  const { rolldown } = await import(pathToFileURL(rolldownEntry).href);
  const tmp = mkdtempSync(join(repo, '.cc-evidence-'));
  try {
    const entry = join(tmp, 'entry.mjs');
    const client = (name) => pathToFileURL(join(repo, 'lib', 'client', name)).href;
    const lines = [
      "import React from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import { ControlCenterPanel } from '" + client('ControlCenter.js') + "';",
      "import { TaskGraphInsights } from '" + client('TaskGraphInsights.js') + "';",
      "import { en, zh } from '" + client('locales.js') + "';",
      'const dictionaries = { en, zh };',
      'let control = null; let graph = null; let counter = 0;',
      'function translate(lang) {',
      '  const dict = dictionaries[lang];',
      '  return (key, params) => { let value = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key; if (params) for (const name of Object.keys(params)) value = value.split("{" + name + "}").join(String(params[name])); return value; };',
      '}',
      'window.__CcEvidence = {',
      '  mountControl(element, options) {',
      '    if (control) { control.root.unmount(); control = null; }',
      '    const opts = options || {}; const lang = opts.lang === "zh" ? "zh" : "en"; counter = 0;',
      '    const base = { sessionId: "sess_demo", teamId: "team_demo", active: true, pollMs: opts.pollMs || 60000, t: translate(lang), fetchImpl: (url, init) => window.__ccMock.fetch(url, init), requestIdFactory: () => "ui-evidence-" + (++counter) };',
      '    const props = Object.assign(base, opts.props || {}, { t: translate(lang) });',
      '    if (!props.fetchImpl) props.fetchImpl = (url, init) => window.__ccMock.fetch(url, init);',
      '    const root = createRoot(element); root.render(React.createElement(ControlCenterPanel, props)); control = { root, lang }; return true;',
      '  },',
      '  unmountControl() { if (control) { control.root.unmount(); control = null; return true; } return false; },',
      '  mountGraph(element, options) {',
      '    if (graph) { graph.root.unmount(); graph = null; }',
      '    const opts = options || {}; const lang = opts.lang === "zh" ? "zh" : "en";',
      '    const root = createRoot(element); root.render(React.createElement(TaskGraphInsights, { tasks: opts.tasks || window.__ccMock.teamTasks(), t: translate(lang) })); graph = { root, lang }; return true;',
      '  },',
      '  unmountGraph() { if (graph) { graph.root.unmount(); graph = null; return true; } return false; },',
      '};',
    ];
    writeFileSync(entry, lines.join('\n'), 'utf8');
    const cssProxy = {
      name: 'evidence-css-proxy',
      resolveId(source, importer) {
        if (source === '@deepseek-ai/dsh-client-ui-primitives') return join(here, 'fixtures', 'host-modal-stub.mjs');
        if (source.endsWith('.module.css')) return '\0evidence-css:' + resolve(dirname(importer), source) + '.mjs';
      },
      load(id) {
        if (id.startsWith('\0evidence-css:')) return 'export default new Proxy({}, { get: (_, key) => typeof key === "string" ? key : "" });';
      },
    };
    const envProxy = { name: 'evidence-node-env', transform(code) { if (code.includes('process.env.NODE_ENV')) return { code: code.split('process.env.NODE_ENV').join('"production"') }; } };
    const bundle = await rolldown({ input: entry, platform: 'browser', plugins: [cssProxy, envProxy] });
    try {
      const generated = await bundle.generate({ format: 'iife', codeSplitting: false, sourcemap: false });
      return generated.output[0].code;
    } finally { await bundle.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

const hostShimCss = [
  ':root { color-scheme: light;',
  '  --dsw-alias-bg-base: #f3f6fb; --dsw-alias-bg-layer-1: #ffffff; --dsw-alias-bg-layer-2: #ffffff; --dsw-alias-bg-module-platform: #eaf0f9;',
  '  --dsw-alias-border-l2: #d5dfed; --dsw-alias-label-primary: #172235; --dsw-alias-label-secondary: #526178;',
  '  --dsw-alias-label-tertiary: #7888a0; --dsw-alias-label-primary-inverted: #ffffff;',
  '  --dsw-alias-state-business-primary: #3f63f4; --dsw-alias-state-success-primary: #118a57; --dsw-alias-state-warn-primary: #c77706; --dsw-alias-state-error-primary: #d14343;',
  '  --dsw-alias-bg-mask-3: #0f172a;',
  '}',
  'body[data-ds-dark-theme] { color-scheme: dark;',
  '  --dsw-alias-bg-base: #0b1220; --dsw-alias-bg-layer-1: #121c2d; --dsw-alias-bg-layer-2: #162238; --dsw-alias-bg-module-platform: #172337;',
  '  --dsw-alias-border-l2: #283850; --dsw-alias-label-primary: #e7effc; --dsw-alias-label-secondary: #a8b8d1;',
  '  --dsw-alias-label-tertiary: #7f91ad; --dsw-alias-label-primary-inverted: #0b1220;',
  '  --dsw-alias-state-business-primary: #80a0ff; --dsw-alias-state-success-primary: #48cb91; --dsw-alias-state-warn-primary: #f2b255; --dsw-alias-state-error-primary: #ff7f7f;',
  '  --dsw-alias-bg-mask-3: #020617;',
  '}',
  'html, body { margin: 0; padding: 0; background: #edf2f9; }',
  'body { font-family: Inter, "Segoe UI", system-ui, -apple-system, "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; }',
  'body[data-ds-dark-theme] { background: #070d18; }',
  '.evidence-shell { min-height: 100vh; box-sizing: border-box; padding: 22px 20px 44px; background: radial-gradient(ellipse 70% 42% at 80% 0%, rgba(63, 99, 244, 0.10), transparent 60%), linear-gradient(160deg, #edf3fa 0%, #e6edf7 100%); }',
  'body[data-ds-dark-theme] .evidence-shell { background: radial-gradient(ellipse 70% 42% at 80% 0%, rgba(128, 160, 255, 0.12), transparent 60%), #070d18; }',
  '.evidence-banner { max-width: 1040px; margin: 0 auto 12px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; color: #526178; font-size: 12px; line-height: 1.5; }',
  '.evidence-banner strong { color: #24324a; font-weight: 650; letter-spacing: 0.01em; }',
  'body[data-ds-dark-theme] .evidence-banner { color: #9fb0ca; }',
  'body[data-ds-dark-theme] .evidence-banner strong { color: #dce7f8; }',
  '.evidence-stage { max-width: 1040px; margin: 0 auto; }',
  '#graph-stage { margin-top: 18px; }',
  /* Local stand-in surface only: mirrors the real package Modal.module.css roles (opaque dialog surface, header title, body and footer spacing) with shim tokens. This is not the installed host stylesheet. */
  '.host-modal-backdrop { backdrop-filter: blur(3px); -webkit-backdrop-filter: blur(3px); }',
  '.host-modal-backdrop > [role="dialog"] { position: relative; box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); overflow: hidden; padding: 24px 24px 22px; border-radius: 18px; background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); box-shadow: 0 24px 64px rgba(15, 23, 42, 0.24), 0 2px 8px rgba(15, 23, 42, 0.08); }',
  'body[data-ds-dark-theme] .host-modal-backdrop > [role="dialog"] { box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(127, 155, 200, 0.16); }',
  '.host-modal-backdrop > [role="dialog"] > .host-modal-title { margin: 0; padding-right: 34px; font-size: 18px; line-height: 1.35; font-weight: 650; letter-spacing: -0.01em; color: var(--dsw-alias-label-primary); }',
  '.host-modal-backdrop > [role="dialog"] > button[aria-label] { position: absolute; top: 16px; right: 16px; width: 30px; height: 30px; display: grid; place-items: center; padding: 0; border-radius: 999px; border: 1px solid var(--at-border-glass, rgba(127, 155, 200, 0.3)); background: transparent; color: var(--dsw-alias-label-secondary); font-size: 19px; line-height: 1; cursor: pointer; }',
  '.host-modal-backdrop > [role="dialog"] > p { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13.5px; line-height: 1.6; }',
  '@media (max-width: 640px) { .evidence-shell { padding: 10px 6px 26px; } .evidence-banner { padding: 0 4px; font-size: 10.5px; gap: 2px 8px; } .evidence-banner strong { font-size: 11px; } .host-modal-backdrop > [role="dialog"] { padding: 20px 16px 18px; gap: 14px; border-radius: 16px; } }',
].join('\n');

function buildHtml(bundleCode, lang) {
  const mockPageJs = readFileSync(join(here, 'fixtures', 'control-center-browser-mock.js'), 'utf8');
  const themeRaw = readFileSync(join(repo, 'src', 'client', 'ThemeTokens.module.css'), 'utf8');
  const themeCss = themeRaw.replace(':global(body[data-ds-dark-theme]) .porcelainScope', 'body[data-ds-dark-theme] .porcelainScope');
  const ccCss = readFileSync(join(repo, 'src', 'client', 'ControlCenter.module.css'), 'utf8');
  const graphCss = readFileSync(join(repo, 'src', 'client', 'TaskGraph.module.css'), 'utf8');
  const safe = (text) => text.replace(/<\/script/gi, '<\\/script');
  return [
    '<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>AgentTeams collaboration evidence harness</title>',
    '<style>', hostShimCss, themeCss, ccCss, graphCss, '</style></head><body>',
    '<div class="evidence-shell">',
    '<div class="evidence-banner"><strong>AgentTeams collaboration & control center — evidence harness</strong><span>Harness theme shim · local Modal stand-in · synthetic API fixture · not Desktop or backend data</span></div>',
    '<div id="stage" class="evidence-stage"></div><div id="graph-stage" class="evidence-stage"></div>',
    '</div>',
    '<script>', mockPageJs, '</script>',
    '<script>', safe(bundleCode), '</script>',
    '</body></html>',
  ].join('\n');
}

const playwright = loadPlaywright();
const browser = await playwright.chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox', '--disable-gpu'] });
process.stderr.write('bundling compiled client...\n');
const bundleCode = await bundleComponent();
process.stderr.write('bundle bytes=' + bundleCode.length + '\n');
const checks = [];
const screenshots = [];
const pageErrors = [];
let page = null;
function check(name, condition, detail) {
  const item = { name, status: condition ? 'passed' : 'failed' };
  if (condition) { if (detail !== undefined) item.detail = String(detail).slice(0, 360); }
  else { item.detail = detail === undefined ? 'assertion false' : String(detail).slice(0, 700); process.stderr.write('FAIL ' + name + ' — ' + item.detail + '\n'); }
  checks.push(item);
  return Boolean(condition);
}
async function phase(name, fn) {
  try { await fn(); } catch (error) {
    checks.push({ name: 'phase: ' + name, status: 'failed', detail: String(error && error.stack ? error.stack.split('\n').slice(0, 5).join(' / ') : error) });
    process.stderr.write('PHASE ERROR ' + name + ': ' + String(error) + '\n');
  }
}
async function shot(name, options) {
  const opts = options || {};
  const path = join(outDir, name);
  if (opts.selector) await page.locator(opts.selector).first().screenshot({ path });
  else await page.screenshot({ path, fullPage: opts.fullPage === true });
  screenshots.push(name);
}
async function newPage(context, lang) {
  const p = await context.newPage();
  p.setDefaultTimeout(8000);
  p.on('pageerror', error => { pageErrors.push(lang + ': ' + String(error)); process.stderr.write('PAGEERROR ' + String(error) + '\n'); });
  p.on('console', message => { if (message.type() === 'error') process.stderr.write('CONSOLE error ' + message.text().slice(0, 300) + '\n'); });
  await p.setContent(buildHtml(bundleCode, lang), { waitUntil: 'load' });
  await p.waitForFunction(() => Boolean(window.__CcEvidence && window.__ccMock));
  return p;
}
const text = async (sel) => page.locator(sel).first().innerText();
const attr = async (sel, name) => page.locator(sel).first().getAttribute(name);
const count = async (sel) => page.locator(sel).count();
const value = async (sel) => page.locator(sel).first().inputValue();
const settle = (ms) => page.waitForTimeout(ms === undefined ? 120 : ms);
async function scrollTo(sel) { await page.evaluate(s => { const node = document.querySelector(s); if (node) node.scrollIntoView({ block: 'start' }); }, sel); await settle(140); }
async function waitReady() {
  await page.waitForSelector('[data-control-center][data-control-status="ready"]');
  await page.waitForSelector('[data-runtime-status]');
  await page.waitForFunction(() => document.querySelector('[data-control-center]')?.getAttribute('aria-busy') === 'false');
}
async function waitFeedback(tone, fragment) {
  await page.waitForFunction(([expectedTone, expectedFragment]) => { const node = document.querySelector('[data-control-feedback]'); return Boolean(node && node.getAttribute('data-control-feedback') === expectedTone && node.innerText.includes(expectedFragment)); }, [tone, fragment]);
}
async function posts() { return page.evaluate(() => JSON.parse(JSON.stringify(window.__ccMock.stats.posts))); }
async function mockState() { return page.evaluate(() => window.__ccMock.inspect()); }
async function graphCheck(dict, label) {
  check(label + ': graph section renders', (await count('[data-task-graph]')) === 1);
  check(label + ': dependency table is a labelled focusable scroll region', (await attr('[data-graph-table-scroll]', 'role')) === 'region' && (await attr('[data-graph-table-scroll]', 'tabindex')) === '0' && (await attr('[data-graph-table-scroll]', 'aria-label')) === fmt(dict, 'graph.table.aria'));
  const rows = await page.locator('[data-graph-row]').evaluateAll(nodes => nodes.map(n => ({ id: n.getAttribute('data-graph-row'), state: n.getAttribute('data-graph-state'), critical: n.getAttribute('data-graph-on-critical'), cycle: n.getAttribute('data-graph-in-cycle'), text: n.innerText })));
  check(label + ': all 11 tasks appear as table rows in natural task-id order with source states', rows.map(r => r.id).join(',') === 't6,t8,t9,t10,t11,t12,t13,t14,t15,t16,t17' && ['running', 'open', 'claimed', 'blocked', 'failed', 'cancelled', 'completed'].every(s => rows.some(r => r.state === s)), rows.map(r => r.id + ':' + r.state).join(', '));
  check(label + ': seven task states are preserved honestly', ['running', 'open', 'claimed', 'blocked', 'failed', 'cancelled', 'completed'].every(s => rows.some(r => r.state === s)));
  const critical = await page.locator('[data-graph-row][data-graph-on-critical="true"]').evaluateAll(nodes => nodes.sort((a,b) => Number(a.getAttribute('data-graph-order') || 0) - Number(b.getAttribute('data-graph-order') || 0)).map(n => n.getAttribute('data-graph-row')));
  const steps = await page.locator('[data-graph-critical-step]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-graph-critical-step')));
  check(label + ': critical chain is the deterministic remaining longest path t8→t10→t11→t12→t15', JSON.stringify(steps) === JSON.stringify(['t8','t10','t11','t12','t15']), JSON.stringify(steps));
  check(label + ': exactly those five rows are flagged on the critical path', JSON.stringify(rows.filter(r => r.critical === 'true').map(r => r.id).sort()) === JSON.stringify(['t10','t11','t12','t15','t8']), JSON.stringify(rows.filter(r => r.critical === 'true').map(r => r.id)));
  check(label + ': critical steps carry ordered position markers', (await page.locator('[data-graph-critical-step]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-critical-order')))).join(',') === '0,1,2,3,4');
  check(label + ': no cycle or missing-dependency warning on the clean plan', (await count('[data-graph-cycle-warning]')) === 0 && (await count('[data-graph-missing-warning]')) === 0);
  const roots = await page.locator('[data-graph-root-for]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-graph-root-for')));
  check(label + ': blocked & waiting unfinished tasks are listed with roots (7)', JSON.stringify(roots) === JSON.stringify(['t9','t10','t11','t12','t14','t15','t17']), JSON.stringify(roots));
  const t8row = rows.find(r => r.id === 't8'); const t9row = rows.find(r => r.id === 't9'); const t14row = rows.find(r => r.id === 't14'); const t17row = rows.find(r => r.id === 't17'); const t13row = rows.find(r => r.id === 't13'); const t16row = rows.find(r => r.id === 't16'); const t6row = rows.find(r => r.id === 't6');
  check(label + ': running task exposes direct blocker/unblock columns and localized state', t8row && t8row.text.includes(fmt(dict, 'graph.state.running')) && t8row.text.includes('backend-dev') && t8row.text.includes('Document cost dashboard states') && t8row.text.includes('Independently verify budget guard') && t8row.text.includes(fmt(dict, 'graph.critical.position', { order: 1 })), t8row && t8row.text);
  check(label + ': root cause t8 is shown for downstream waiting task t9', (await text('[data-graph-root-for="t9"]')).includes('Implement budget guard') && t9row.text.includes('Implement budget guard') && t9row.text.includes('Assemble package and release evidence') && t9row.text.includes(fmt(dict, 'graph.state.open')));
  check(label + ': failed and cancelled roots remain visible and block t14/t17', t13row && t16row && t14row && t17row && t13row.state === 'failed' && t16row.state === 'cancelled' && t13row.text.includes(fmt(dict, 'graph.state.failed')) && t16row.text.includes(fmt(dict, 'graph.state.cancelled')) && t14row.state === 'blocked' && t17row.state === 'open' && t14row.text.includes('Legacy desktop smoke run') && t17row.text.includes('Draft offline installer notes') && (await text('[data-graph-root-for="t14"]')).includes('Legacy desktop smoke run') && (await text('[data-graph-root-for="t17"]')).includes('Draft offline installer notes'));
  check(label + ': terminal roots are not flagged on the remaining critical path', t13row.critical === 'false' && t16row.critical === 'false' && t6row.critical === 'false');
  check(label + ': unassigned task rows use the localized unassigned label and assignees never break mid-word', t17row.text.includes(fmt(dict, 'graph.assignee.unassigned')) && t16row.text.includes(fmt(dict, 'graph.assignee.unassigned')) && (await page.locator('[data-graph-row] td:nth-child(3)').evaluateAll(nodes => nodes.map(n => getComputedStyle(n).whiteSpace))).every(v => v === 'nowrap'), t17row.text.slice(0, 160));
  check(label + ': table caption and badges reflect 11 tasks, 8 remaining, 5 critical, 7 blocked', (await text('[data-task-graph] caption')).includes(fmt(dict, 'graph.table.caption', { count: 11 })) && (await text('[data-task-graph]')).includes(fmt(dict, 'graph.badge.remaining', { count: 8 })) && (await text('[data-task-graph]')).includes(fmt(dict, 'graph.badge.critical', { count: 5 })) && (await text('[data-task-graph]')).includes(fmt(dict, 'graph.badge.blocked', { count: 7 })));
}
function requestIdOk(id) { return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id); }

let report;
try {
  const enContext = await browser.newContext({ viewport: { width: 1360, height: 960 }, deviceScaleFactor: 1, locale: 'en-US', reducedMotion: 'reduce' });
  page = await newPage(enContext, 'en');

  await phase('desktop EN: loading, live data and truthful routes', async () => {
    await page.evaluate(() => { window.__ccMock.config.getDelayMs = 650; window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'en' }); });
    await page.waitForSelector('[data-control-center][data-control-status="loading"]');
    check('loading: root announces loading status and aria-busy', (await attr('[data-control-center]', 'data-control-status')) === 'loading' && (await attr('[data-control-center]', 'aria-busy')) === 'true' && (await text('[data-control-center]')).includes(fmt(dicts.en, 'control.loading')));
    check('loading: refresh disabled and no stale data rendered before first response', (await page.locator('[data-control-center] .ccSyncRow button').isDisabled()) && (await count('[data-runtime-status]')) === 0);
    await shot('desktop-en-loading.png');
    await waitReady();
    const stats0 = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    check('ready: one control snapshot and one team state fetch completed', stats0.controlCenterGets === 1 && stats0.stateGets === 1, JSON.stringify({ c: stats0.controlCenterGets, s: stats0.stateGets }));
    check('ready: runtime badge and control revision/epoch come from the snapshot', (await attr('[data-runtime-status]', 'data-runtime-status')) === 'running' && (await text('[data-runtime-status]')) === fmt(dicts.en, 'control.runtime.running') && (await text('[data-control-center]')).includes(fmt(dicts.en, 'control.runtime.meta', { revision: 7, epoch: 2 })));
    check('routes: three members render effective route cards', (await count('[data-member-route]')) === 3);
    const backendRoute = page.locator('[data-member-route="backend-dev"]');
    check('routes: fallback-active member shows effective deepseek route, source fallback and initial route attribute', (await backendRoute.locator('[data-effective-model]').innerText()) === 'deepseek / deepseek-chat' && (await backendRoute.getAttribute('data-route-source')) === 'fallback' && (await backendRoute.getAttribute('data-fallback-active')) === 'true' && (await backendRoute.innerText()).includes('anthropic / claude-sonnet-4'));
    const reviewRoute = page.locator('[data-member-route="reviewer"]');
    check('routes: manually routed member shows effective openai route without fallback flag', (await reviewRoute.locator('[data-effective-model]').innerText()) === 'openai / gpt-5.2' && (await reviewRoute.getAttribute('data-route-source')) === 'manual' && (await reviewRoute.getAttribute('data-fallback-active')) === 'false');
    check('routes: configured fallback chain is honestly reported unavailable, not invented', (await count('[data-control-center] [role="note"]')) >= 2 && (await text('[data-control-center]')).includes(fmt(dicts.en, 'control.routes.fallback_unavailable')) && (await backendRoute.innerText()).includes(fmt(dicts.en, 'control.routes.chain_unavailable')));
    check('running: edit controls are locked with explicit guidance', (await page.locator('[data-control-action="save-instruction"]').isDisabled()) && (await page.locator('[data-control-section="instructions"] textarea').isDisabled()) && (await text('[data-control-center]')).includes(fmt(dicts.en, 'control.runtime.edit_locked_hint')));
    check('running: pause offered, resume hidden', (await count('[data-control-action="pause"]')) === 1 && (await count('[data-control-action="resume-open"]')) === 0);
    await shot('desktop-en-overview.png');
    await page.evaluate(() => window.__CcEvidence.mountGraph(document.getElementById('graph-stage'), { lang: 'en' }));
    await page.waitForSelector('[data-task-graph]');
  });

  await phase('desktop EN: dependency graph', async () => {
    await scrollTo('[data-task-graph]');
    await shot('desktop-en-graph.png');
    await graphCheck(dicts.en, 'EN');
  });

  await phase('desktop EN: error and stale recovery', async () => {
    await scrollTo('[data-control-center]');
    await page.evaluate(() => { window.__ccMock.config.failControlGets = 1; window.__ccMock.config.getFailure = { status: 503, code: 'internal_error', message: 'synthetic unavailable' }; });
    await page.locator('[data-control-center] .ccSyncRow button').click();
    await page.waitForSelector('[data-control-center][data-control-status="stale"] [data-control-stale]');
    check('stale: failed refresh keeps the last confirmed runtime and routes visible', (await attr('[data-runtime-status]', 'data-runtime-status')) === 'running' && (await count('[data-member-route]')) === 3);
    const staleText = await text('[data-control-stale]');
    check('stale: banner announces stale data and localized guidance with raw code', staleText.includes(fmt(dicts.en, 'control.stale_title')) && staleText.includes(fmt(dicts.en, 'control.error.internal_error')) && staleText.includes('internal_error'), staleText.replace(/\s+/g, ' ').slice(0, 240));
    check('stale: sync badge reports data may be stale', (await text('[data-control-center] .ccSyncRow')).includes(fmt(dicts.en, 'control.stale_badge')));
    await shot('desktop-en-stale.png');
    await page.evaluate(() => { window.__ccMock.config.getFailure = null; });
    await page.locator('[data-control-stale] button').click();
    await waitReady();
    check('stale recovery: retry restores ready and removes the warning', (await count('[data-control-stale]')) === 0 && (await attr('[data-control-center]', 'data-control-status')) === 'ready');
    await page.evaluate(() => { window.__ccMock.config.failControlGets = 2; window.__ccMock.config.getFailure = { status: 503, code: 'internal_error' }; });
    await page.locator('[data-control-center] .ccSyncRow button').click();
    await page.waitForSelector('[data-control-center][data-control-status="stale"]');
    await page.evaluate(() => window.__CcEvidence.unmountControl());
    await page.evaluate(() => { window.__ccMock.reset(); });
    await page.evaluate(() => { window.__ccMock.config.getDelayMs = 350; window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'en' }); });
    await page.waitForSelector('[data-control-center][data-control-status="loading"]');
    await page.evaluate(() => window.__CcEvidence.unmountControl());
    await settle(480);
  });

  await phase('desktop EN: initial error and retry', async () => {
    await page.evaluate(() => { window.__ccMock.reset(); window.__ccMock.config.failControlGets = 1; window.__ccMock.config.getFailure = { status: 503, code: 'internal_error' }; window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'en' }); });
    await page.waitForSelector('[data-control-center][data-control-status="error"] [data-control-error-code="internal_error"]');
    const errorBox = await text('[data-control-error-code="internal_error"]');
    check('initial error: localized failure and raw code render without fake data', errorBox.includes(fmt(dicts.en, 'control.load_failed_title')) && errorBox.includes(fmt(dicts.en, 'control.error.internal_error')) && errorBox.includes('internal_error') && (await count('[data-runtime-status]')) === 0, errorBox.replace(/\s+/g, ' ').slice(0, 200));
    await shot('desktop-en-initial-error.png');
    await page.locator('[data-control-error-code="internal_error"] button').filter({ hasText: fmt(dicts.en, 'control.retry') }).click();
    await waitReady();
    check('initial error recovery: Retry reaches ready with real snapshot data', (await count('[data-control-error-code="internal_error"]')) === 0 && (await attr('[data-control-center]', 'data-control-status')) === 'ready' && (await count('[data-member-route]')) === 3);
  });

  await phase('desktop EN: notifications read state confirmed by server', async () => {
    await scrollTo('[data-control-section="notifications"]');
    check('notifications: unread badge and three rows come from snapshot', (await attr('[data-unread-notifications]', 'data-unread-notifications')) === '2' && (await count('[data-notification-id]')) === 3);
    const ids = async () => page.locator('[data-notification-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-notification-id')));
    check('notifications: newest-first order preserved', JSON.stringify(await ids()) === JSON.stringify(['ntf_done','ntf_stalled','ntf_approval']), JSON.stringify(await ids()));
    await shot('desktop-en-notifications-before.png');
    await page.locator('[data-notification-filter="unread"]').click();
    check('notifications: unread filter shows only the two unread rows and updates aria-pressed', JSON.stringify(await ids()) === JSON.stringify(['ntf_done','ntf_stalled']) && (await attr('[data-notification-filter="unread"]', 'aria-pressed')) === 'true' && (await attr('[data-notification-filter="all"]', 'aria-pressed')) === 'false');
    await page.locator('[data-notification-filter="task_completed"]').click();
    check('notifications: type filter narrows to completed task', JSON.stringify(await ids()) === JSON.stringify(['ntf_done']));
    await page.locator('[data-notification-filter="approval_required"]').click();
    check('notifications: type filter still shows an already-read approval row', JSON.stringify(await ids()) === JSON.stringify(['ntf_approval']) && (await attr('[data-notification-id="ntf_approval"]', 'data-notification-unread')) === 'false');
    await page.locator('[data-notification-filter="all"]').click();
    await page.locator('[data-notification-id="ntf_done"] [data-control-action="mark-notification-read"]').click();
    const readOne = fmt(dicts.en, 'control.notification.read_receipt', { marked: 1, unread: 1 });
    await waitFeedback('success', readOne);
    let p1 = (await posts()).filter(x => x.path.endsWith('/notifications/read'));
    check('notification read: POST ids payload and server-confirmed receipt (1 marked, 1 unread)', p1.length === 1 && JSON.stringify(p1[0].body) === JSON.stringify({ sessionId: 'sess_demo', teamId: 'team_demo', ids: ['ntf_done'] }) && (await text('[data-control-feedback]')).includes(readOne) && (await attr('[data-unread-notifications]', 'data-unread-notifications')) === '1');
    check('notification read: row updates to read and loses its mark button', (await attr('[data-notification-id="ntf_done"]', 'data-notification-unread')) === 'false' && (await count('[data-notification-id="ntf_done"] [data-control-action="mark-notification-read"]')) === 0);
    let ms = await mockState();
    check('notification read: server state marks exactly the requested row', Boolean(ms.center.notifications.find(n => n.id === 'ntf_done').readAt) && !ms.center.notifications.find(n => n.id === 'ntf_stalled').readAt);
    await page.locator('[data-control-action="mark-all-notifications"]').click();
    const readAll = fmt(dicts.en, 'control.notification.read_receipt', { marked: 1, unread: 0 });
    await waitFeedback('success', readAll);
    const p2 = (await posts()).filter(x => x.path.endsWith('/notifications/read'));
    check('mark all: POST all:true confirmed with 0 remaining unread', p2.length === 2 && JSON.stringify(p2[1].body) === JSON.stringify({ sessionId: 'sess_demo', teamId: 'team_demo', all: true }) && (await attr('[data-unread-notifications]', 'data-unread-notifications')) === '0' && (await page.locator('[data-control-action="mark-all-notifications"]').isDisabled()));
    check('mark all: every notification row reflects read state', (await page.locator('[data-notification-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-notification-unread')))).join(',') === 'false,false,false');
    ms = await mockState();
    check('mark all: mock server unreadNotifications is 0 and every row has readAt', ms.center.unreadNotifications === 0 && ms.center.notifications.every(n => typeof n.readAt === 'number'));
    await scrollTo('[data-control-section="notifications"]');
    await shot('desktop-en-notifications-read.png');
  });

  let ms = null;
  let instructionRequestIds = [];
  let newInstruction = 'Implement budget guards, attach the verification log, and pause before publishing anything.';
  await phase('desktop EN: pause, rejected edit, stable-intent retry, explicit resume', async () => {
    await scrollTo('[data-control-center]');
    await page.locator('[data-control-action="pause"]').click();
    await waitFeedback('info', fmt(dicts.en, 'control.runtime.pause_requested'));
    check('pause: server-confirmed paused snapshot unlocks editing', (await attr('[data-runtime-status]', 'data-runtime-status')) === 'paused' && (await text('[data-runtime-status]')) === fmt(dicts.en, 'control.runtime.paused') && !(await page.locator('[data-control-section="instructions"] textarea').isDisabled()));
    const pausePost = (await posts()).find(x => x.path.endsWith('/pause'));
    check('pause: request binds expected runtime revision r7', pausePost && JSON.stringify(pausePost.body) === JSON.stringify({ sessionId: 'sess_demo', teamId: 'team_demo', expectedRevision: 7 }));
    check('paused: edits remain a proposal until an explicit resume', (await text('[data-control-section="instructions"]')).includes(fmt(dicts.en, 'control.instruction.paused_required')) === false && (await text('[data-control-center]')).includes(fmt(dicts.en, 'control.runtime.meta', { revision: 8, epoch: 2 })));
    await scrollTo('[data-control-section="instructions"]');
    await page.locator('[data-control-section="instructions"] select').selectOption('member:backend-dev');
    await page.waitForSelector('[data-control-effective-instruction]');
    check('instructions: selecting backend-dev shows effective prompt and applied history rev1', (await text('[data-control-effective-instruction]')) === 'Implement budget guards, publish exact test results, and keep the shared worktree clean.' && (await attr('[data-revision="1"]', 'data-revision-status')) === 'applied' && (await value('[data-control-section="instructions"] textarea')) === 'Implement budget guards, publish exact test results, and keep the shared worktree clean.');
    check('instructions: dirty proposal starts with no pending count', (await text('[data-control-section="instructions"]')).includes(fmt(dicts.en, 'control.instruction.pending_count', { count: 0 })));
    await page.locator('[data-control-section="instructions"] textarea').fill(newInstruction);
    await page.locator('[data-control-section="instructions"] input[type="text"]').fill('Apply the approved release safety adjustment.');
    await page.evaluate(() => window.__ccMock.config.postFailures.push({ path: '/instructions', status: 409, code: 'revision_conflict', details: { expectedRevision: 8, currentRevision: 9 }, revision: 9 }));
    await shot('desktop-en-paused-form.png');
    await page.locator('[data-control-action="save-instruction"]').click();
    await waitFeedback('error', fmt(dicts.en, 'control.error.revision_conflict_current', { revision: 9 }));
    const conflictText = await text('[data-control-feedback]');
    check('instruction conflict: localized revision guidance names current r9 and raw code, not success', (await attr('[data-control-feedback]', 'data-control-feedback')) === 'error' && (await attr('[data-control-feedback]', 'data-control-error-code')) === 'revision_conflict' && conflictText.includes('r9') && conflictText.includes('revision_conflict'), conflictText.replace(/\s+/g, ' ').slice(0, 230));
    check('instruction conflict: draft instruction and reason are preserved', (await value('[data-control-section="instructions"] textarea')) === newInstruction && (await value('[data-control-section="instructions"] input[type="text"]')) === 'Apply the approved release safety adjustment.');
    ms = await mockState();
    check('instruction conflict: no pending revision exists and effective prompt is unchanged', ms.center.instructions[0].revisions.length === 1 && ms.team.members.find(m => m.name === 'backend-dev').executionPrompt.startsWith('Implement budget guards, publish'));
    await shot('desktop-en-instruction-conflict.png');
    await page.locator('[data-control-action="save-instruction"]').click();
    const accepted = fmt(dicts.en, 'control.instruction.accepted', { revision: 2 });
    await waitFeedback('success', accepted);
    await page.waitForSelector('[data-revision="2"][data-revision-status="pending"]');
    const iposts = (await posts()).filter(x => x.path.endsWith('/control-center/instructions'));
    instructionRequestIds = iposts.map(x => x.body.requestId);
    check('instruction retry: same semantic draft reuses the same stable requestId after conflict', iposts.length === 2 && requestIdOk(iposts[0].body.requestId) && iposts[0].body.requestId === iposts[1].body.requestId, JSON.stringify(instructionRequestIds));
    check('instruction retry: both attempts bind revision r8 and the exact validated draft', iposts.every(x => JSON.stringify(x.body) === JSON.stringify({ sessionId: 'sess_demo', teamId: 'team_demo', target: { kind: 'member', id: 'backend-dev' }, instruction: newInstruction, reason: 'Apply the approved release safety adjustment.', expectedTeamRevision: 8, requestId: iposts[0].body.requestId })));
    ms = await mockState();
    const rev2 = ms.center.instructions[0].revisions.find(r => r.revision === 2);
    check('instruction pending: server stores rev2 pending with previous/next/reason, effective prompt stays old', rev2 && rev2.status === 'pending' && rev2.previous.startsWith('Implement budget guards, publish') && rev2.next === newInstruction && rev2.reason === 'Apply the approved release safety adjustment.' && ms.team.members.find(m => m.name === 'backend-dev').executionPrompt.startsWith('Implement budget guards, publish'));
    check('instruction pending: UI reports proposal acceptance only and history newest-first [2 pending, 1 applied]', (await text('[data-control-feedback]')).includes(accepted) && (await page.locator('[data-control-section="instructions"] li[data-revision]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-revision') + ':' + n.getAttribute('data-revision-status')))).join(',') === '2:pending,1:applied');
    check('instruction pending: effective prompt still old while textarea prefills the pending next draft', (await text('[data-control-effective-instruction]')) === 'Implement budget guards, publish exact test results, and keep the shared worktree clean.' && (await value('[data-control-section="instructions"] textarea')) === newInstruction);
    await scrollTo('[data-control-section="instructions"]');
    await shot('desktop-en-instruction-pending.png');
    await scrollTo('[data-control-center]');
    await page.locator('[data-control-action="resume-open"]').click();
    await page.waitForSelector('.host-modal-backdrop [role="dialog"][data-modal-stub="true"]');
    check('resume dialog: host Modal stand-in renders role=dialog aria-modal and localized title', (await attr('[role="dialog"]', 'role')) === 'dialog' && (await attr('[role="dialog"]', 'aria-modal')) === 'true' && (await attr('[role="dialog"]', 'aria-label')) === fmt(dicts.en, 'control.resume.title'));
    const dialogBody = await text('[data-control-dialog="resume"]');
    check('resume dialog: lists pending rev2 backend-dev and explicit scope/no-wake warnings', dialogBody.includes('backend-dev') && dialogBody.includes(fmt(dicts.en, 'control.resume.scope_notice')) && dialogBody.includes(fmt(dicts.en, 'control.resume.no_wake')) && dialogBody.includes(newInstruction), dialogBody.replace(/\s+/g, ' ').slice(0, 240));
    check('resume dialog: initial keyboard focus lands on Cancel', (await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-control-action'))) === 'resume-cancel');
    await shot('desktop-en-resume-dialog.png');
    const beforeEscape = await posts();
    await page.keyboard.press('Escape');
    await settle(100);
    check('resume dialog: Escape closes without sending resume', (await count('[data-modal-stub="true"]')) === 0 && (await posts()).length === beforeEscape.length);
    await page.locator('[data-control-action="resume-open"]').click();
    await page.waitForSelector('.host-modal-backdrop [role="dialog"]');
    await page.keyboard.press('Tab');
    check('resume dialog: Tab moves focus from Cancel to Confirm', (await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-control-action'))) === 'resume-confirm');
    await page.evaluate(() => { window.__ccMock.config.postDelayMs = 260; });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__ccMock.stats.posts.some(p => p.path.endsWith('/resume')));
    check('resume in-flight: no optimistic running state; modal stays open and controls disabled', (await page.evaluate(() => window.__ccMock.inspect().runtime.status)) === 'paused' && (await attr('[data-runtime-status]', 'data-runtime-status')) === 'paused' && (await count('[data-control-dialog="resume"]')) === 1 && (await page.locator('[data-control-action="resume-cancel"]').isDisabled()));
    const confirmed = fmt(dicts.en, 'control.resume.confirmed', { epoch: 3 });
    await waitFeedback('success', confirmed);
    await page.waitForSelector('[data-modal-stub="true"]', { state: 'detached' });
    const resumePost = (await posts()).find(x => x.path.endsWith('/resume'));
    check('resume request: binds expectedRevision r8 and a valid stable intent id with explicit reason', resumePost && resumePost.body.expectedRevision === 8 && resumePost.body.reason === 'ui-control-center' && requestIdOk(resumePost.body.requestId) && resumePost.body.sessionId === 'sess_demo' && resumePost.body.teamId === 'team_demo', JSON.stringify(resumePost && resumePost.body));
    check('resume confirmed: only after fresh snapshot reports running at r9 epoch3', (await attr('[data-runtime-status]', 'data-runtime-status')) === 'running' && (await text('[data-control-feedback]')).includes(confirmed) && (await text('[data-control-center]')).includes(fmt(dicts.en, 'control.runtime.meta', { revision: 9, epoch: 3 })));
    ms = await mockState();
    const appliedRev2 = ms.center.instructions[0].revisions.find(r => r.revision === 2);
    check('resume applied: rev2 applied at epoch3 and effective member prompt updated server-side', appliedRev2.status === 'applied' && appliedRev2.appliedEpoch === 3 && ms.team.members.find(m => m.name === 'backend-dev').executionPrompt === newInstruction && ms.runtime.status === 'running');
    check('resume applied: UI effective prompt updated, revision history [2 applied, 1 applied], edit relocked', (await text('[data-control-effective-instruction]')) === newInstruction && (await page.locator('[data-control-section="instructions"] li[data-revision]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-revision') + ':' + n.getAttribute('data-revision-status')))).join(',') === '2:applied,1:applied' && (await page.locator('[data-control-section="instructions"] textarea').isDisabled()));
    await page.evaluate(() => { window.__ccMock.config.postDelayMs = 0; });
    await scrollTo('[data-control-section="instructions"]');
    await shot('desktop-en-resumed.png');
  });

  let replyRequestIds = [];
  await phase('desktop EN: threaded chat, explicit reply failure/retry, default root reply', async () => {
    await scrollTo('[data-control-section="threads"]');
    check('threads: oldest-first list with oldest selected by default', (await page.locator('[data-control-thread-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-control-thread-id')))).join(',') === 'thr_ops,thr_review' && (await attr('[data-control-thread-id="thr_ops"]', 'aria-pressed')) === 'true' && (await attr('[data-control-thread-id="thr_review"]', 'aria-pressed')) === 'false');
    check('threads: only selected thread messages render in the log (3)', (await page.locator('[data-control-message-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-control-message-id')))).join(',') === 'msg_ops_1,msg_ops_2,msg_ops_3');
    check('threads: message reply metadata and quote reflect captain reply to root', (await attr('[data-control-message-id="msg_ops_2"]', 'data-reply-to')) === 'msg_ops_1' && (await text('[data-control-message-id="msg_ops_2"] [data-control-reply-quote]')).includes('Morning check-in') && (await text('[data-control-message-id="msg_ops_2"] [data-control-reply-quote]')).includes('#1') && (await count('[data-control-message-id="msg_ops_1"] [data-control-reply-quote]')) === 0);
    check('threads: delivered badges come only from per-recipient server delivery records', (await page.locator('[data-control-message-id="msg_ops_1"] [data-delivery-state]').count()) === 2 && (await page.locator('[data-control-message-id="msg_ops_1"] [data-delivery-state="delivered"]').count()) === 2 && (await text('[data-control-message-id="msg_ops_1"] [data-delivery-recipient="captain"]')).includes('delivered'));
    await shot('desktop-en-thread-checkin.png');
    await page.locator('[data-control-thread-id="thr_review"]').click();
    await page.waitForFunction(() => document.querySelector('[data-control-thread-id="thr_review"]')?.getAttribute('aria-pressed') === 'true');
    check('thread switch: review selected and its message replaces check-in messages', (await attr('[data-control-thread-id="thr_ops"]', 'aria-pressed')) === 'false' && (await page.locator('[data-control-message-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-control-message-id')))).join(',') === 'msg_rev_1');
    await page.locator('[data-control-thread-id="thr_ops"]').click();
    await page.waitForFunction(() => document.querySelector('[data-control-thread-id="thr_ops"]')?.getAttribute('aria-pressed') === 'true');
    check('threads: unread counter and mark-read button reflect server cursor (2)', (await text('[data-control-thread-id="thr_ops"]')).includes(fmt(dicts.en, 'control.threads.unread', { count: 2 })) && (await text('[data-control-action="mark-thread-read"]')) === fmt(dicts.en, 'control.thread.mark_read_count', { count: 2 }));
    await page.locator('[data-control-action="mark-thread-read"]').click();
    await waitFeedback('success', fmt(dicts.en, 'control.thread.read_confirmed'));
    await page.waitForFunction(() => document.querySelector('[data-control-action="mark-thread-read"]')?.disabled === true);
    const readPosts = (await posts()).filter(x => x.path.endsWith('/threads/read'));
    ms = await mockState();
    check('mark read: POST threadId, server cursor advances to 3, unread clears and button disables', readPosts.length === 1 && JSON.stringify(readPosts[0].body) === JSON.stringify({ sessionId: 'sess_demo', teamId: 'team_demo', threadId: 'thr_ops' }) && ms.center.threads.find(t => t.id === 'thr_ops').reads.user.lastReadSequence === 3 && ms.center.threads.find(t => t.id === 'thr_ops').unread.user === 0 && (await text('[data-control-action="mark-thread-read"]')) === fmt(dicts.en, 'control.thread.read_done') && !(await text('[data-control-thread-id="thr_ops"]')).includes(fmt(dicts.en, 'control.threads.unread', { count: 2 })));
    const newForm = page.locator('[data-control-section="threads"] > form').first();
    await newForm.locator('input[type="text"]').fill('Publish check after verification');
    await newForm.locator('textarea').fill('Please hold publication until the independent review is attached and the captain approves.');
    check('new thread: captain recipient defaults checked; other members optional', (await newForm.locator('input[type="checkbox"]').evaluateAll(nodes => nodes.map(n => n.checked))).join(',') === 'true,false,false,false');
    await newForm.locator('label', { hasText: 'reviewer' }).locator('input').check();
    const postsBeforeNew = (await posts()).length;
    await page.evaluate(() => { window.__ccMock.config.postDelayMs = 240; });
    await page.locator('[data-control-action="create-thread"]').click();
    await page.waitForFunction(() => window.__ccMock.stats.posts.length > 0 && window.__ccMock.stats.posts[window.__ccMock.stats.posts.length - 1].path.endsWith('/control-center/threads'));
    check('new thread in-flight: no optimistic shadow thread, spinner state and aria-busy true', (await count('[data-control-thread-id="thr_new_1"]')) === 0 && (await count('[data-control-thread-id]')) === 2 && (await attr('[data-control-center]', 'aria-busy')) === 'true' && (await text('[data-control-action="create-thread"]')) === fmt(dicts.en, 'control.thread.creating') && (await value('[data-control-section="threads"] > form textarea')) === 'Please hold publication until the independent review is attached and the captain approves.');
    await shot('desktop-en-new-thread-submitting.png');
    const createdMsg = fmt(dicts.en, 'control.thread.create_accepted');
    await waitFeedback('success', createdMsg);
    await page.waitForSelector('[data-control-thread-id="thr_new_1"][aria-pressed="true"]');
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-control-message-id') === 'msg_new_1');
    const newPosts = (await posts()).slice(postsBeforeNew);
    check('new thread request: durably sends participants, title, content and valid requestId', newPosts.length === 1 && newPosts[0].path.endsWith('/control-center/threads') && JSON.stringify(newPosts[0].body.participants) === JSON.stringify(['captain','reviewer']) && newPosts[0].body.title === 'Publish check after verification' && newPosts[0].body.content === 'Please hold publication until the independent review is attached and the captain approves.' && requestIdOk(newPosts[0].body.requestId), JSON.stringify(newPosts[0]));
    check('new thread accepted: third oldest-last thread selected, newest message focused, form reset', (await page.locator('[data-control-thread-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-control-thread-id')))).join(',') === 'thr_ops,thr_review,thr_new_1' && (await text('[data-control-feedback]')).includes(createdMsg) && (await value('[data-control-section="threads"] > form input[type="text"]')) === '' && (await value('[data-control-section="threads"] > form textarea')) === '' && (await newForm.locator('input[type="checkbox"]').evaluateAll(nodes => nodes.map(n => n.checked))).join(',') === 'true,false,false,false');
    check('new thread delivery truth: queued badges for captain and reviewer only, zero delivered, copy avoids read/wake claims', (await page.locator('[data-control-message-id="msg_new_1"] [data-delivery-state]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-delivery-state') + ':' + n.getAttribute('data-delivery-recipient')))).join(',') === 'queued:captain,queued:reviewer' && (await count('[data-control-message-id="msg_new_1"] [data-delivery-state="delivered"]')) === 0 && createdMsg.includes('does not mean a member has read it or been woken'));
    ms = await mockState();
    const newThreadServer = ms.center.threads.find(t => t.id === 'thr_new_1');
    check('new thread server state: queued deliveries, participant-unread 1 for recipients and 0 for own actor', newThreadServer.messages[0].deliveries.every(d => d.state === 'queued') && newThreadServer.unread.captain === 1 && newThreadServer.unread.reviewer === 1 && newThreadServer.unread.user === 0);
    await scrollTo('[data-control-section="threads"]');
    await shot('desktop-en-new-thread-queued.png');
    await page.locator('[data-control-thread-id="thr_ops"]').click();
    await page.waitForFunction(() => document.querySelector('[data-control-thread-id="thr_ops"]')?.getAttribute('aria-pressed') === 'true');
    await page.evaluate(() => { window.__ccMock.config.postDelayMs = 0; });
    const explicitBody = 'Acknowledged: I will wait for your explicit go-ahead after the budget evidence is attached.';
    await page.locator('[data-control-message-id="msg_ops_2"] [data-control-action="reply-to"]').click();
    await page.waitForFunction(() => document.activeElement && document.activeElement.id.endsWith('-reply'));
    check('reply targeting: clicking Reply on captain #2 shows explicit target and moves focus to composer', (await count('[data-control-section="threads"] .ccComposerTarget')) === 1 && (await text('[data-control-section="threads"] .ccComposerTarget')).includes(fmt(dicts.en, 'control.thread.replying_to', { actor: 'Captain', sequence: 2, excerpt: 'Not yet. I will confirm once the budget guard evidence is green and the instruction edits are applied at a new epoch.' })) === false && (await text('[data-control-section="threads"] .ccComposerTarget')).includes('Captain') && (await text('[data-control-section="threads"] .ccComposerTarget')).includes('#2'));
    await page.locator('[data-control-section="threads"] .ccComposer textarea').fill(explicitBody);
    await page.evaluate(() => window.__ccMock.config.postFailures.push({ path: '/threads/reply', status: 503, code: 'internal_error' }));
    await page.locator('[data-control-action="send-reply"]').click();
    await waitFeedback('error', fmt(dicts.en, 'control.error.internal_error'));
    check('reply failure: localized error, draft and explicit target preserved, no new bubble, aria-busy cleared', (await attr('[data-control-feedback]', 'data-control-error-code')) === 'internal_error' && (await value('[data-control-section="threads"] .ccComposer textarea')) === explicitBody && (await count('[data-control-section="threads"] .ccComposerTarget')) === 1 && (await count('[data-control-message-id]')) === 3 && (await attr('[data-control-center]', 'aria-busy')) === 'false');
    ms = await mockState();
    check('reply failure: server mailbox has no new message', ms.center.threads.find(t => t.id === 'thr_ops').messages.length === 3);
    await shot('desktop-en-reply-failed.png');
    await page.locator('[data-control-action="send-reply"]').click();
    await waitFeedback('success', fmt(dicts.en, 'control.thread.reply_accepted'));
    await page.waitForSelector('[data-control-message-id="msg_ops_4"]');
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-control-message-id') === 'msg_ops_4');
    const replies = (await posts()).filter(x => x.path.endsWith('/threads/reply'));
    replyRequestIds = replies.map(x => x.body.requestId);
    check('reply retry: same thread/target/content/requestId reused after failure', replies.length === 2 && requestIdOk(replies[0].body.requestId) && replies[0].body.requestId === replies[1].body.requestId && replies.every(reply => reply.body.sessionId === 'sess_demo' && reply.body.teamId === 'team_demo' && reply.body.threadId === 'thr_ops' && reply.body.replyTo === 'msg_ops_2' && reply.body.content === explicitBody && requestIdOk(reply.body.requestId) && Object.keys(reply.body).length === 6) && JSON.stringify(replies[0].body) === JSON.stringify(replies[1].body), JSON.stringify(replyRequestIds));
    check('reply accepted: msg_ops_4 from user targets msg_ops_2 with localized quote, draft cleared, newest focused', (await attr('[data-control-message-id="msg_ops_4"]', 'data-from')) === 'user' && (await attr('[data-control-message-id="msg_ops_4"]', 'data-reply-to')) === 'msg_ops_2' && (await text('[data-control-message-id="msg_ops_4"] [data-control-reply-quote]')).includes('#2') && (await text('[data-control-message-id="msg_ops_4"] [data-control-reply-quote]')).includes('Not yet. I will confirm') && (await value('[data-control-section="threads"] .ccComposer textarea')) === '' && (await count('[data-control-section="threads"] .ccComposerTarget')) === 0);
    check('reply delivery truth: msg_ops_4 badges are queued only for captain and backend-dev, no delivered badge', (await page.locator('[data-control-message-id="msg_ops_4"] [data-delivery-state]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-delivery-state') + ':' + n.getAttribute('data-delivery-recipient')))).join(',') === 'queued:captain,queued:backend-dev');
    check('reply accepted: thread list reflects four messages and updated unread for other participants only', (await text('[data-control-thread-id="thr_ops"]')).includes(fmt(dicts.en, 'control.threads.message_count', { count: 4 })));
    ms = await mockState();
    const opsServer = ms.center.threads.find(t => t.id === 'thr_ops');
    check('reply server state: threaded reply persisted with queued deliveries; own user unread stays 0', opsServer.messages[3].id === 'msg_ops_4' && opsServer.messages[3].replyTo === 'msg_ops_2' && opsServer.messages[3].deliveries.every(d => d.state === 'queued') && opsServer.unread.user === 0 && opsServer.unread.captain === 1 && opsServer.unread['backend-dev'] === 1);
    await scrollTo('[data-control-section="threads"] .ccThreadBody');
    await shot('desktop-en-reply-threaded.png');
    const defaultBody = 'Default root reply for the release crew: keep the evidence trail attached.';
    await page.locator('[data-control-section="threads"] .ccComposer textarea').fill(defaultBody);
    check('default reply: no explicit target shown; composer explains root default', (await count('[data-control-section="threads"] .ccComposerTarget')) === 0 && (await text('[data-control-section="threads"] .ccComposer')).includes(fmt(dicts.en, 'control.thread.reply_default')));
    await page.locator('[data-control-action="send-reply"]').click();
    await page.waitForSelector('[data-control-message-id="msg_ops_5"]');
    await waitFeedback('success', fmt(dicts.en, 'control.thread.reply_accepted'));
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-control-message-id') === 'msg_ops_5');
    const allReplies = (await posts()).filter(x => x.path.endsWith('/threads/reply'));
    check('default reply: payload omits explicit replyTo, new requestId differs from explicit reply', allReplies.length === 3 && !Object.prototype.hasOwnProperty.call(allReplies[2].body, 'replyTo') && allReplies[2].body.content === defaultBody && requestIdOk(allReplies[2].body.requestId) && !replyRequestIds.includes(allReplies[2].body.requestId));
    check('default reply rendered on root: msg_ops_5 replyTo msg_ops_1 with generated root quote and queued badges only', (await attr('[data-control-message-id="msg_ops_5"]', 'data-reply-to')) === 'msg_ops_1' && (await text('[data-control-message-id="msg_ops_5"] [data-control-reply-quote]')).includes('#1') && (await text('[data-control-message-id="msg_ops_5"] [data-control-reply-quote]')).includes('Morning check-in') && (await page.locator('[data-control-message-id="msg_ops_5"] [data-delivery-state]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-delivery-state') + ':' + n.getAttribute('data-delivery-recipient')))).join(',') === 'queued:captain,queued:backend-dev');
  });

  await phase('desktop EN: dark theme', async () => {
    await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', ''));
    await scrollTo('[data-control-center]');
    await settle(180);
    await shot('desktop-en-dark-overview.png');
    await scrollTo('[data-control-section="threads"] .ccThreadBody');
    await settle(160);
    await shot('desktop-en-dark-threads.png');
    await scrollTo('[data-task-graph]');
    await settle(160);
    await shot('desktop-en-dark-graph.png');
    await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme'));
    await page.close();
  });

  const zhContext = await browser.newContext({ viewport: { width: 1360, height: 960 }, deviceScaleFactor: 1, locale: 'zh-CN', reducedMotion: 'reduce' });
  page = await newPage(zhContext, 'zh');
  await phase('desktop ZH localization and fresh-state flow', async () => {
    await page.evaluate(() => window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'zh' }));
    await waitReady();
    await page.evaluate(() => window.__CcEvidence.mountGraph(document.getElementById('graph-stage'), { lang: 'zh' }));
    await page.waitForSelector('[data-task-graph]');
    check('ZH: runtime, route guidance, edit lock and save label are localized', (await text('[data-runtime-status]')) === dicts.zh['control.runtime.running'] && (await text('[data-control-center]')).includes(dicts.zh['control.routes.fallback_unavailable']) && (await text('[data-control-center]')).includes(dicts.zh['control.runtime.edit_locked_hint']) && (await text('[data-control-action="save-instruction"]')) === dicts.zh['control.instruction.save']);
    const zhThreadIds = await page.locator('[data-control-thread-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-control-thread-id')));
    check('ZH: fresh fixture starts with two unread notifications and unread user check-in messages', zhThreadIds.join(',') === 'thr_ops,thr_review' && (await attr('[data-unread-notifications]', 'data-unread-notifications')) === '2' && (await text('[data-control-thread-id="thr_ops"]')).includes(fmt(dicts.zh, 'control.threads.unread', { count: 2 })));
    await shot('desktop-zh-overview.png');
    await scrollTo('[data-task-graph]');
    await settle(120);
    await shot('desktop-zh-graph.png');
    await graphCheck(dicts.zh, 'ZH');
    await scrollTo('[data-control-section="threads"]');
    await shot('desktop-zh-threads.png');
    await scrollTo('[data-control-section="notifications"]');
    await shot('desktop-zh-notifications.png');
    await scrollTo('[data-control-center]');
    await page.locator('[data-control-action="pause"]').click();
    await waitFeedback('info', fmt(dicts.zh, 'control.runtime.pause_requested'));
    check('ZH: pause confirmation and paused runtime labels localized', (await text('[data-runtime-status]')) === dicts.zh['control.runtime.paused'] && (await text('[data-control-feedback]')).includes(dicts.zh['control.runtime.pause_requested']));
    await scrollTo('[data-control-section="instructions"]');
    await page.locator('[data-control-section="instructions"] select').selectOption('member:backend-dev');
    await page.waitForSelector('[data-control-effective-instruction]');
    check('ZH: editable instruction form localizes labels while showing effective prompt', (await value('[data-control-section="instructions"] textarea')).startsWith('Implement budget guards') && (await text('[data-control-action="save-instruction"]')) === dicts.zh['control.instruction.save'] && (await text('[data-revision="1"]')).includes(dicts.zh['control.instruction.status_applied']));
    await shot('desktop-zh-instructions.png');
    await scrollTo('[data-control-center]');
    await page.locator('[data-control-action="resume-open"]').click();
    await page.waitForSelector('.host-modal-backdrop [role="dialog"]');
    const zhDialog = await text('[role="dialog"]');
    check('ZH: resume dialog title, body, pending state and actions localized', (await attr('[role="dialog"]', 'aria-label')) === dicts.zh['control.resume.title'] && zhDialog.includes(dicts.zh['control.resume.scope_notice']) && zhDialog.includes(dicts.zh['control.resume.no_pending']) && (await text('[data-control-action="resume-cancel"]')) === dicts.zh['control.resume.cancel'] && (await text('[data-control-action="resume-confirm"]')) === dicts.zh['control.resume.confirm'], zhDialog.replace(/\s+/g, ' ').slice(0, 260));
    await shot('desktop-zh-resume-dialog.png');
    await page.keyboard.press('Escape');
    await settle(100);
    check('ZH: Escape closes modal without POST', (await count('[data-modal-stub="true"]')) === 0 && (await mockState()).runtime.status === 'paused');
    await page.close();
  });

  const mobileEnContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'en-US', reducedMotion: 'reduce' });
  page = await newPage(mobileEnContext, 'en');
  await phase('mobile 390 EN: responsive layout, graph internal scroll, modal bounds', async () => {
    await page.evaluate(() => window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'en' }));
    await waitReady();
    await page.evaluate(() => window.__CcEvidence.mountGraph(document.getElementById('graph-stage'), { lang: 'en' }));
    await page.waitForSelector('[data-task-graph]');
    const geometry = async () => page.evaluate(() => ({ innerWidth: window.innerWidth, docScroll: document.documentElement.scrollWidth, bodyScroll: document.body.scrollWidth, control: (() => { const r = document.querySelector('[data-control-center]').getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; })() }));
    let m = await geometry();
    check('390 EN: no document-level horizontal overflow for control center or graph', m.innerWidth === 390 && m.docScroll <= 390 && m.bodyScroll <= 390 && m.control.left >= -1 && m.control.right <= 391, JSON.stringify(m));
    await shot('mobile-en-overview.png');
    await scrollTo('[data-task-graph]');
    await settle(120);
    await shot('mobile-en-graph.png');
    const tableScroll = await page.evaluate(() => { const node = document.querySelector('[data-graph-table-scroll]'); const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth, tabIndex: node.tabIndex }; });
    check('390 EN: dependency table scrolls inside its focusable region, not the page', tableScroll.left >= -1 && tableScroll.right <= 391 && tableScroll.scrollWidth > tableScroll.clientWidth && tableScroll.tabIndex === 0, JSON.stringify(tableScroll));
    await shot('mobile-en-graph-table.png', { selector: '[data-task-graph]' });
    for (const section of ['instructions', 'threads', 'notifications']) {
      await scrollTo('[data-control-section="' + section + '"]');
      await settle(110);
      m = await geometry();
      check('390 EN: ' + section + ' section keeps page within viewport', m.docScroll <= 390 && m.bodyScroll <= 390, JSON.stringify(m));
      await shot('mobile-en-' + section + '.png');
    }
    await scrollTo('[data-control-center]');
    await page.locator('[data-control-action="pause"]').click();
    await waitFeedback('info', fmt(dicts.en, 'control.runtime.pause_requested'));
    await page.locator('[data-control-action="resume-open"]').click();
    await page.waitForSelector('.host-modal-backdrop [role="dialog"]');
    const modalBox = await page.locator('.host-modal-backdrop [role="dialog"]').boundingBox();
    check('390 EN: resume dialog fits the viewport and keeps actions reachable', modalBox && modalBox.x >= 0 && modalBox.y >= 0 && modalBox.x + modalBox.width <= 390.5 && modalBox.y + modalBox.height <= 844.5, JSON.stringify(modalBox));
    await shot('mobile-en-resume-dialog.png');
    await page.keyboard.press('Escape');
    await settle(100);
    await page.close();
  });

  const mobileZhContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, locale: 'zh-CN', reducedMotion: 'reduce' });
  page = await newPage(mobileZhContext, 'zh');
  await phase('mobile 390 ZH: localized responsive evidence', async () => {
    await page.evaluate(() => window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'zh' }));
    await waitReady();
    await page.evaluate(() => window.__CcEvidence.mountGraph(document.getElementById('graph-stage'), { lang: 'zh' }));
    await page.waitForSelector('[data-task-graph]');
    let m = await page.evaluate(() => ({ innerWidth: window.innerWidth, docScroll: document.documentElement.scrollWidth, bodyScroll: document.body.scrollWidth }));
    check('390 ZH: no document horizontal overflow and localized title/runtime', m.docScroll <= 390 && m.bodyScroll <= 390 && (await text('[data-runtime-status]')) === dicts.zh['control.runtime.running'] && (await text('[data-control-center]')).includes(fmt(dicts.zh, 'control.title')), JSON.stringify(m));
    await shot('mobile-zh-overview.png');
    await scrollTo('[data-control-section="threads"]');
    await settle(110);
    await shot('mobile-zh-threads.png');
    await scrollTo('[data-control-section="notifications"]');
    await settle(110);
    await shot('mobile-zh-notifications.png');
    await scrollTo('[data-task-graph]');
    await settle(110);
    await shot('mobile-zh-graph.png');
    await scrollTo('[data-control-center]');
    await page.locator('[data-control-action="pause"]').click();
    await waitFeedback('info', fmt(dicts.zh, 'control.runtime.pause_requested'));
    await page.locator('[data-control-action="resume-open"]').click();
    await page.waitForSelector('.host-modal-backdrop [role="dialog"]');
    const box = await page.locator('.host-modal-backdrop [role="dialog"]').boundingBox();
    check('390 ZH: localized resume modal fits viewport', box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 390.5 && box.y + box.height <= 844.5, JSON.stringify(box));
    await shot('mobile-zh-resume-dialog.png');
    await page.keyboard.press('Escape');
    await settle(100);
    await page.close();
  });

  page = await newPage(enContext, 'en');
  await phase('lifecycle: periodic polling, unmount cleanup and in-flight abort', async () => {
    await page.evaluate(() => { window.__ccMock.reset(); window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'en', pollMs: 250 }); });
    await waitReady();
    const first = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    await page.waitForFunction((c) => window.__ccMock.stats.controlCenterGets > c, first.controlCenterGets);
    const second = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    check('polling: active panel fetches fresh control and team snapshots on the interval', second.controlCenterGets > first.controlCenterGets && second.stateGets > first.stateGets, JSON.stringify({ first: [first.controlCenterGets, first.stateGets], second: [second.controlCenterGets, second.stateGets] }));
    await page.evaluate(() => window.__CcEvidence.unmountControl());
    const stopped = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    await settle(650);
    const later = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    check('unmount: no further polling requests and the stage is cleared', later.controlCenterGets === stopped.controlCenterGets && later.stateGets === stopped.stateGets && (await page.locator('#stage').innerText()).trim() === '', JSON.stringify({ stopped: [stopped.controlCenterGets, stopped.stateGets], later: [later.controlCenterGets, later.stateGets] }));
    await page.evaluate(() => { window.__ccMock.reset(); window.__ccMock.config.getDelayMs = 500; window.__CcEvidence.mountControl(document.getElementById('stage'), { lang: 'en', pollMs: 250 }); });
    await page.waitForFunction(() => window.__ccMock.stats.controlCenterGets >= 1 && window.__ccMock.stats.stateGets >= 1);
    await page.evaluate(() => window.__CcEvidence.unmountControl());
    const atAbort = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    await settle(720);
    const afterAbort = await page.evaluate(() => ({ ...window.__ccMock.stats }));
    check('in-flight unmount: pending snapshot fetches abort, no error UI or late state updates, no more requests', atAbort.aborted >= 1 && afterAbort.controlCenterGets === atAbort.controlCenterGets && afterAbort.stateGets === atAbort.stateGets && (await page.locator('#stage').innerText()).trim() === '', JSON.stringify({ aborted: atAbort.aborted, before: [atAbort.controlCenterGets, atAbort.stateGets], after: [afterAbort.controlCenterGets, afterAbort.stateGets] }));
  });
  await enContext.close();
  await zhContext.close();
  await mobileEnContext.close();
  await mobileZhContext.close();
  await browser.close();
} catch (error) {
  process.stderr.write('HARNESS ERROR ' + (error && error.stack ? error.stack : String(error)) + '\n');
  checks.push({ name: 'harness', status: 'failed', detail: String(error && error.stack ? error.stack : error) });
  try { await browser.close(); } catch (_) {}
}
const passed = checks.filter(c => c.status === 'passed').length;
const failed = checks.length - passed;
report = {
  task: 't12 collaborative control-center UI and accessible task graph',
  status: failed === 0 ? 'passed' : 'failed',
  generatedAt: new Date().toISOString(),
  assertions: checks.length, passed, failed,
  pageErrors,
  screenshots,
  boundary: {
    component: 'Real compiled lib/client/ControlCenter.js + TaskGraphInsights.js + team-graph.js with lib/client/locales.js, bundled locally by rolldown.',
    api: 'MOCK: scripts/fixtures/control-center-browser-mock.js is a synthetic, in-memory, stateful fixture mirroring documented wire shapes. No backend process, no network, no installed plugin.',
    host: 'MOCK: local static token shim + scripts/fixtures/host-modal-stub.mjs stand-in for @deepseek-ai/dsh-client-ui-primitives Modal. Not real Desktop, not the real host Modal, not verified in an installed DSH profile.',
    browser: 'Headless cached Playwright Chromium + playwright-core from local tooling; not a packaged Electron/Desktop app.',
    limits: [
      'Server-authored notification and thread/collaboration prose is fixed English even in the ZH view; EN/ZH evidence covers client-authored chrome, labels, errors and graph states.',
      'Configured fallback-chain read/write is absent from the current HTTP contract; route cards show the /state effective route plus initial route fields and explicitly label chain configuration unavailable. No policy editor is claimed.',
      'Delivery badges reflect synthetic server delivery states only; queued is never presented as delivered, read or woken.',
      'Windows ACL confined-execution is out of scope for this client task and is not shown as functional isolation.'
    ],
  },
  checks,
};
writeFileSync(join(outDir, 'browser-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
process.stdout.write(JSON.stringify({ status: report.status, assertions: report.assertions, passed: report.passed, failed: report.failed, screenshots: report.screenshots.length, pageErrors: report.pageErrors.length, report: 'docs/control-center-verification/browser-report.json' }, null, 2) + '\n');
process.exitCode = failed === 0 ? 0 : 1;
