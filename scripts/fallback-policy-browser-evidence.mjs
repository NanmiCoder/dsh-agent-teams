#!/usr/bin/env node
/**
 * Local browser evidence harness for t22: the REAL compiled FallbackPolicyEditor
 * (lib/client/FallbackPolicyEditor.js) inside headless Chromium.
 *
 * Honest boundary: API = SYNTHETIC stateful in-memory fixture (fixtures/fallback-policy-browser-mock.js),
 * NOT the AgentTeams backend and NO provider validation. Theme = local token shim + project ThemeTokens CSS.
 * Host = no installed Desktop shell or Electron; CSS module imports are identity proxies in this harness.
 * All revisions, routes and failure envelopes are synthetic. No network or provider was contacted.
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const outDir = join(repo, 'docs', 'fallback-policy-verification');
rmSync(outDir, { recursive: true, force: true }); mkdirSync(outDir, { recursive: true });
const require = createRequire(import.meta.url);
const locales = await import(pathToFileURL(join(repo, 'lib', 'client', 'locales.js')).href);
const dicts = { en: locales.en, zh: locales.zh };
function fmt(dict, key, params) { let value = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : 'MISSING:' + key; if (params) for (const name of Object.keys(params)) value = value.split('{' + name + '}').join(String(params[name])); return value; }
function firstExisting(candidates, label) { for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate; throw new Error('Missing ' + label + '; checked: ' + candidates.filter(Boolean).join(' | ')); }
function loadPlaywright() {
  const cache = 'C:/Users/Trung/AppData/Local/npm-cache/_npx'; const dirs = [];
  if (process.env.CC_PLAYWRIGHT_CORE) dirs.push(process.env.CC_PLAYWRIGHT_CORE);
  if (existsSync(cache)) for (const entry of readdirSync(cache)) { const dir = join(cache, entry, 'node_modules', 'playwright-core'); if (existsSync(join(dir, 'package.json'))) dirs.push(dir); }
  dirs.push('C:/Users/Trung/AppData/Roaming/npm/node_modules/openclaw/node_modules/playwright-core');
  const dir = firstExisting(dirs.map(d => join(d, 'package.json')), 'playwright-core').replace(/[\\/]package\.json$/, '');
  return require(dir);
}
function chromePath() {
  const local = 'C:/Users/Trung/AppData/Local/ms-playwright'; const candidates = [process.env.CC_CHROME_PATH];
  if (existsSync(local)) for (const entry of readdirSync(local)) if (entry.startsWith('chromium-')) candidates.push(join(local, entry, 'chrome-win64', 'chrome.exe'));
  candidates.push('C:/Program Files/Google/Chrome/Application/chrome.exe');
  return firstExisting(candidates, 'Chromium executable');
}
async function bundleComponent() {
  const pnpm = join(repo, 'node_modules', '.pnpm');
  const rolldownDir = readdirSync(pnpm).find(n => n.startsWith('rolldown@'));
  if (!rolldownDir) throw new Error('rolldown runtime not found in pnpm store');
  const { rolldown } = await import(pathToFileURL(join(pnpm, rolldownDir, 'node_modules', 'rolldown', 'dist', 'index.mjs')).href);
  const tmp = mkdtempSync(join(repo, '.fb-evidence-'));
  try {
    const entry = join(tmp, 'entry.mjs');
    const client = (name) => pathToFileURL(join(repo, 'lib', 'client', name)).href;
    const lines = [
      "import React from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import { FallbackPolicyEditor } from '" + client('FallbackPolicyEditor.js') + "';",
      "import { en, zh } from '" + client('locales.js') + "';",
      'const dictionaries = { en, zh }; let mounted = null;',
      'function translate(lang) { const dict = dictionaries[lang]; return (key, params) => { let value = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key; if (params) for (const name of Object.keys(params)) value = value.split("{" + name + "}").join(String(params[name])); return value; }; }',
      'window.__FbEvidence = {',
      '  mount(element, options) {',
      '    if (mounted) { mounted.root.unmount(); mounted = null; }',
      '    const opts = options || {}; const lang = opts.lang === "zh" ? "zh" : "en"; const active = opts.active !== false; const memberId = opts.memberId || "backend-dev";',
      '    const team = { captainSessionId: "sess_demo", teamId: "team_demo" };',
      '    const member = { id: memberId, name: memberId, provider: "anthropic", model: "claude-sonnet-4", fallbackActive: true };',
      '    const props = { team, member, active, pollMs: opts.pollMs || 60000, t: translate(lang), fetchImpl: (url, init) => window.__fbMock.fetch(url, init) };',
      '    const root = createRoot(element); root.render(React.createElement(FallbackPolicyEditor, props)); mounted = { root, lang }; return true;',
      '  },',
      '  unmount() { if (mounted) { mounted.root.unmount(); mounted = null; return true; } return false; },',
      '};',
    ];
    writeFileSync(entry, lines.join('\n'), 'utf8');
    const cssProxy = { name: 'evidence-css-proxy', resolveId(source) { if (source.endsWith('.module.css')) return '\\0evidence-css:' + source + '.mjs'; }, load(id) { if (id.startsWith('\\0evidence-css:')) return 'export default new Proxy({}, { get: (_, key) => typeof key === "string" ? key : "" });'; } };
    const envProxy = { name: 'evidence-node-env', transform(code) { if (code.includes('process.env.NODE_ENV')) return { code: code.split('process.env.NODE_ENV').join('"production"') }; } };
    const bundle = await rolldown({ input: entry, platform: 'browser', plugins: [cssProxy, envProxy] });
    try { const generated = await bundle.generate({ format: 'iife', codeSplitting: false, sourcemap: false }); return generated.output[0].code; } finally { await bundle.close(); }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
const hostShimCss = [
  ':root { color-scheme: light; --dsw-alias-bg-base: #f3f6fb; --dsw-alias-bg-layer-1: #ffffff; --dsw-alias-bg-layer-2: #ffffff; --dsw-alias-border-l2: #d5dfed; --dsw-alias-label-primary: #172235; --dsw-alias-label-secondary: #526178; --dsw-alias-label-tertiary: #7888a0; --dsw-alias-label-primary-inverted: #ffffff; --dsw-alias-state-business-primary: #3f63f4; --dsw-alias-state-success-primary: #118a57; --dsw-alias-state-warn-primary: #c77706; --dsw-alias-state-error-primary: #d14343; }',
  'body[data-ds-dark-theme] { color-scheme: dark; --dsw-alias-bg-base: #0b1220; --dsw-alias-bg-layer-1: #121c2d; --dsw-alias-bg-layer-2: #162238; --dsw-alias-border-l2: #283850; --dsw-alias-label-primary: #e7effc; --dsw-alias-label-secondary: #a8b8d1; --dsw-alias-label-tertiary: #7f91ad; --dsw-alias-label-primary-inverted: #0b1220; --dsw-alias-state-business-primary: #80a0ff; --dsw-alias-state-success-primary: #48cb91; --dsw-alias-state-warn-primary: #f2b255; --dsw-alias-state-error-primary: #ff7f7f; }',
  'html, body { margin: 0; padding: 0; background: #edf2f9; } body { font-family: Inter, "Segoe UI", system-ui, -apple-system, "Microsoft YaHei", sans-serif; -webkit-font-smoothing: antialiased; } body[data-ds-dark-theme] { background: #070d18; }',
  '.evidence-shell { min-height: 100vh; box-sizing: border-box; padding: 24px 20px 44px; background: radial-gradient(ellipse 70% 42% at 80% 0%, rgba(63, 99, 244, 0.10), transparent 60%), linear-gradient(160deg, #edf3fa 0%, #e6edf7 100%); } body[data-ds-dark-theme] .evidence-shell { background: radial-gradient(ellipse 70% 42% at 80% 0%, rgba(128, 160, 255, 0.12), transparent 60%), #070d18; }',
  '.evidence-banner { max-width: 820px; margin: 0 auto 14px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 14px; color: #526178; font-size: 12px; line-height: 1.5; } .evidence-banner strong { color: #24324a; font-weight: 650; letter-spacing: 0.01em; } body[data-ds-dark-theme] .evidence-banner { color: #9fb0ca; } body[data-ds-dark-theme] .evidence-banner strong { color: #dce7f8; }',
  '.evidence-caption { max-width: 820px; margin: 0 auto 10px; color: #526178; font-size: 12px; line-height: 1.5; } body[data-ds-dark-theme] .evidence-caption { color: #9fb0ca; }',
  '.evidence-stage { max-width: 820px; margin: 0 auto; font-family: Inter, "Segoe UI", system-ui, -apple-system, "Microsoft YaHei", sans-serif; font-size: 14px; line-height: 1.5; }',
  '@media (max-width: 520px) { .evidence-shell { padding: 10px 6px 26px; } .evidence-banner { padding: 0 4px; font-size: 10.5px; gap: 2px 8px; } .evidence-banner strong { font-size: 11px; } .evidence-caption { padding: 0 6px; font-size: 11px; } }',
].join('\n');
function buildHtml(bundleCode, lang) {
  const mockPageJs = readFileSync(join(here, 'fixtures', 'fallback-policy-browser-mock.js'), 'utf8');
  const themeCss = readFileSync(join(repo, 'src', 'client', 'ThemeTokens.module.css'), 'utf8').replace(':global(body[data-ds-dark-theme]) .porcelainScope', 'body[data-ds-dark-theme] .porcelainScope');
  const fbCss = readFileSync(join(repo, 'src', 'client', 'FallbackPolicy.module.css'), 'utf8');
  const safe = (text) => text.replace(/<\/script/gi, '<\\/script');
  return ['<!doctype html><html lang="' + lang + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AgentTeams fallback policy evidence harness</title><style>', hostShimCss, themeCss, fbCss, '</style></head><body><div class="evidence-shell"><div class="evidence-banner"><strong>AgentTeams member fallback policy — evidence harness</strong><span>Local token shim · synthetic in-memory API · not Desktop, installed host or backend data</span></div><p class="evidence-caption">Real compiled FallbackPolicyEditor · synthetic routes and revisions · no provider validation was performed</p><div id="stage" class="evidence-stage"></div></div><script>', mockPageJs, '</script><script>', safe(bundleCode), '</script></body></html>'].join('\n');
}
const playwright = loadPlaywright();
const browser = await playwright.chromium.launch({ executablePath: chromePath(), headless: true, args: ['--no-sandbox', '--disable-gpu'] });
process.stderr.write('bundling compiled fallback editor...\n');
const bundleCode = await bundleComponent(); process.stderr.write('bundle bytes=' + bundleCode.length + '\n');
const checks = []; const screenshots = []; const pageErrors = []; const observations = []; let page = null; let context = null;
function check(name, condition, detail) { const item = { name, status: condition ? 'passed' : 'failed' }; if (condition) { if (detail !== undefined) item.detail = String(detail).slice(0, 420); } else { item.detail = detail === undefined ? 'assertion false' : String(detail).slice(0, 900); process.stderr.write('FAIL ' + name + ' — ' + item.detail + '\n'); } checks.push(item); return Boolean(condition); }
async function phase(name, fn) { try { await fn(); } catch (error) { checks.push({ name: 'phase: ' + name, status: 'failed', detail: String(error && error.stack ? error.stack.split('\n').slice(0, 6).join(' / ') : error) }); process.stderr.write('PHASE ERROR ' + name + ': ' + String(error) + '\n'); } }
async function shot(name, options) { const opts = options || {}; const path = join(outDir, name); if (opts.selector) await page.locator(opts.selector).first().screenshot({ path }); else await page.screenshot({ path, fullPage: opts.fullPage === true }); screenshots.push(name); }
async function newPage(ctx, lang) { const p = await ctx.newPage(); p.setDefaultTimeout(8000); p.on('pageerror', error => { pageErrors.push(lang + ': ' + String(error)); process.stderr.write('PAGEERROR ' + String(error) + '\n'); }); p.on('console', message => { if (message.type() === 'error') process.stderr.write('CONSOLE error ' + message.text().slice(0, 240) + '\n'); }); await p.setContent(buildHtml(bundleCode, lang), { waitUntil: 'load' }); await p.waitForFunction(() => Boolean(window.__FbEvidence && window.__fbMock)); return p; }
const text = async (sel) => page.locator(sel).first().innerText();
const attr = async (sel, name) => page.locator(sel).first().getAttribute(name);
const count = async (sel) => page.locator(sel).count();
const value = async (sel) => page.locator(sel).first().inputValue();
const settle = (ms) => page.waitForTimeout(ms === undefined ? 100 : ms);
async function scrollTo(sel) { await page.evaluate(s => { const node = document.querySelector(s); if (node) node.scrollIntoView({ block: 'start' }); }, sel); await settle(120); }
async function waitStatus(status, extra) { await page.waitForSelector('[data-fallback-policy][data-fallback-status="' + status + '"]'); if (extra) await page.waitForSelector(extra); }
async function waitIdle(status) { await waitStatus(status || 'ready'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false'); }
async function reset(opts) { await page.evaluate(() => window.__fbMock.reset()); await page.evaluate((o) => window.__FbEvidence.mount(document.getElementById('stage'), o), opts || {}); }
async function unmount() { await page.evaluate(() => window.__FbEvidence.unmount()); }
async function mockState() { return page.evaluate(() => window.__fbMock.inspect()); }
async function mockStats() { return page.evaluate(() => window.__fbMock.stats()); }
async function configure(patch) { await page.evaluate((p) => { Object.assign(window.__fbMock.config(), p); }, patch); }
async function queueFailure(failure) { await page.evaluate((f) => { window.__fbMock.config().postFailures.push(f); }, failure); }
const rowSel = (action, index) => '[data-fallback-action="' + action + '"][data-fallback-row="' + index + '"]';
const inputSel = (field, index) => '[data-fallback-input="' + field + '"][data-fallback-row="' + index + '"]';
async function fill(field, index, val) { await page.locator(inputSel(field, index)).fill(val); }
async function clickRow(action, index) { await page.locator(rowSel(action, index)).click(); }
async function click(action) { await page.locator('[data-fallback-action="' + action + '"]').click(); }
async function rowsNow() { return page.locator('[data-fallback-input="provider"]').evaluateAll((nodes) => nodes.map((node) => ({ row: Number(node.getAttribute('data-fallback-row')), provider: node.value, model: node.parentElement.parentElement.querySelector('[data-fallback-input="model"]').value }))); }
async function savedNow() { return page.locator('[data-fallback-saved-chain] li').evaluateAll((nodes) => nodes.map((node) => node.textContent)); }
async function observe(label) { const stats = await mockStats(); observations.push({ label, gets: stats.gets, getUrls: stats.getUrls, posts: stats.posts.map(p => ({ path: p.path, rawBody: p.rawBody, body: p.body })) }); }
const route = (provider, model) => ({ provider, model });
const routeText = (r) => r.provider + ' / ' + r.model;
const isDisabled = async (sel) => page.locator(sel).first().isDisabled();
const focusedData = async (name) => page.evaluate((n) => { const el = document.activeElement; return el ? el.getAttribute(n) : null; }, name);
const originalChain = [route('anthropic', 'claude-sonnet-4'), route('openai', 'gpt-5.2')];

try {
  context = await browser.newContext({ viewport: { width: 1360, height: 960 }, locale: 'en-US', colorScheme: 'light', reducedMotion: 'reduce' });
  page = await newPage(context, 'en');
  const D = dicts.en;
  await phase('loading state', async () => {
    await page.evaluate(() => window.__fbMock.reset()); await configure({ getDelayMs: 550 });
    await page.evaluate(() => window.__FbEvidence.mount(document.getElementById('stage'), { lang: 'en', pollMs: 60000 }));
    await waitStatus('loading');
    check('loading: section exposes loading status and aria-busy', await attr('[data-fallback-policy]', 'aria-busy') === 'true' && await attr('[data-fallback-policy]', 'data-fallback-poll') === 'on');
    check('loading: localized loading copy shown', (await text('[data-fallback-policy]')).includes(D['fallback.loading']));
    check('loading: no editable inputs, actions or revision are rendered before the first GET', await count('[data-fallback-input]') === 0 && await count('[data-fallback-editor]') === 0 && await count('[data-fallback-revision]') === 0 && await count('[data-fallback-action="save"]') === 0);
    check('loading: refresh is disabled while the initial read is pending', await isDisabled('[data-fallback-action="refresh"]'));
    await shot('desktop-en-loading.png');
    await waitIdle('ready'); await configure({ getDelayMs: 0 });
    check('loading: ready after delayed synthetic GET', (await mockStats()).gets === 1);
  });
  await phase('initial error and retry', async () => {
    await page.evaluate(() => window.__fbMock.reset()); await configure({ failGets: 1, getFailure: { status: 503, code: 'internal_error', error: 'synthetic-internal-prose-should-not-surface' } });
    await page.evaluate(() => window.__FbEvidence.mount(document.getElementById('stage'), { lang: 'en', pollMs: 60000 }));
    await waitIdle('error');
    const panel = await text('[data-fallback-error]');
    check('initial error: localized guidance and raw code attributed', panel.includes(D['fallback.error.title']) && panel.includes(D['fallback.error.unavailable']) && await attr('[data-fallback-error]', 'data-fallback-error-code') === 'internal_error', panel);
    check('initial error: raw synthetic server prose is not displayed', !panel.includes('synthetic-internal-prose-should-not-surface'));
    check('initial error: no editor or revision is shown', await count('[data-fallback-editor]') === 0 && await count('[data-fallback-input]') === 0, 'editor count ' + await count('[data-fallback-editor]'));
    await shot('desktop-en-initial-error.png');
    await click('retry'); await waitIdle('ready');
    check('initial error: retry recovers with authoritative server content', (await savedNow()).join('|') === originalChain.map(routeText).join('|') && (await mockStats()).gets === 2);
  });
  const initialRev = (await mockState()).members[0].revision;
  await phase('ready summary and initial contract', async () => {
    check('ready: policy, editable, poll and busy attributes', await attr('[data-fallback-policy]', 'data-fallback-status') === 'ready' && await attr('[data-fallback-policy]', 'data-fallback-editable') === 'true' && await attr('[data-fallback-policy]', 'data-fallback-busy') === 'false' && await attr('[data-fallback-policy]', 'aria-busy') === 'false');
    check('ready: revision is shown and bound to fetched fp1 token', /^fp1_[A-Za-z0-9_-]{16}$/.test(initialRev) && await text('[data-fallback-revision]') === initialRev, initialRev);
    check('ready: primary, effective and active route facts are distinct and accurate', await text('[data-fallback-primary]') === 'deepseek / deepseek-chat' && await text('[data-fallback-effective]') === 'anthropic / claude-sonnet-4' && await attr('[data-fallback-source]', 'data-fallback-source') === 'fallback' && await count('[data-fallback-active]') === 1);
    check('ready: ordered saved chain matches server view', JSON.stringify(await savedNow()) === JSON.stringify(originalChain.map(routeText)));
    const rows = await rowsNow(); check('ready: editable rows reflect saved order without dirty state', rows.length === 2 && rows[0].provider === 'anthropic' && rows[0].model === 'claude-sonnet-4' && rows[1].provider === 'openai' && rows[1].model === 'gpt-5.2' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false');
    check('ready: pristine form disables save and discard', await isDisabled('[data-fallback-action="save"]') && await isDisabled('[data-fallback-action="discard"]'));
    check('ready: route counter reports 2 of 8', await attr('[data-fallback-count]', 'data-fallback-count') === '2' && await attr('[data-fallback-count]', 'data-fallback-max') === '8');
    await shot('desktop-en-ready.png');
  });
  await phase('validation, ordering and discard', async () => {
    await fill('provider', 0, ''); await waitStatus('ready', '[data-fallback-validation="incomplete"]');
    const issue = await text('[data-fallback-validation]');
    check('validation: blank provider reports incomplete row 1 and blocks save', issue === fmt(D, 'fallback.validation.incomplete', { row: 1 }) && await isDisabled('[data-fallback-action="save"]') && await attr(inputSel('provider', 0), 'aria-invalid') === 'true', issue);
    check('validation: dirty indicator and discard become available', await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && !(await isDisabled('[data-fallback-action="discard"]')));
    await shot('desktop-en-validation.png');
    await fill('provider', 0, 'deepseek'); await fill('model', 0, 'deepseek-chat'); await waitStatus('ready', '[data-fallback-validation="duplicate_primary"]');
    check('validation: a backup equal to the configured primary is rejected with localized copy', (await text('[data-fallback-validation]')) === fmt(D, 'fallback.validation.duplicate_primary', { row: 1 }) && await isDisabled('[data-fallback-action="save"]'));
    await fill('provider', 0, 'anthropic'); await fill('model', 0, 'claude-sonnet-4'); await page.waitForFunction(() => !document.querySelector('[data-fallback-validation]'));
    check('validation: restoring baseline content clears dirty state and disables save again', await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false' && await isDisabled('[data-fallback-action="save"]') && await isDisabled('[data-fallback-action="discard"]'));
    await clickRow('move-down', 0); await settle();
    let rows = await rowsNow(); check('ordering: move down swaps adjacent draft routes only', rows[0].provider === 'openai' && rows[1].provider === 'anthropic' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true');
    check('ordering: moving first row up or last row down is disabled at boundaries', await isDisabled(rowSel('move-up', 0)) && await isDisabled(rowSel('move-down', 1)));
    await shot('desktop-en-draft-order.png');
    await click('discard'); await page.waitForFunction(() => document.querySelector('[data-fallback-dirty]')?.getAttribute('data-fallback-dirty') === 'false'); rows = await rowsNow();
    check('discard: restores server order without a POST', rows[0].provider === 'anthropic' && rows[1].provider === 'openai' && (await mockStats()).posts.length === 0);
  });
  await phase('save with pending receipt and fresh GET', async () => {
    await clickRow('move-down', 0); await click('add-route'); await settle(); await fill('provider', 2, ' google '); await fill('model', 2, ' gemini-2.5-pro ');
    check('draft: three routes, unique next-row ids, save enabled when valid and dirty', await attr('[data-fallback-count]', 'data-fallback-count') === '3' && !(await isDisabled('[data-fallback-action="save"]')));
    const before = await mockStats(); await observe('before-save'); await configure({ postDelayMs: 420 });
    await page.locator('[data-fallback-action="save"]').focus(); await page.keyboard.press('Enter');
    await page.waitForSelector('[data-fallback-policy][data-fallback-status="ready"][data-fallback-busy="true"]');
    check('saving: keyboard submit shows busy state while server state is not optimistically accepted', await attr('[data-fallback-policy]', 'aria-busy') === 'true' && await text('[data-fallback-revision]') === initialRev && JSON.stringify(await savedNow()) === JSON.stringify(originalChain.map(routeText)) && await count('[data-fallback-feedback]') === 0);
    check('saving: inputs and save are disabled and status announces saving policy', await isDisabled(inputSel('provider', 0)) && await isDisabled('[data-fallback-action="save"]') && (await text('[data-fallback-action="save"]')).includes(D['fallback.save.saving']));
    check('saving: no POST has been observed yet by the delayed fixture', (await mockStats()).posts.length === before.posts.length);
    await shot('desktop-en-saving.png');
    await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false');
    const afterState = await mockState(); const updated = afterState.members[0]; const stats = await mockStats(); const post = stats.posts[stats.posts.length - 1]; await observe('after-save');
    check('saved: notice reports server revision and fresh GET read-back', (await text('[data-fallback-feedback]')).includes(fmt(D, 'fallback.save.saved', { revision: updated.revision })) && (await text('[data-fallback-feedback]')).includes(D['fallback.save.read_fresh']));
    check('saved: revision changed and matches server response, not the previous revision', updated.revision !== initialRev && await text('[data-fallback-revision]') === updated.revision);
    check('saved: wire POST is exactly the five contract fields and trimmed ordered draft', post.rawBody === JSON.stringify({ sessionId: 'sess_demo', teamId: 'team_demo', memberId: 'backend-dev', revision: initialRev, fallbackChain: [route('openai', 'gpt-5.2'), route('anthropic', 'claude-sonnet-4'), route('google', 'gemini-2.5-pro')] }), post.rawBody);
    check('saved: fresh GET follows POST before acceptance', stats.getUrls.length === before.getUrls.length + 1 && stats.gets === before.gets + 1 && post.path === '/plugins/dsh-agent-teams/control-center/fallback');
    check('saved: UI adopts trimmed server chain and clears dirty state', JSON.stringify(await savedNow()) === JSON.stringify(['openai / gpt-5.2', 'anthropic / claude-sonnet-4', 'google / gemini-2.5-pro']) && JSON.stringify((await rowsNow()).map(r => r.provider + ' / ' + r.model)) === JSON.stringify(['openai / gpt-5.2', 'anthropic / claude-sonnet-4', 'google / gemini-2.5-pro']) && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false' && await isDisabled('[data-fallback-action="save"]'));
    check('saved: notice is focused for keyboard and screen-reader feedback', await focusedData('data-fallback-feedback') === 'success');
    check('saved: primary, effective route, source and active flags remain untouched', await text('[data-fallback-primary]') === 'deepseek / deepseek-chat' && await text('[data-fallback-effective]') === 'anthropic / claude-sonnet-4' && await attr('[data-fallback-source]', 'data-fallback-source') === 'fallback' && await count('[data-fallback-active]') === 1);
    await shot('desktop-en-saved.png'); await configure({ postDelayMs: 0 });
  });
  await phase('accepted update with follow-up GET warning', async () => {
    await fill('model', 0, 'gpt-5.2-mini'); await configure({ nextFollowUpGets: 1 });
    const prevRev = await text('[data-fallback-revision]'); await click('save');
    await page.waitForSelector('[data-fallback-feedback="warning"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false');
    const nextRev = await text('[data-fallback-revision]'); const notice = await text('[data-fallback-feedback]'); const state = await mockState();
    check('follow-up warning: POST-confirmed policy is shown with explicit warning, never read-back confirmation', nextRev !== prevRev && state.members[0].revision === nextRev && notice.includes(fmt(D, 'fallback.save.saved', { revision: nextRev })) && notice.includes(D['fallback.save.refresh_warning']) && !notice.includes(D['fallback.save.read_fresh']), JSON.stringify({ prevRev, nextRev, serverRev: state.members[0].revision, notice, freshCopy: notice.includes(D['fallback.save.read_fresh']), warnCopy: notice.includes(D['fallback.save.refresh_warning']) }));
    check('follow-up warning: stale status explains the last confirmed policy and offers retry', await attr('[data-fallback-policy]', 'data-fallback-status') === 'stale' && (await text('[data-fallback-stale]')).includes(D['fallback.stale.title']) && JSON.stringify(await savedNow()) === JSON.stringify(['openai / gpt-5.2-mini', 'anthropic / claude-sonnet-4', 'google / gemini-2.5-pro']));
    await shot('desktop-en-followup-warning.png'); await click('retry'); await waitIdle('ready');
    check('follow-up warning: retry clears stale state', await count('[data-fallback-stale]') === 0);
  });
  await phase('background refresh failure keeps last confirmed policy', async () => {
    const rev = await text('[data-fallback-revision]'); await configure({ failGets: 1, getFailure: { status: 503, code: 'internal_error', error: 'synthetic-stale-secret' } });
    await click('refresh'); await waitIdle('stale'); const stale = await text('[data-fallback-stale]');
    check('stale: localized title, explanation and error guidance while prior policy stays visible', stale.includes(D['fallback.stale.title']) && stale.includes(D['fallback.stale.body']) && stale.includes(D['fallback.error.unavailable']) && !stale.includes('synthetic-stale-secret') && await text('[data-fallback-revision]') === rev && JSON.stringify(await savedNow()) === JSON.stringify(['openai / gpt-5.2-mini', 'anthropic / claude-sonnet-4', 'google / gemini-2.5-pro']), JSON.stringify({ stale, rev, shownRev: await text('[data-fallback-revision]'), saved: await savedNow(), title: stale.includes(D['fallback.stale.title']), body: stale.includes(D['fallback.stale.body']), unavailable: stale.includes(D['fallback.error.unavailable']), leaked: stale.includes('synthetic-stale-secret'), expectedBody: D['fallback.stale.body'] }));
    await shot('desktop-en-stale.png'); await click('retry'); await waitIdle('ready'); check('stale: retry returns to ready', await count('[data-fallback-stale]') === 0);
  });
  let externalRev = '';
  await phase('external server change and revision conflict', async () => {
    const baseRev = await text('[data-fallback-revision]'); await fill('model', 0, 'gpt-5.2-preview'); await settle();
    const external = await page.evaluate(() => window.__fbMock.setSaved('backend-dev', [{ provider: 'anthropic', model: 'claude-sonnet-4' }, { provider: 'openai', model: 'gpt-5.2' }, { provider: 'meta', model: 'llama-4' }])); externalRev = external.revision;
    await configure({ getDelayMs: 180 }); await click('refresh'); await waitIdle('ready'); await configure({ getDelayMs: 0 });
    let draft = await rowsNow(); let notice = await attr('[data-fallback-external-change]', 'data-fallback-base-revision') + '|' + await attr('[data-fallback-external-change]', 'data-fallback-current-revision');
    check('external change: poll keeps dirty draft bound to its starting revision', draft.length === 3 && draft[0].provider === 'openai' && draft[0].model === 'gpt-5.2-preview' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && JSON.stringify(draft.map(r => r.provider + ' / ' + r.model)) !== JSON.stringify(await savedNow()), JSON.stringify({ draft, saved: await savedNow() }));
    const bannerText = await text('[data-fallback-external-change]');
    check('external change: banner names base and current fp1 revisions, saved summary shows latest server chain', notice === baseRev + '|' + externalRev && (await savedNow()).length === 3 && bannerText.includes(baseRev) && bannerText.includes(externalRev), JSON.stringify({ notice, baseRev, externalRev, bannerText, saved: await savedNow(), template: D['fallback.editor.server_moved'], baseInText: bannerText.includes(baseRev), externalInText: bannerText.includes(externalRev) }));
    await shot('desktop-en-external-change.png');
    await queueFailure({ status: 409, code: 'revision_conflict', details: { currentRevision: externalRev }, error: 'synthetic-conflict-prose-secret' }); await click('save');
    await page.waitForSelector('[data-fallback-feedback="error"][data-fallback-error-code="revision_conflict"]');
    const errorText = await text('[data-fallback-feedback]'); const stats = await mockStats(); const post = stats.posts[stats.posts.length - 1]; await observe('after-conflict');
    check('conflict: save used the draft-bound stale revision, not the latest revision', post.body.revision === baseRev && post.body.revision !== externalRev && post.body.fallbackChain[0].model === 'gpt-5.2-preview', JSON.stringify({ postBody: post.body, baseRev, externalRev }));
    check('conflict: localized guidance includes server-reported current revision and excludes raw prose', errorText.includes(D['fallback.error.conflict']) && errorText.includes(fmt(D, 'fallback.error.current_revision', { revision: externalRev })) && !errorText.includes('synthetic-conflict-prose-secret'), errorText);
    check('conflict: draft remains dirty and server saved chain is unchanged', (await rowsNow())[0].model === 'gpt-5.2-preview' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && JSON.stringify((await mockState()).members[0].fallbackChain) === JSON.stringify([route('anthropic', 'claude-sonnet-4'), route('openai', 'gpt-5.2'), route('meta', 'llama-4')]));
    check('conflict: error feedback is focused and offers reload latest', await focusedData('data-fallback-feedback') === 'error' && await count('[data-fallback-feedback] [data-fallback-action="reload-latest"]') === 1);
    await shot('desktop-en-conflict.png');
    await click('reload-latest'); await page.waitForFunction(() => document.querySelectorAll('[data-fallback-input="provider"]').length === 3 && document.querySelector('[data-fallback-dirty]')?.getAttribute('data-fallback-dirty') === 'false'); await waitIdle('ready');
    const reloaded = { rows: await rowsNow(), errors: await count('[data-fallback-feedback]'), rev: await text('[data-fallback-revision]') };
    check('conflict: reload latest replaces the stale draft with current server chain and clears the error', JSON.stringify(reloaded.rows) === JSON.stringify([{ row: 0, provider: 'anthropic', model: 'claude-sonnet-4' }, { row: 1, provider: 'openai', model: 'gpt-5.2' }, { row: 2, provider: 'meta', model: 'llama-4' }]) && reloaded.errors === 0 && reloaded.rev === externalRev, JSON.stringify({ reloaded, externalRev }));
  });
  await phase('rejected routes keep draft and retry with fresh revision', async () => {
    await fill('model', 0, 'claude-opus-4'); await settle();
    await queueFailure({ status: 400, code: 'invalid_fallback_route', error: 'synthetic-host-route-detail-secret' }); await click('save');
    await page.waitForSelector('[data-fallback-feedback="error"][data-fallback-error-code="invalid_fallback_route"]'); let err = await text('[data-fallback-feedback]');
    check('route rejected: localized invalid-route guidance, raw code attributed, raw host detail hidden', err.includes(D['fallback.error.invalid_route']) && !err.includes('synthetic-host-route-detail-secret') && await attr('[data-fallback-feedback]', 'data-fallback-error-code') === 'invalid_fallback_route', err);
    check('route rejected: draft is retained and revision remains the last confirmed one', (await rowsNow())[0].model === 'claude-opus-4' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && await text('[data-fallback-revision]') === externalRev);
    await shot('desktop-en-invalid-route.png');
    await queueFailure({ status: 503, code: 'fallback_validation_unavailable', error: 'synthetic-validation-down' }); await click('save');
    await page.waitForSelector('[data-fallback-feedback="error"][data-fallback-error-code="fallback_validation_unavailable"]'); err = await text('[data-fallback-feedback]');
    check('validation unavailable: localized non-final guidance retains draft and does not claim success', err.includes(D['fallback.error.unavailable']) && (await rowsNow())[0].model === 'claude-opus-4' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && (await mockState()).members[0].fallbackChain[0].model === 'claude-sonnet-4', err);
    await configure({ postDelayMs: 120 }); await click('save'); await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false'); await configure({ postDelayMs: 0 });
    const state = await mockState(); const stats = await mockStats(); const reqs = stats.posts.slice(-3); await observe('after-retry-success');
    check('revision retry: all three attempts kept the same fetched base revision and ordered draft', reqs.length === 3 && reqs.every(p => p.body.revision === externalRev && p.body.fallbackChain[0].model === 'claude-opus-4') && reqs[2].body.fallbackChain.length === 3);
    check('revision retry: accepted response and fresh GET drive the final UI and notice', state.members[0].fallbackChain[0].model === 'claude-opus-4' && state.members[0].revision !== externalRev && await text('[data-fallback-revision]') === state.members[0].revision && (await text('[data-fallback-feedback]')).includes(fmt(D, 'fallback.save.saved', { revision: state.members[0].revision })) && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false');
  });
  await phase('explicit empty chain clears with []', async () => {
    const before = await mockStats(); const primaryBefore = await text('[data-fallback-primary]'); const effectiveBefore = await text('[data-fallback-effective]');
    for (let i = 0; i < 3; i += 1) { await clickRow('remove-row', 0); await settle(60); }
    await page.waitForSelector('[data-fallback-empty]'); const emptyText = await text('[data-fallback-empty]');
    check('clearing: empty draft explains clearing semantics and is still dirty and valid', emptyText === D['fallback.editor.clearing'] && await attr('[data-fallback-count]', 'data-fallback-count') === '0' && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && !(await isDisabled('[data-fallback-action="save"]')));
    check('clearing: removing rows does not mutate server state before save', (await mockState()).members[0].fallbackChain.length === 3);
    await shot('desktop-en-clearing-draft.png'); await click('save'); await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false');
    const state = await mockState(); const stats = await mockStats(); const post = stats.posts[stats.posts.length - 1]; const notice = await text('[data-fallback-feedback]'); await observe('after-clear');
    check('cleared: wire body contains explicit empty fallbackChain with the fetched revision', JSON.stringify(post.body.fallbackChain) === '[]' && post.body.revision !== '' && post.body.memberId === 'backend-dev' && post.rawBody.includes('"fallbackChain":[]'), post.rawBody);
    check('cleared: server chain is empty, fresh GET followed the POST, and notice is clearing-specific', state.members[0].fallbackChain.length === 0 && stats.gets === before.gets + 1 && notice.includes(fmt(D, 'fallback.save.cleared', { revision: state.members[0].revision })) && notice.includes(D['fallback.save.read_fresh']), JSON.stringify({ notice, getsBefore: before.gets, getsNow: stats.gets, chain: state.members[0].fallbackChain, revision: state.members[0].revision }));
    check('cleared: UI shows None configured, no rows, in sync; primary/effective unchanged', await count('[data-fallback-saved-none]') === 1 && await count('[data-fallback-saved-chain]') === 0 && await count('[data-fallback-input]') === 0 && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false' && await text('[data-fallback-primary]') === primaryBefore && await text('[data-fallback-effective]') === effectiveBefore);
    await shot('desktop-en-cleared.png');
  });
  await phase('server marks member not editable and archived view stays read-only', async () => {
    await reset({ lang: 'en', memberId: 'docs-writer', pollMs: 60000 }); await waitIdle('ready');
    const locked = await text('[data-fallback-locked]');
    check('locked: server editable=false and canonical reason produce localized lock explanation', await attr('[data-fallback-policy]', 'data-fallback-editable') === 'false' && await attr('[data-fallback-locked]', 'data-fallback-lock-reason') === 'fallback.lock.unmanaged' && locked.includes(D['fallback.lock.title']) && locked.includes(D['fallback.lock.unmanaged']), locked);
    check('locked: saved chain and effective facts remain visible but no editor inputs or save exist', JSON.stringify(await savedNow()) === JSON.stringify(['openai / gpt-5.2']) && await attr('[data-fallback-effective]', 'data-fallback-effective') !== '' && await count('[data-fallback-editor]') === 0 && await count('[data-fallback-input]') === 0 && await count('[data-fallback-action="save"]') === 0);
    await shot('desktop-en-locked.png');
    await unmount(); await page.evaluate(() => window.__fbMock.reset()); await page.evaluate(() => window.__FbEvidence.mount(document.getElementById('stage'), { lang: 'en', active: false })); await waitStatus('readonly'); await settle(180);
    const stats = await mockStats(); const body = await text('[data-fallback-policy]');
    check('read-only/historic: inactive editor renders recorded route only, no controls and zero API calls', await attr('[data-fallback-policy]', 'data-fallback-poll') === 'off' && await attr('[data-fallback-policy]', 'data-fallback-editable') === 'false' && await count('[data-fallback-action]') === 0 && await count('[data-fallback-input]') === 0 && stats.gets === 0 && stats.posts.length === 0);
    check('read-only/historic: localized notice and recorded effective route are shown without inventing a saved chain', body.includes(D['fallback.readonly.body']) && body.includes(D['fallback.readonly.badge']) && (await text('[data-fallback-recorded-route]')) === 'anthropic / claude-sonnet-4' && body.includes(D['fallback.summary.fallback_active']) && await count('[data-fallback-saved-chain]') === 0 && await count('[data-fallback-revision]') === 0);
    await shot('desktop-en-readonly.png');
  });
  await phase('eight-route maximum and removal', async () => {
    await reset({ lang: 'en', pollMs: 60000 }); await waitIdle('ready');
    const extra = [route('google', 'gemini-2.5-pro'), route('meta', 'llama-4'), route('mistral', 'mistral-large'), route('microsoft', 'phi-4'), route('xai', 'grok-4'), route('cohere', 'command-a')];
    const expected = [...originalChain, ...extra];
    for (let i = 0; i < extra.length; i += 1) { await click('add-route'); await settle(40); await fill('provider', 2 + i, extra[i].provider); await fill('model', 2 + i, extra[i].model); }
    await settle(); let rows = await rowsNow();
    check('max: six adds reach eight editable rows in priority order', rows.length === 8 && rows.every((r, i) => r.provider === expected[i].provider && r.model === expected[i].model) && await attr('[data-fallback-count]', 'data-fallback-count') === '8' && await attr('[data-fallback-count]', 'data-fallback-max') === '8');
    check('max: add route is disabled at eight and save remains enabled', await isDisabled('[data-fallback-action="add-route"]') && !(await isDisabled('[data-fallback-action="save"]')));
    await shot('desktop-en-max-eight.png', { fullPage: true });
    await click('save'); await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false');
    let state = await mockState(); let stats = await mockStats(); let post = stats.posts[stats.posts.length - 1]; await observe('after-eight-save');
    check('max: wire POST carries all eight routes in order and server accepts them', JSON.stringify(post.body.fallbackChain) === JSON.stringify(expected) && state.members[0].fallbackChain.length === 8 && await count('[data-fallback-feedback="success"]') === 1);
    await clickRow('remove-row', 3); await settle(); rows = await rowsNow();
    check('max: removing row four reduces to seven, restores add and marks draft dirty without changing server', rows.length === 7 && rows[3].provider === 'mistral' && !(await isDisabled('[data-fallback-action="add-route"]')) && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'true' && (await mockState()).members[0].fallbackChain.length === 8, JSON.stringify({ rows, dirty: await attr('[data-fallback-dirty]', 'data-fallback-dirty'), addDisabled: await isDisabled('[data-fallback-action="add-route"]'), serverLength: (await mockState()).members[0].fallbackChain.length }));
    await shot('desktop-en-below-max-draft.png', { fullPage: true });
  });
  await phase('polling lifecycle and unmount cleanup', async () => {
    await reset({ lang: 'en', pollMs: 500 }); await waitIdle('ready'); const g0 = (await mockStats()).gets; await settle(1300); const g1 = (await mockStats()).gets;
    check('polling: periodic GETs advance while mounted and visible', g1 > g0 + 0, 'gets ' + g0 + ' -> ' + g1);
    await unmount(); const g2 = (await mockStats()).gets; await settle(1250); const g3 = (await mockStats()).gets;
    check('cleanup: unmount stops periodic GETs', g3 === g2, 'after unmount ' + g2 + ' -> ' + g3);
  });
  await phase('dark theme', async () => {
    await page.evaluate(() => document.body.setAttribute('data-ds-dark-theme', '')); await reset({ lang: 'en', pollMs: 60000 }); await waitIdle('ready');
    check('dark: dark theme is active and editor renders normally', await page.evaluate(() => document.body.hasAttribute('data-ds-dark-theme')) && await count('[data-fallback-editor]') === 1 && await text('[data-fallback-effective]') === 'anthropic / claude-sonnet-4');
    await shot('desktop-en-dark-ready.png');
    await fill('provider', 0, ''); await page.waitForSelector('[data-fallback-validation="incomplete"]'); await shot('desktop-en-dark-validation.png');
    await page.evaluate(() => document.body.removeAttribute('data-ds-dark-theme')); await unmount();
  });
  await page.close(); page = null; await context.close(); context = null;
  // Simplified Chinese locale context (the synthetic server prose is absent here; all visible copy is client-owned).
  context = await browser.newContext({ viewport: { width: 1360, height: 960 }, locale: 'zh-CN', colorScheme: 'light', reducedMotion: 'reduce' });
  page = await newPage(context, 'zh');
  const Z = dicts.zh;
  await phase('ZH localized flow', async () => {
    await reset({ lang: 'zh', pollMs: 60000 }); await waitIdle('ready');
    let panel = await text('[data-fallback-policy]');
    check('zh: title, subtitle, refresh and summary are localized', panel.includes(Z['fallback.title']) && panel.includes(Z['fallback.subtitle']) && panel.includes(Z['fallback.refresh']) && panel.includes(Z['fallback.summary.primary']) && panel.includes(Z['fallback.summary.effective']) && !panel.includes('Fallback policy') && !panel.includes(D['fallback.title']), panel.slice(0, 250));
    check('zh: localized route source, active flag and saved chain heading', (await text('[data-fallback-source]')) === Z['fallback.routes.source.fallback'] && (await text('[data-fallback-active]')) === Z['fallback.summary.fallback_active'] && panel.includes(Z['fallback.summary.saved_chain']) && panel.includes(Z['fallback.editor.title']));
    await shot('desktop-zh-ready.png');
    await fill('model', 0, ''); await waitStatus('ready', '[data-fallback-validation="incomplete"]');
    check('zh: inline validation is localized with the correct row number', (await text('[data-fallback-validation]')) === fmt(Z, 'fallback.validation.incomplete', { row: 1 }), await text('[data-fallback-validation]'));
    await fill('model', 0, 'claude-sonnet-4-5'); await settle(); await clickRow('move-down', 0); await settle(); await click('save'); await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false');
    const state = await mockState(); const notice = await text('[data-fallback-feedback]'); await observe('zh-after-save');
    check('zh: saved notice uses localized accepted + fresh GET copy and changed revision', notice.includes(fmt(Z, 'fallback.save.saved', { revision: state.members[0].revision })) && notice.includes(Z['fallback.save.read_fresh']) && await text('[data-fallback-revision]') === state.members[0].revision && !notice.includes(D['fallback.save.read_fresh']), notice);
    check('zh: reordered, edited chain persists from response', JSON.stringify(await savedNow()) === JSON.stringify(['openai / gpt-5.2', 'anthropic / claude-sonnet-4-5']) && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false', JSON.stringify({ saved: await savedNow(), dirty: await attr('[data-fallback-dirty]', 'data-fallback-dirty') }));
    await shot('desktop-zh-saved.png');
    const rev = state.members[0].revision; await fill('model', 0, 'claude-opus-4'); await settle(); const external = await page.evaluate(() => window.__fbMock.setSaved('backend-dev', [{ provider: 'anthropic', model: 'claude-sonnet-4-5' }, { provider: 'openai', model: 'gpt-5.2' }, { provider: 'meta', model: 'llama-4' }])); await click('refresh'); await waitIdle('ready');
    check('zh: external-change notice is localized and keeps draft', (await text('[data-fallback-external-change]')).includes(Z['fallback.editor.server_moved'].split('{base}')[0]) && await attr('[data-fallback-external-change]', 'data-fallback-current-revision') === external.revision && (await rowsNow())[0].model === 'claude-opus-4');
    await queueFailure({ status: 409, code: 'revision_conflict', details: { currentRevision: external.revision } }); await click('save'); await page.waitForSelector('[data-fallback-feedback="error"][data-fallback-error-code="revision_conflict"]');
    const err = await text('[data-fallback-feedback]');
    check('zh: conflict guidance and reported current revision are localized', err.includes(Z['fallback.error.conflict']) && err.includes(fmt(Z, 'fallback.error.current_revision', { revision: external.revision })) && !err.includes(D['fallback.error.conflict']), err);
    await shot('desktop-zh-conflict.png');
    await click('reload-latest'); await page.waitForFunction(() => document.querySelectorAll('[data-fallback-input="provider"]').length === 3 && document.querySelector('[data-fallback-dirty]')?.getAttribute('data-fallback-dirty') === 'false'); await waitIdle('ready');
    await reset({ lang: 'zh', memberId: 'docs-writer', pollMs: 60000 }); await waitIdle('ready'); const locked = await text('[data-fallback-locked]');
    check('zh: server lock reason is localized and read-only without editor', locked.includes(Z['fallback.lock.title']) && locked.includes(Z['fallback.lock.unmanaged']) && !locked.includes(D['fallback.lock.unmanaged']) && await count('[data-fallback-editor]') === 0 && await attr('[data-fallback-locked]', 'data-fallback-lock-reason') === 'fallback.lock.unmanaged', locked);
    await shot('desktop-zh-locked.png');
    await reset({ lang: 'zh', active: false }); await waitStatus('readonly'); await settle(120); const ro = await text('[data-fallback-policy]');
    check('zh: read-only recorded route and notice are localized with no controls', ro.includes(Z['fallback.readonly.body']) && ro.includes(Z['fallback.readonly.badge']) && ro.includes(Z['fallback.summary.fallback_state']) && await count('[data-fallback-action]') === 0 && await count('[data-fallback-input]') === 0);
  });
  await page.close(); page = null; await context.close(); context = null;
  // 390px narrow viewport.
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US', colorScheme: 'light', reducedMotion: 'reduce' });
  page = await newPage(context, 'en');
  async function bounds(selector) { return page.locator(selector).evaluateAll((nodes) => nodes.filter((node) => { const r = node.getBoundingClientRect(); const s = getComputedStyle(node); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0; }).map((node) => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; })); }
  async function noOverflow(label) { const metrics = await page.evaluate(() => ({ width: window.innerWidth, scroll: document.documentElement.scrollWidth })); const cards = await bounds('[data-fallback-policy], [data-fallback-action], [data-fallback-input], [data-feedback]'); const bad = cards.filter(r => r.left < -0.5 || r.right > 390.5 || r.width === 0); check(label + ': 390px viewport has no horizontal document overflow or out-of-viewport editor controls', metrics.width === 390 && metrics.scroll <= 390 && bad.length === 0, JSON.stringify({ metrics, bad: bad.slice(0, 3), measured: cards.length })); }
  await phase('mobile EN 390px', async () => {
    await reset({ lang: 'en', pollMs: 60000 }); await waitIdle('ready'); await noOverflow('mobile EN ready'); await shot('mobile-en-ready.png', { fullPage: true });
    await click('add-route'); await settle(); await fill('provider', 2, 'google'); await fill('model', 2, 'gemini-2.5-pro'); await fill('provider', 1, ''); await page.waitForSelector('[data-fallback-validation="incomplete"]'); await noOverflow('mobile EN validation'); await shot('mobile-en-validation.png', { fullPage: true });
    await fill('provider', 1, 'openai'); await fill('model', 1, 'gpt-5.2'); await configure({ postDelayMs: 160 }); await click('save'); await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false'); await configure({ postDelayMs: 0 }); await noOverflow('mobile EN saved');
    check('mobile EN: edited three-route chain was saved and rendered', JSON.stringify(await savedNow()) === JSON.stringify(['anthropic / claude-sonnet-4', 'openai / gpt-5.2', 'google / gemini-2.5-pro']) && await attr('[data-fallback-dirty]', 'data-fallback-dirty') === 'false');
    await shot('mobile-en-saved.png', { fullPage: true });
    await reset({ lang: 'en', memberId: 'docs-writer', pollMs: 60000 }); await waitIdle('ready'); await noOverflow('mobile EN locked'); await shot('mobile-en-locked.png', { fullPage: true });
    await reset({ lang: 'en', active: false }); await waitStatus('readonly'); await settle(100); await noOverflow('mobile EN readonly'); await shot('mobile-en-readonly.png', { fullPage: true });
  });
  await page.close(); page = null; await context.close(); context = null;
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', colorScheme: 'light', reducedMotion: 'reduce' });
  page = await newPage(context, 'zh');
  await phase('mobile ZH 390px', async () => {
    await reset({ lang: 'zh', pollMs: 60000 }); await waitIdle('ready'); await noOverflow('mobile ZH ready'); await shot('mobile-zh-ready.png', { fullPage: true });
    await fill('model', 0, ''); await page.waitForSelector('[data-fallback-validation="incomplete"]'); check('mobile ZH: validation copy is translated and row-specific', (await text('[data-fallback-validation]')) === fmt(Z, 'fallback.validation.incomplete', { row: 1 })); await noOverflow('mobile ZH validation'); await shot('mobile-zh-validation.png', { fullPage: true });
    await fill('model', 0, 'claude-sonnet-4'); await settle(); await click('add-route'); await settle(); await fill('provider', 2, 'google'); await fill('model', 2, 'gemini-2.5-pro'); await click('save'); await page.waitForSelector('[data-fallback-feedback="success"]'); await page.waitForFunction(() => document.querySelector('[data-fallback-policy]')?.getAttribute('aria-busy') === 'false'); await noOverflow('mobile ZH saved');
    check('mobile ZH: accepted notice is localized and third route present', JSON.stringify(await savedNow()) === JSON.stringify(['anthropic / claude-sonnet-4', 'openai / gpt-5.2', 'google / gemini-2.5-pro']) && (await text('[data-fallback-feedback]')).includes(Z['fallback.save.read_fresh'])); await shot('mobile-zh-saved.png', { fullPage: true });
    await reset({ lang: 'zh', memberId: 'docs-writer', pollMs: 60000 }); await waitIdle('ready'); await noOverflow('mobile ZH locked'); await shot('mobile-zh-locked.png', { fullPage: true });
    check('mobile ZH: locked explanation is localized', (await text('[data-fallback-locked]')).includes(Z['fallback.lock.unmanaged']));
  });
} catch (error) { checks.push({ name: 'harness fatal', status: 'failed', detail: String(error && error.stack ? error.stack : error) }); process.stderr.write('FATAL ' + String(error && error.stack ? error.stack : error) + '\n'); }
finally {
  try { if (page) await page.close(); } catch (_) {}
  try { if (context) await context.close(); } catch (_) {}
  await browser.close();
  const failed = checks.filter(c => c.status !== 'passed').length; const passed = checks.length - failed;
  const report = { status: failed === 0 && checks.length > 0 && pageErrors.length === 0 ? 'passed' : 'failed', assertions: checks.length, passed, failed, screenshots: screenshots.length, screenshotFiles: screenshots, pageErrors, generatedAt: new Date().toISOString(), bundleBytes: bundleCode.length, boundary: { component: 'REAL compiled lib/client/FallbackPolicyEditor.js (+ fallback-policy-view.js, control-center-view.js, locales.js, MemberInspector integration verified in unit SSR)', api: 'MOCK synthetic stateful in-memory fixture scripts/fixtures/fallback-policy-browser-mock.js; exact GET/POST shape hand-written from t21 handoff; NOT the backend, NO real provider/host validation', host: 'No installed host/Desktop shell. Local token shim + project ThemeTokens/FallbackPolicy CSS inlined; CSS modules replaced by identity proxies for bundling. Not real Modal or host runtime.', browser: 'Headless cached Playwright Chromium, not Electron Desktop' }, limits: ['All routes, member names, revision tokens and failures are synthetic.', 'No real provider credentials or routes are validated; fallback application to live turns is backend-tested, not observable here.', 'ZH localization covers client-owned copy; no server-authored notification prose appears in this editor evidence.', 'Read-only/historic embedding is verified by unit SSR with the real MemberInspector; this browser harness drives the active component directly and an inactive mount with a counting fixture.'], checks };
  writeFileSync(join(outDir, 'browser-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  writeFileSync(join(outDir, 'http-observed.json'), JSON.stringify({ boundary: 'Synthetic fixture requests only; not real backend traffic.', generatedAt: report.generatedAt, observations }, null, 2) + '\n', 'utf8');
  process.stdout.write(JSON.stringify({ status: report.status, assertions: report.assertions, passed, failed, screenshots: report.screenshots, pageErrors: report.pageErrors, bundleBytes: report.bundleBytes }) + '\n');
  process.exitCode = report.status === 'passed' ? 0 : 1;
}
