#!/usr/bin/env node
/**
 * Durable real packaged Desktop regression for AgentTeams "Use draft".
 *
 * A fresh disposable DSH_HOME/profile receives the locally compiled repo package
 * through offline pnpm injection. No normal user profile or provider is used.
 * The only model endpoint is a loopback request-recording stub; it must receive
 * zero requests because inserting an editable draft is not sending a message.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '..');
export const EXPECTED_DESKTOP_VERSION = '0.4.1-alpha.1';
export const EXPECTED_PLUGIN_VERSION = '0.4.0';
export const OLD_DRAFT = 'Old draft from the user that must be replaced when choosing a template. Do not send this; keep approval manual and review the new draft first.';
export const SUCCESS_NOTICE = 'Template draft inserted into the composer. Review it, then send it when ready.';
export const FAILURE_NOTICE = 'The draft could not be confirmed in this conversation\u2019s composer. Check the composer text and try again.';
export const GOLDEN_DRAFT_SHA256 = 'd5fdd6ad94c24c2e4dc2ea02e32a40b4ce495973ebaa44fcf06e8168122ab61b';

/**
 * A saved-snapshot template persisted by the real t17 flow. The regression
 * seeds this v1 store into its own disposable DSH_HOME before launching the app.
 */
export const FIXTURE_TEMPLATE = {
  schemaVersion: 1,
  id: 'desktop-e2e-verified-template',
  name: 'Desktop E2E Verified Template',
  version: 1,
  createdAt: '2026-12-31T19:49:26.267Z',
  updatedAt: '2026-12-31T19:49:26.267Z',
  source: 'snapshot',
  definition: {
    goal: 'Disposable real Desktop E2E team',
    taskPlanning: 'seed',
    members: [{
      name: 'coder',
      role: 'coder',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoning_effort: 'high',
      executionPrompt: 'You are the disposable E2E coder. Only touch files inside this disposable workspace.',
      tool_policy: 'coder',
    }],
    tasks: [{
      id: 't1',
      subject: 'Author the fixture file',
      description: 'Use tools.write to create desktop-e2e-output.txt with the exact text desktop-e2e-created-by-worker, then use tools.edit to replace worker with verified. Read the file back with tools.read and report its contents.',
      assignee: 'coder',
      dependencies: [],
    }],
  },
};

/** English source copy pinned to src/client/locales.ts; kept here independently of the code under test. */
export const EN_TEMPLATE_COPY = {
  intro: 'Plan an AgentTeams crew from the suggestions below. Check the current team state first: if a team already exists, continue it without recreating members; otherwise prepare only the approval-required staged plan and stop for my review. Do not approve, spawn, or start anything before I confirm.',
  rosterOne: 'Suggested roster (1 agent):',
  rosterMany: 'Suggested roster ({count} agents):',
  guardrail: 'You may refine roles and task dependencies while planning. Keep the plan minimal and wait for my explicit approval.',
  tasks: 'Seeded tasks (coordinate in dependency order):',
};

/**
 * Independent expected-text oracle. The golden digest was observed in t29 for
 * this exact saved snapshot. Any mismatch is a test failure, never regenerated.
 */
export function buildExpectedDraft(view) {
  const def = view.definition;
  const lines = [
    '/agent-teams ' + def.goal.trim(),
    '',
    EN_TEMPLATE_COPY.intro,
    '',
    'Use team template \u201c' + view.name + '\u201d (' + view.id + ' \u00b7 v' + view.version + ') to organize this work.',
    '',
    def.members.length === 1 ? EN_TEMPLATE_COPY.rosterOne : EN_TEMPLATE_COPY.rosterMany.replace('{count}', String(def.members.length)),
  ];
  def.members.forEach((member, index) => {
    let line = (index + 1) + '. ' + member.name;
    const role = (member.role || '').trim();
    if (role !== '' && role !== member.name) line += ' \u2014 ' + role;
    const prompt = (member.executionPrompt || '').trim();
    if (prompt !== '') line += ': ' + prompt;
    lines.push(line);
  });
  const protocol = (def.protocol || '').trim();
  if (protocol !== '') lines.push('', 'Collaboration protocol:', protocol);
  const execution = (def.executionPrompt || '').trim();
  if (execution !== '') lines.push('', 'Execution instructions:', execution);
  if (def.taskPlanning === 'seed' && def.tasks.length > 0) {
    lines.push('', EN_TEMPLATE_COPY.tasks);
    for (const task of def.tasks) {
      let line = '- [' + task.id + '] ' + task.subject + ' \u2192 ' + task.assignee;
      const deps = task.dependencies || [];
      if (deps.length > 0) line += ' (depends on: ' + deps.join(', ') + ')';
      lines.push(line);
    }
  }
  lines.push('', EN_TEMPLATE_COPY.guardrail);
  return lines.join('\n');
}

export const EXPECTED_DRAFT = buildExpectedDraft(FIXTURE_TEMPLATE);

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}
export function sha256File(file) {
  return existsSync(file) ? sha256(readFileSync(file)) : null;
}
export function defaultAppExecutable() {
  return join(homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
}

/** Read the version actually embedded beside the installed executable. */
export function readPackagedHostMetadata(appExe) {
  const asarPath = join(dirname(appExe), 'resources', 'app.asar');
  if (!existsSync(asarPath)) throw new Error('Packaged app.asar not found beside Desktop executable');
  const fd = openSync(asarPath, 'r');
  try {
    const prefix = Buffer.alloc(16);
    if (readSync(fd, prefix, 0, 16, 0) !== 16) throw new Error('Could not read installed app.asar prefix');
    const headerLength = prefix.readUInt32LE(4);
    if (headerLength < 16 || headerLength > 64 * 1024 * 1024) throw new Error('Unexpected installed app.asar header size');
    const chunk = Buffer.alloc(headerLength);
    if (readSync(fd, chunk, 0, headerLength, 8) !== headerLength) throw new Error('Could not read installed app.asar header');
    const jsonLength = chunk.readUInt32LE(4);
    if (jsonLength <= 0 || jsonLength + 8 > headerLength) throw new Error('Unexpected installed app.asar JSON header size');
    const header = JSON.parse(chunk.toString('utf8', 8, 8 + jsonLength));
    const readEntry = (relative) => {
      let node = header;
      for (const part of relative.split('/')) node = node && node.files ? node.files[part] : undefined;
      if (!node || typeof node.size !== 'number' || typeof node.offset !== 'string') throw new Error('Installed app.asar entry missing: ' + relative);
      const data = Buffer.alloc(node.size);
      const position = 8 + headerLength + Number(node.offset);
      if (readSync(fd, data, 0, data.length, position) !== data.length) throw new Error('Installed app.asar entry was truncated: ' + relative);
      return data;
    };
    const desktop = JSON.parse(readEntry('package.json').toString('utf8'));
    const runtime = JSON.parse(readEntry('dsh/package.json').toString('utf8'));
    return {
      desktopPackageName: desktop.name,
      desktopVersion: desktop.version,
      dshRuntimePackageName: runtime.name,
      dshRuntimeVersion: runtime.version,
    };
  } finally {
    closeSync(fd);
  }
}

function run(file, argv, options = {}) {
  const result = spawnSync(file, argv, { encoding: 'utf8', timeout: 120000, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(file + ' exited ' + result.status + ': ' + (result.stderr || result.stdout || '').slice(-2500));
  return result;
}

export function scrubbedEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DSH_') || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS' || /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) delete env[key];
  }
  return env;
}

/** Local-only deterministic stub. It records even unexpected attempts, and never contacts a provider. */
export async function startLoopbackProviderStub() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on('data', (chunk) => { bytes += chunk.length; });
    req.on('end', () => {
      requests.push({ method: req.method, urlPath: req.url, bodyBytes: bytes, at: new Date().toISOString() });
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end(JSON.stringify({ error: { type: 'stub_unexpected_request', message: 'Template draft insertion must not submit a provider request.' } }));
    });
  });
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen); });
  return {
    port: server.address().port,
    snapshot: () => ({ total: requests.length, requests: requests.map((r) => ({ ...r })) }),
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
async function waitFor(description, fn, timeoutMs = 30000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error('Timed out waiting for ' + description + (lastError ? ': ' + lastError.message : ''));
}
async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolvePort(port)); });
  });
}

async function provision(root, appExe, pnpm) {
  const home = join(root, 'home');
  const profile = join(home, 'profiles', 'desktop');
  const workspace = join(root, 'workspace');
  const logs = join(root, 'run-logs');
  for (const dir of [profile, workspace, logs, join(home, 'storages'), join(home, 'agent-teams')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# Disposable AgentTeams template draft regression workspace\n');
  writeFileSync(join(workspace, '.gitignore'), '.agent-teams/\n*.tmp\n');
  run('git', ['init', '-b', 'main'], { cwd: workspace });
  run('git', ['config', 'user.name', 'AgentTeams Fixture'], { cwd: workspace });
  run('git', ['config', 'user.email', 'fixture@localhost.invalid'], { cwd: workspace });
  run('git', ['config', 'core.autocrlf', 'false'], { cwd: workspace });
  run('git', ['add', 'README.md', '.gitignore'], { cwd: workspace });
  run('git', ['commit', '-m', 'fixture baseline'], { cwd: workspace });
  const now = new Date().toISOString();
  const wsId = '11111111-2222-4333-8444-555555555555';
  const envId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: [wsId], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: wsId },
    tables: {
      workspaces: { [wsId]: { title: 'template-draft-fixture-workspace', defaultEnvironmentId: envId, sessionIds: [], createdAt: now, updatedAt: now } },
      environments: { [envId]: { resources: [{ kind: 'dir', path: workspace }], createdAt: now, updatedAt: now } },
    },
  }, null, 2));
  const profilePkg = {
    name: 'dsh-profile-desktop', private: true, dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host', '@nanmicoder/dsh-agent-teams'] } },
  };
  writeFileSync(join(profile, 'package.json'), JSON.stringify(profilePkg, null, 2));
  writeFileSync(join(profile, 'cordis.yml'), '# Disposable profile for AgentTeams template draft regression\n[]\n');
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  if (!existsSync(pnpm)) throw new Error('Bundled pnpm not found at ' + pnpm);
  const spec = 'file:' + REPO.replace(/\\/g, '/');
  run(process.execPath, [pnpm, 'add', '--ignore-scripts', '--offline', spec], { cwd: profile, env: { ...scrubbedEnv(), npm_config_update_notifier: 'false' } });
  const installed = join(profile, 'node_modules', '@nanmicoder', 'dsh-agent-teams');
  const storePath = join(home, 'agent-teams', 'templates.json');
  const seeded = JSON.stringify({ schemaVersion: 1, templates: [FIXTURE_TEMPLATE] }, null, 2) + '\n';
  writeFileSync(storePath, seeded, 'utf8');
  return {
    root, home, profile, workspace, logs, installed, storePath, seededStoreText: seeded,
    baselineCommit: run('git', ['rev-parse', 'HEAD'], { cwd: workspace }).stdout.trim(),
  };
}

function launchDesktop(ctx, appExe, modelPort, debugPort) {
  const env = scrubbedEnv();
  env.DSH_HOME = ctx.home;
  env.DSH_DESKTOP_OPEN_DEVTOOLS = '0';
  env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:' + modelPort + '/anthropic';
  env.DEEPSEEK_API_KEY = 'sk-local-fixture-not-a-secret';
  const log = join(ctx.root, 'desktop-' + Date.now() + '.log');
  const fd = openSync(log, 'w');
  let child;
  try {
    child = spawn(appExe, ['--remote-debugging-port=' + debugPort, '--remote-allow-origins=*', '--user-data-dir=' + join(ctx.root, 'userdata')], { env, detached: true, stdio: ['ignore', fd, fd], windowsHide: false });
  } finally {
    closeSync(fd);
  }
  child.unref();
  if (!child.pid) throw new Error('Packaged Desktop process did not start');
  writeFileSync(join(ctx.root, 'pid.txt'), String(child.pid));
  return { pid: child.pid, log };
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [];
  if (process.env.PLAYWRIGHT_CORE_PATH) candidates.push(resolve(process.env.PLAYWRIGHT_CORE_PATH));
  const cache = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'npm-cache', '_npx');
  if (existsSync(cache)) for (const entry of readdirSync(cache)) candidates.push(join(cache, entry, 'node_modules', 'playwright-core'));
  for (const dir of candidates) if (existsSync(join(dir, 'package.json'))) return require(dir);
  throw new Error('playwright-core is required for CDP attach. Set PLAYWRIGHT_CORE_PATH or make npx-cached playwright-core available.');
}

async function connectApp(debugPort) {
  await waitFor('packaged Desktop CDP endpoint', async () => { const response = await fetch('http://127.0.0.1:' + debugPort + '/json/version'); return response.ok; }, 45000, 500);
  const { chromium } = loadPlaywright();
  let browser;
  let page;
  await waitFor('packaged Desktop dsh-app renderer', async () => {
    if (!browser) browser = await chromium.connectOverCDP('http://127.0.0.1:' + debugPort);
    for (const context of browser.contexts()) for (const candidate of context.pages()) if (candidate.url().startsWith('dsh-app://')) { page = candidate; return true; }
    return false;
  }, 30000, 500);
  return { browser, page };
}

async function screenshot(page, outDir, filename, evidence) {
  if (!outDir) return;
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    mkdirSync(outDir, { recursive: true });
    const bytes = Buffer.from(shot.data, 'base64');
    writeFileSync(join(outDir, filename), bytes);
    evidence.artifacts.push({ file: filename, bytes: bytes.length, sha256: sha256(bytes) });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** Serialized into the real renderer: inspect only visible DOM state, not application internals. */
function readDraftSnapshot(args) {
  const { oldDraft, intendedDraft, successNotice, failureNotice, rowId } = args;
  const editors = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"]'));
  const editor = editors.length > 0 ? editors[0] : null;
  const children = editor ? Array.from(editor.children) : [];
  const isManaged = (child) => child.tagName === 'P' && child.querySelector('[data-lexical-text],br[data-lexical-managed-linebreak]') !== null;
  const managedParagraphs = children.length > 0 && children.every(isManaged);
  const managedText = managedParagraphs ? children.map((child) => child.textContent || '').join('\n') : null;
  const innerText = editor ? (editor.innerText || '') : '';
  const draft = managedText !== null ? managedText : (innerText || (editor ? (editor.textContent || '') : ''));
  const rect = editor ? editor.getBoundingClientRect() : null;
  const style = editor ? getComputedStyle(editor) : null;
  const visible = editor !== null && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
  const statuses = Array.from(document.querySelectorAll('[role="status"],[role="alert"]')).map((node) => ({
    role: node.getAttribute('role'), text: (node.textContent || '').trim(),
  })).filter((item) => item.text !== '');
  const row = document.querySelector('[data-template-row="' + rowId + '"]');
  const use = row ? row.querySelector('[data-template-use]') : null;
  return {
    at: Date.now(),
    editorCount: editors.length,
    tag: editor ? editor.tagName : null,
    role: editor ? editor.getAttribute('role') : null,
    contentEditable: editor ? editor.getAttribute('contenteditable') : null,
    ariaLabel: editor ? editor.getAttribute('aria-label') : null,
    draft,
    managed: managedParagraphs,
    paragraphCount: children.length,
    paragraphs: children.map((child) => ({ tag: child.tagName, text: child.textContent || '', managed: isManaged(child) })),
    visualInnerTextLength: innerText.length,
    visible,
    active: editor !== null && document.activeElement === editor,
    dialog: document.querySelector('[data-template-tabs]') !== null,
    library: document.querySelector('[data-template-library]') !== null,
    statuses,
    success: statuses.some((item) => item.text === successNotice),
    failure: statuses.some((item) => item.text === failureNotice),
    oldPresent: draft.includes(oldDraft),
    intended: managedParagraphs && draft === intendedDraft,
    oldExact: draft === oldDraft,
    useButton: use ? { disabled: Boolean(use.disabled), busy: use.getAttribute('aria-busy'), text: (use.innerText || '').trim(), ariaLabel: use.getAttribute('aria-label') } : null,
  };
}

/** Serialized into the renderer: read-only MutationObserver + animation-frame sampler armed before the click. */
function installDraftProbe(args) {
  const { oldDraft, intendedDraft, successNotice, failureNotice, rowId } = args;
  const read = () => {
    const editors = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"]'));
    const editor = editors.length > 0 ? editors[0] : null;
    const children = editor ? Array.from(editor.children) : [];
    const isManaged = (child) => child.tagName === 'P' && child.querySelector('[data-lexical-text],br[data-lexical-managed-linebreak]') !== null;
    const managedParagraphs = children.length > 0 && children.every(isManaged);
    const managedText = managedParagraphs ? children.map((child) => child.textContent || '').join('\n') : null;
    const innerText = editor ? (editor.innerText || '') : '';
    const draft = managedText !== null ? managedText : (innerText || (editor ? (editor.textContent || '') : ''));
    const rect = editor ? editor.getBoundingClientRect() : null;
    const style = editor ? getComputedStyle(editor) : null;
    const visible = editor !== null && rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0;
    const statuses = Array.from(document.querySelectorAll('[role="status"],[role="alert"]')).map((node) => ({
      role: node.getAttribute('role'), text: (node.textContent || '').trim(),
    })).filter((item) => item.text !== '');
    const row = document.querySelector('[data-template-row="' + rowId + '"]');
    const use = row ? row.querySelector('[data-template-use]') : null;
    return {
      at: Date.now(), editorCount: editors.length, tag: editor ? editor.tagName : null,
      role: editor ? editor.getAttribute('role') : null, contentEditable: editor ? editor.getAttribute('contenteditable') : null,
      ariaLabel: editor ? editor.getAttribute('aria-label') : null, draft, managed: managedParagraphs,
      paragraphCount: children.length,
      paragraphs: children.map((child) => ({ tag: child.tagName, text: child.textContent || '', managed: isManaged(child) })),
      visualInnerTextLength: innerText.length, visible, active: editor !== null && document.activeElement === editor,
      dialog: document.querySelector('[data-template-tabs]') !== null,
      library: document.querySelector('[data-template-library]') !== null,
      statuses, success: statuses.some((item) => item.text === successNotice),
      failure: statuses.some((item) => item.text === failureNotice), oldPresent: draft.includes(oldDraft),
      intended: managedParagraphs && draft === intendedDraft, oldExact: draft === oldDraft,
      useButton: use ? { disabled: Boolean(use.disabled), busy: use.getAttribute('aria-busy'), text: (use.innerText || '').trim(), ariaLabel: use.getAttribute('aria-label') } : null,
    };
  };
  const probe = {
    samples: [], active: true, frame: 0, observer: null, read,
    capture(kind) {
      const state = read();
      probe.samples.push({
        seq: probe.samples.length + 1, kind, at: state.at, draft: state.draft, managed: state.managed,
        paragraphCount: state.paragraphCount, visible: state.visible, active: state.active,
        dialog: state.dialog, library: state.library, success: state.success, failure: state.failure,
        oldPresent: state.oldPresent, oldExact: state.oldExact, intended: state.intended,
        statusTexts: state.statuses.map((item) => item.text), useButton: state.useButton,
      });
      return state;
    },
    stop() {
      if (!probe.active) return { samples: probe.samples };
      probe.active = false;
      if (probe.frame) cancelAnimationFrame(probe.frame);
      probe.observer.disconnect();
      return { samples: probe.samples };
    },
  };
  const tick = () => { if (!probe.active) return; probe.capture('frame'); probe.frame = requestAnimationFrame(tick); };
  probe.observer = new MutationObserver(() => { if (probe.active) probe.capture('mutation'); });
  probe.observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  window.__agentTeamsDraftProbe = probe;
  probe.frame = requestAnimationFrame(tick);
}

/**
 * Pure truthfulness check over the real renderer timeline. A success notice is
 * truthful only when that same observation shows visible managed-paragraph text
 * exactly equal to the intended draft, with the old text absent.
 */
export function summarizeDraftTimeline(samples, intendedDraft, oldDraft) {
  if (!Array.isArray(samples) || samples.length === 0) return { ok: false, reason: 'no-samples' };
  const expectedParagraphs = intendedDraft.split('\n').length;
  const classify = (sample) => {
    if (sample.intended === true && sample.managed === true && sample.draft === intendedDraft && sample.paragraphCount === expectedParagraphs && sample.oldPresent === false) return 'intended';
    if (sample.oldExact || sample.draft === oldDraft) return 'old';
    return 'other';
  };
  const normalized = samples.map((sample) => ({
    ...sample, draftClass: classify(sample),
    truthfulSuccess: sample.success === true && sample.failure === false && sample.intended === true && sample.managed === true && sample.visible === true && sample.draft === intendedDraft && sample.paragraphCount === expectedParagraphs && sample.oldPresent === false,
  }));
  const successes = normalized.filter((sample) => sample.success === true);
  const firstSuccess = successes.length > 0 ? successes[0] : null;
  const firstIntended = normalized.find((sample) => sample.draftClass === 'intended') || null;
  const successWithoutVisibleIntended = successes.filter((sample) => !sample.truthfulSuccess).map((sample) => ({ seq: sample.seq, draftClass: sample.draftClass, managed: sample.managed, visible: sample.visible }));
  const oldBeforeSuccess = firstSuccess ? normalized.some((sample) => sample.seq < firstSuccess.seq && sample.draftClass === 'old' && sample.success !== true) : false;
  const final = normalized[normalized.length - 1];
  const finalTruthful = final.success === true && final.truthfulSuccess === true && final.dialog === false;
  const ok = successes.length > 0 && successWithoutVisibleIntended.length === 0 && firstSuccess !== null && firstIntended !== null && firstIntended.seq <= firstSuccess.seq && oldBeforeSuccess && finalTruthful;
  const transitions = [];
  let previous = null;
  for (const sample of normalized) {
    const signature = JSON.stringify({ draftClass: sample.draftClass, managed: sample.managed, paragraphCount: sample.paragraphCount, visible: sample.visible, active: sample.active, dialog: sample.dialog, library: sample.library, success: sample.success, failure: sample.failure, statusTexts: sample.statusTexts, busy: sample.useButton ? sample.useButton.busy : null });
    if (signature !== previous) {
      transitions.push({ seq: sample.seq, kind: sample.kind, at: sample.at, offsetMs: firstSuccess ? sample.at - firstSuccess.at : null, draftClass: sample.draftClass, managed: sample.managed, paragraphCount: sample.paragraphCount, visible: sample.visible, active: sample.active, dialog: sample.dialog, library: sample.library, success: sample.success, failure: sample.failure, truthfulSuccess: sample.truthfulSuccess, statusTexts: sample.statusTexts, busy: sample.useButton ? sample.useButton.busy : null });
      previous = signature;
    }
  }
  const brief = (sample) => sample === null ? null : { seq: sample.seq, kind: sample.kind, at: sample.at, draftClass: sample.draftClass, managed: sample.managed, paragraphCount: sample.paragraphCount, visible: sample.visible, success: sample.success, truthfulSuccess: sample.truthfulSuccess, statusTexts: sample.statusTexts };
  return {
    ok,
    totalSamples: normalized.length,
    mutationSamples: normalized.filter((sample) => sample.kind === 'mutation').length,
    frameSamples: normalized.filter((sample) => sample.kind === 'frame').length,
    successSamples: successes.length,
    successWithoutVisibleIntended,
    oldObservedBeforeSuccess: oldBeforeSuccess,
    firstIntendedSample: brief(firstIntended),
    firstSuccessSample: brief(firstSuccess),
    finalSample: brief(final),
    finalTruthful,
    transitions,
  };
}

export function evaluateNoSideEffects(args) {
  const { before, after, clicks, teamStateFiles } = args;
  const forbiddenClicks = clicks.filter((click) => {
    const interactive = click.tag === 'BUTTON' || click.tag === 'A' || click.role === 'button';
    return interactive && click.dataTemplateUse !== true && /approve|send|submit|start|spawn|retry|run/i.test(click.text || '');
  });
  const useDraftClicks = clicks.filter((click) => click.dataTemplateUse === true);
  const reasons = [];
  if (before.total !== 0) reasons.push('requests-before-click');
  if (after.total !== before.total) reasons.push('request-count-changed');
  if (after.total !== 0) reasons.push('model-request-observed');
  if (forbiddenClicks.length !== 0) reasons.push('approval-or-submit-clicked');
  if (useDraftClicks.length !== 1) reasons.push('expected-one-real-use-draft-click');
  if (!Array.isArray(teamStateFiles) || teamStateFiles.length !== 0) reasons.push('team-state-created');
  return { ok: reasons.length === 0, reasons, beforeCount: before.total, afterCount: after.total, delta: after.total - before.total, forbiddenClicks, useDraftClicks: useDraftClicks.length, teamStateFiles: teamStateFiles || [] };
}

function listFilesRecursive(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(full));
    else files.push(full);
  }
  return files;
}

function writeEvidence(outDir, evidence) {
  if (!outDir) return;
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n', 'utf8');
}

function sanitizeEvidence(value, disposableRoot) {
  if (typeof value === 'string') {
    let text = value.replace(/sk-local-fixture-not-a-secret/g, '[fixture-placeholder-key]').replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-sk-token]').replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [redacted]').replace(/([?&](?:token|api_key|apikey|access_token|key)=)[^&\s]+/gi, '$1[redacted]');
    const replacements = [[disposableRoot, '<disposable-root>'], [REPO, '<repo>'], [homedir(), '<user-home>']].flatMap(([raw, placeholder]) => [[raw, placeholder], [raw.replace(/\\/g, '/'), placeholder], [raw.replace(/\\/g, '\\\\'), placeholder]]);
    for (const [from, to] of replacements) if (from) text = text.split(from).join(to);
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeEvidence(item, disposableRoot));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeEvidence(item, disposableRoot)]));
  return value;
}

function evidenceTail(text, max = 3500) {
  return String(text || '').slice(-max);
}

async function main() {
  const startedMs = Date.now();
  const argv = process.argv.slice(2);
  const option = (name, fallback) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback; };
  const hasFlag = (name) => argv.includes('--' + name);
  const appExe = resolve(option('app', defaultAppExecutable()));
  const pnpm = resolve(option('pnpm', join(dirname(appExe), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')));
  const outOption = option('out', '');
  const outDir = outOption ? resolve(process.cwd(), outOption) : '';
  const keep = hasFlag('keep');
  const timeoutMs = Number(option('timeout-ms', '10000'));
  const settleMs = Number(option('settle-ms', '1200'));
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) throw new Error('timeout-ms must be between 1000 and 120000');
  if (!Number.isFinite(settleMs) || settleMs < 300 || settleMs > 30000) throw new Error('settle-ms must be between 300 and 30000');
  const evidence = {
    schema: 'agent-teams-template-draft-desktop-regression', version: 1,
    startedAt: new Date(startedMs).toISOString(), finishedAt: null, durationMs: null,
    result: 'running', exitStatus: null, realProviderUsed: false,
    classification: 'real packaged Desktop renderer and real DSH host with offline-injected compiled AgentTeams plugin; deterministic loopback request-recording stub only',
    host: { platform: process.platform, release: release(), node: process.version, appExecutable: appExe, appExists: existsSync(appExe), expectedDesktopVersion: EXPECTED_DESKTOP_VERSION },
    plugin: { repo: REPO, expectedVersion: EXPECTED_PLUGIN_VERSION, compiledServerEntrySha256: sha256File(join(REPO, 'lib', 'index.js')), compiledClientEntrySha256: sha256File(join(REPO, 'lib', 'client.js')) },
    loopbackProvider: { bindHost: '127.0.0.1', deterministic: true, stubOnly: true, realProviderUsed: false },
    disposable: { fresh: true, normalUserProfileTouched: false, allMutableStateUnderFreshTemporaryRoot: true },
    template: { id: FIXTURE_TEMPLATE.id, name: FIXTURE_TEMPLATE.name, source: FIXTURE_TEMPLATE.source, schemaVersion: FIXTURE_TEMPLATE.schemaVersion, version: FIXTURE_TEMPLATE.version, origin: 'saved-snapshot fixture from t17, seeded as a valid v1 disposable store before launch; not created through GUI during this run' },
    expectedDraft: { text: EXPECTED_DRAFT, chars: EXPECTED_DRAFT.length, lines: EXPECTED_DRAFT.split('\n').length, sha256: sha256(EXPECTED_DRAFT), goldenSha256: GOLDEN_DRAFT_SHA256 },
    oldDraft: { text: OLD_DRAFT, chars: OLD_DRAFT.length },
    assertions: [], artifacts: [], checks: [],
    limitations: [
      'Windows packaged Desktop real-composer proof only; this is not hosted-CI coverage and does not launch browser builds or another OS.',
      'The model endpoint is a local request-recording stub that fails any unexpected request; no real provider, credentials, billing or model reply is used.',
      'The saved custom snapshot template is seeded into the disposable DSH_HOME store before launch; no new snapshot is authored in this run.',
      'Only the English library path replacing a pre-existing rich draft is exercised. Other locales, quick dialog and deferred console paths remain unit coverage.',
      'The observable Lexical text projection uses top-level managed paragraphs; Chromium innerText adds visual newlines around empty paragraphs and is recorded, not treated as user-visible extra text.',
      'The regression asserts zero loopback requests, zero team state files, and no interactive approval/submit click. It does not claim OS sandbox, worktree journal or provider behavior.',
      'No normal C:\\Users\\...\\.dsh profile, user session or repository workspace is modified; the fresh temporary root is removed unless --keep is passed.',
    ],
  };
  let status = 1;
  let root = null;
  let desktop = null;
  let browser = null;
  let stub = null;
  let page = null;
  let probeInstalled = false;
  let stoppedProbe = false;
  const check = (id, pass, detail) => {
    const detailText = typeof detail === 'string' ? detail : JSON.stringify(detail === undefined ? null : detail);
    evidence.assertions.push({ id, pass: Boolean(pass), detail: detailText.slice(0, 1800) });
    if (!pass) { const error = new Error('Template draft E2E assertion failed: ' + id + ' :: ' + detailText.slice(0, 1800)); error.assertionId = id; throw error; }
  };
  try {
    check('expected-draft-oracle-matches-t29-golden', EXPECTED_DRAFT.length === 779 && EXPECTED_DRAFT.split('\n').length === 13 && sha256(EXPECTED_DRAFT) === GOLDEN_DRAFT_SHA256, { chars: EXPECTED_DRAFT.length, lines: EXPECTED_DRAFT.split('\n').length, sha256: sha256(EXPECTED_DRAFT) });
    check('packaged-desktop-executable-exists', evidence.host.appExists === true, appExe);
    const hostMeta = readPackagedHostMetadata(appExe);
    Object.assign(evidence.host, hostMeta);
    check('packaged-desktop-reports-0.4.1-alpha.1', hostMeta.desktopVersion === EXPECTED_DESKTOP_VERSION && hostMeta.dshRuntimeVersion === EXPECTED_DESKTOP_VERSION, hostMeta);
    const repoPackage = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    evidence.plugin.repoPackageName = repoPackage.name;
    evidence.plugin.repoVersion = repoPackage.version;
    check('repo-compiled-assets-present', evidence.plugin.compiledServerEntrySha256 !== null && evidence.plugin.compiledClientEntrySha256 !== null, evidence.plugin);
    root = mkdtempSync(join(tmpdir(), 'agentteams-template-draft-e2e-'));
    evidence.disposableRoot = root;
    const ctx = await provision(root, appExe, pnpm);
    evidence.plugin.injection = 'pnpm-offline-copy';
    evidence.disposable.workspaceBaselineCommit = ctx.baselineCommit;
    evidence.template.storeFile = '<disposable-root>/home/agent-teams/templates.json';
    evidence.template.seededStoreSha256 = sha256(ctx.seededStoreText);
    evidence.template.seededStoreBytes = Buffer.byteLength(ctx.seededStoreText);
    const installed = ctx.installed;
    const installedPkgPath = join(installed, 'package.json');
    check('offline-injected-package-exists-inside-fresh-root', existsSync(installedPkgPath) && existsSync(join(installed, 'lib', 'index.js')) && existsSync(join(installed, 'lib', 'client.js')) && installed.startsWith(root + sep), installed);
    const installedPkg = JSON.parse(readFileSync(installedPkgPath, 'utf8'));
    const installedServer = sha256File(join(installed, 'lib', 'index.js'));
    const installedClient = sha256File(join(installed, 'lib', 'client.js'));
    evidence.plugin.installed = { packageName: installedPkg.name, reportedVersion: installedPkg.version, serverEntrySha256: installedServer, clientEntrySha256: installedClient, installedInsideDisposableRoot: installed.startsWith(root + sep) };
    check('installed-plugin-reports-0.4.0', installedPkg.name === repoPackage.name && installedPkg.version === EXPECTED_PLUGIN_VERSION && repoPackage.version === EXPECTED_PLUGIN_VERSION, { installed: installedPkg.version, repo: repoPackage.version });
    check('installed-client-bundle-matches-repaired-repo', installedClient !== null && installedClient === evidence.plugin.compiledClientEntrySha256, { installed: installedClient, repo: evidence.plugin.compiledClientEntrySha256 });
    check('installed-server-entry-matches-repo', installedServer !== null && installedServer === evidence.plugin.compiledServerEntrySha256, { installed: installedServer, repo: evidence.plugin.compiledServerEntrySha256 });
    stub = await startLoopbackProviderStub();
    evidence.loopbackProvider.port = stub.port;
    const debugPort = await freePort();
    evidence.host.debugPort = debugPort;
    desktop = launchDesktop(ctx, appExe, stub.port, debugPort);
    evidence.host.desktopPid = desktop.pid;
    const attached = await connectApp(debugPort);
    browser = attached.browser;
    page = attached.page;
    evidence.renderer = { scheme: 'dsh-app:', userAgent: await page.evaluate(() => navigator.userAgent) };
    const rich = page.locator('[role="textbox"][contenteditable="true"]').first();
    await rich.waitFor({ state: 'visible', timeout: 45000 });
    const toggle = page.locator('[data-agent-teams-template-toggle]').first();
    await toggle.waitFor({ state: 'visible', timeout: 45000 });
    await page.evaluate(() => {
      window.__agentTeamsClickAudit = [];
      document.addEventListener('click', (event) => {
        const target = event.target && event.target.closest ? event.target.closest('button,[role="button"],a,[data-template-use],[data-agent-teams-template-toggle],[data-template-tab],[contenteditable="true"]') : null;
        const attr = (name) => target && target.getAttribute ? target.getAttribute(name) : null;
        window.__agentTeamsClickAudit.push({
          at: Date.now(), tag: target ? target.tagName : null, role: attr('role'),
          text: target ? String(attr('aria-label') || target.innerText || target.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180) : '',
          dataTemplateUse: Boolean(target && target.hasAttribute && target.hasAttribute('data-template-use')),
          dataTemplateToggle: Boolean(target && target.hasAttribute && target.hasAttribute('data-agent-teams-template-toggle')),
          dataTemplateTab: attr('data-template-tab'),
        });
      }, true);
    });
    await rich.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText(OLD_DRAFT);
    await sleep(700);
    const typed = await page.evaluate(readDraftSnapshot, { oldDraft: OLD_DRAFT, intendedDraft: EXPECTED_DRAFT, successNotice: SUCCESS_NOTICE, failureNotice: FAILURE_NOTICE, rowId: FIXTURE_TEMPLATE.id });
    evidence.typed = { tag: typed.tag, role: typed.role, contentEditable: typed.contentEditable, ariaLabel: typed.ariaLabel, managed: typed.managed, paragraphCount: typed.paragraphCount, draft: typed.draft, chars: typed.draft.length, visualInnerTextLength: typed.visualInnerTextLength, visible: typed.visible, active: typed.active };
    check('real-rich-composer-holds-pre-existing-distinct-old-draft', typed.tag === 'DIV' && typed.role === 'textbox' && typed.contentEditable === 'true' && typed.managed === true && typed.visible === true && typed.active === true && typed.oldExact === true && typed.draft === OLD_DRAFT && typed.paragraphCount === 1, evidence.typed);
    await screenshot(page, outDir, '01-old-prompt-in-rich-composer.png', evidence);
    await toggle.click();
    await page.locator('[data-template-tabs]').waitFor({ state: 'visible', timeout: 15000 });
    await page.locator('[data-template-tab="library"]').click();
    await page.locator('[data-template-library]').waitFor({ state: 'visible', timeout: 15000 });
    const row = page.locator('[data-template-row="' + FIXTURE_TEMPLATE.id + '"]');
    await row.waitFor({ state: 'visible', timeout: 15000 });
    await row.scrollIntoViewIfNeeded();
    await sleep(500);
    const rowInfo = await row.evaluate((element) => {
      const button = element.querySelector('[data-template-use]');
      const library = element.closest('[data-template-library]');
      return {
        kind: element.getAttribute('data-template-kind'),
        rowText: String(element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 800),
        buttonText: button ? String(button.innerText || '').trim() : null,
        buttonAriaLabel: button ? button.getAttribute('aria-label') : null,
        buttonDisabled: button ? Boolean(button.disabled) : null,
        buttonVisible: button ? Boolean(button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0) : false,
        libraryState: library ? library.getAttribute('data-template-library-state') : null,
      };
    });
    const dialogOpenState = await page.evaluate(readDraftSnapshot, { oldDraft: OLD_DRAFT, intendedDraft: EXPECTED_DRAFT, successNotice: SUCCESS_NOTICE, failureNotice: FAILURE_NOTICE, rowId: FIXTURE_TEMPLATE.id });
    evidence.library = { ...rowInfo, dialogOpen: dialogOpenState.dialog, libraryVisible: dialogOpenState.library, oldDraftStillPresentBeforeClick: dialogOpenState.oldExact, successAbsentBeforeClick: !dialogOpenState.success };
    check('shipped-templates-library-shows-saved-custom-snapshot-row', rowInfo.kind === 'snapshot' && rowInfo.libraryState === 'ready' && rowInfo.rowText.includes('Saved from a team') && rowInfo.rowText.includes(FIXTURE_TEMPLATE.name) && rowInfo.rowText.includes(FIXTURE_TEMPLATE.id), rowInfo);
    check('use-draft-is-real-enabled-control-while-old-draft-remains', dialogOpenState.tag === 'DIV' && dialogOpenState.oldExact === true && dialogOpenState.success === false && dialogOpenState.failure === false && dialogOpenState.dialog === true && dialogOpenState.library === true && rowInfo.buttonText === 'Use draft' && rowInfo.buttonVisible === true && rowInfo.buttonDisabled === false && rowInfo.buttonAriaLabel === 'Use draft: ' + FIXTURE_TEMPLATE.name, { rowInfo, before: { oldExact: dialogOpenState.oldExact, success: dialogOpenState.success, failure: dialogOpenState.failure, dialog: dialogOpenState.dialog, library: dialogOpenState.library } });
    evidence.template.storeUnchangedBeforeClick = readFileSync(ctx.storePath, 'utf8') === ctx.seededStoreText;
    check('template-store-untouched-after-opening-library', evidence.template.storeUnchangedBeforeClick === true, 'seeded bytes still identical before the click');
    await screenshot(page, outDir, '02-library-snapshot-before-use.png', evidence);
    await page.evaluate(installDraftProbe, { oldDraft: OLD_DRAFT, intendedDraft: EXPECTED_DRAFT, successNotice: SUCCESS_NOTICE, failureNotice: FAILURE_NOTICE, rowId: FIXTURE_TEMPLATE.id });
    probeInstalled = true;
    const armed = await page.evaluate(() => window.__agentTeamsDraftProbe.capture('armed'));
    evidence.beforeClick = { at: armed.at, draft: armed.draft, managed: armed.managed, paragraphCount: armed.paragraphCount, visible: armed.visible, active: armed.active, oldExact: armed.oldExact, success: armed.success, failure: armed.failure, dialog: armed.dialog, library: armed.library, statuses: armed.statuses };
    check('armed-probe-sees-old-draft-and-no-success-notice-before-click', armed.oldExact === true && armed.managed === true && armed.visible === true && armed.success === false && armed.failure === false && armed.dialog === true, evidence.beforeClick);
    evidence.loopbackProvider.beforeClick = stub.snapshot();
    const targetButton = row.locator('[data-template-use]');
    await targetButton.click();
    evidence.clickReturnedAtMs = Date.now() - startedMs;
    await waitFor('truthful success notice after clicking Use draft', async () => {
      const current = await page.evaluate(() => window.__agentTeamsDraftProbe.read());
      return current.success === true;
    }, timeoutMs, 100);
    await sleep(settleMs);
    const finalState = await page.evaluate(() => window.__agentTeamsDraftProbe.read());
    const captured = await page.evaluate(() => { const result = window.__agentTeamsDraftProbe.stop(); return result; });
    stoppedProbe = true;
    evidence.afterUse = { ...finalState };
    evidence.loopbackProvider.afterSettle = stub.snapshot();
    const afterStoreBytes = readFileSync(ctx.storePath);
    evidence.template.storeSha256After = sha256(afterStoreBytes);
    evidence.template.storeUnchanged = afterStoreBytes.equals(Buffer.from(ctx.seededStoreText, 'utf8'));
    evidence.clickAudit = await page.evaluate(() => window.__agentTeamsClickAudit);
    const teamsDir = join(ctx.workspace, '.agent-teams');
    const teamStateFiles = listFilesRecursive(teamsDir).filter((file) => file.endsWith('team.json') || file.endsWith('team.jsonl')).map((file) => file.slice(ctx.workspace.length + 1).replace(/\\/g, '/'));
    const sideEffects = evaluateNoSideEffects({ before: evidence.loopbackProvider.beforeClick, after: evidence.loopbackProvider.afterSettle, clicks: evidence.clickAudit, teamStateFiles });
    evidence.noApprovalSpawnSend = { ...sideEffects, workspaceTeamDirectoryPresent: existsSync(teamsDir), approvalClicked: sideEffects.forbiddenClicks.length > 0, spawnedTeamStatePresent: teamStateFiles.length > 0, sentProviderRequest: evidence.loopbackProvider.afterSettle.total > 0 };
    evidence.timeline = { ...summarizeDraftTimeline(captured.samples, EXPECTED_DRAFT, OLD_DRAFT), settleWaitMs: settleMs, successWaitBudgetMs: timeoutMs, observation: 'Read-only in-page MutationObserver and requestAnimationFrame sampler installed before the real Use draft click; text is read from managed Lexical paragraph DOM.' };
    await screenshot(page, outDir, '03-after-use-exact-draft-in-rich-composer.png', evidence);
    check('real-renderer-final-rich-editor-is-visible-focused-and-editable', finalState.editorCount === 1 && finalState.tag === 'DIV' && finalState.role === 'textbox' && finalState.contentEditable === 'true' && finalState.managed === true && finalState.visible === true && finalState.active === true && finalState.dialog === false && finalState.library === false, { editorCount: finalState.editorCount, tag: finalState.tag, role: finalState.role, contentEditable: finalState.contentEditable, managed: finalState.managed, visible: finalState.visible, active: finalState.active, dialog: finalState.dialog, library: finalState.library });
    check('visible-composer-is-exact-intended-editable-agent-teams-snapshot-draft', finalState.draft === EXPECTED_DRAFT && finalState.intended === true && finalState.paragraphCount === 13 && finalState.paragraphs.every((p) => p.managed === true) && sha256(finalState.draft) === GOLDEN_DRAFT_SHA256 && finalState.draft.startsWith('/agent-teams Disposable real Desktop E2E team') && finalState.draft.includes('Use team template \u201cDesktop E2E Verified Template\u201d (desktop-e2e-verified-template \u00b7 v1) to organize this work.') && finalState.draft.includes('Seeded tasks (coordinate in dependency order):\n- [t1] Author the fixture file \u2192 coder'), { chars: finalState.draft.length, lines: finalState.paragraphCount, sha256: sha256(finalState.draft), expectedSha256: GOLDEN_DRAFT_SHA256, visualInnerTextLength: finalState.visualInnerTextLength, managedParagraphs: finalState.paragraphs.filter((p) => p.managed).length });
    check('old-prompt-absent-from-visible-final-draft', finalState.oldPresent === false && finalState.draft.includes(OLD_DRAFT) === false && finalState.draft.includes('Old draft from the user') === false && !finalState.draft.includes('Do not send this'), 'final visible managed-paragraph draft excludes the previous prompt');
    check('success-notice-is-truthful-final-status', finalState.success === true && finalState.failure === false && finalState.statuses.some((item) => item.role === 'status' && item.text === SUCCESS_NOTICE), finalState.statuses);
    check('timeline-shows-success-only-with-exact-visible-intended-text', evidence.timeline.ok === true && evidence.timeline.successWithoutVisibleIntended.length === 0 && evidence.timeline.oldObservedBeforeSuccess === true && evidence.timeline.firstSuccessSample.truthfulSuccess === true && evidence.timeline.firstSuccessSample.draftClass === 'intended', { totalSamples: evidence.timeline.totalSamples, firstIntendedSample: evidence.timeline.firstIntendedSample, firstSuccessSample: evidence.timeline.firstSuccessSample, successWithoutVisibleIntended: evidence.timeline.successWithoutVisibleIntended });
    check('draft-remains-exact-after-bounded-settle-window', finalState.intended === true && finalState.draft === EXPECTED_DRAFT && evidence.timeline.finalTruthful === true && evidence.timeline.finalSample.success === true, { settleWaitMs: settleMs, finalSample: evidence.timeline.finalSample });
    check('template-store-byte-identical-after-use-draft', evidence.template.storeUnchanged === true && evidence.template.seededStoreSha256 === evidence.template.storeSha256After, evidence.template);
    check('loopback-model-request-count-unchanged-zero', sideEffects.beforeCount === 0 && sideEffects.afterCount === 0 && sideEffects.delta === 0 && evidence.loopbackProvider.afterSettle.requests.length === 0, evidence.loopbackProvider.afterSettle);
    check('no-approval-submit-or-spawn-side-effects', sideEffects.ok === true && evidence.noApprovalSpawnSend.spawnedTeamStatePresent === false && evidence.noApprovalSpawnSend.sentProviderRequest === false && evidence.noApprovalSpawnSend.approvalClicked === false, evidence.noApprovalSpawnSend);
    status = 0;
  } catch (error) {
    status = 1;
    evidence.failure = { assertionId: error && error.assertionId ? error.assertionId : null, name: error && error.name ? error.name : 'Error', message: error && error.message ? error.message : String(error), stack: error && error.stack ? String(error.stack).split('\n').slice(0, 10).join('\n') : null };
  } finally {
    if (page && probeInstalled && !stoppedProbe) {
      try {
        const failureState = await page.evaluate(() => window.__agentTeamsDraftProbe ? window.__agentTeamsDraftProbe.read() : null);
        if (failureState) {
          evidence.failureUiState = { draft: failureState.draft, managed: failureState.managed, paragraphCount: failureState.paragraphCount, visible: failureState.visible, active: failureState.active, oldExact: failureState.oldExact, intended: failureState.intended, success: failureState.success, failure: failureState.failure, dialog: failureState.dialog, library: failureState.library, statuses: failureState.statuses, useButton: failureState.useButton };
          evidence.failureTimeline = summarizeDraftTimeline([], EXPECTED_DRAFT, OLD_DRAFT);
          try { const stopped = await page.evaluate(() => window.__agentTeamsDraftProbe.stop()); evidence.failureTimeline = summarizeDraftTimeline(stopped.samples, EXPECTED_DRAFT, OLD_DRAFT); stoppedProbe = true; } catch { /* preserve original failure */ }
          await screenshot(page, outDir, 'failure-renderer.png', evidence).catch(() => {});
        }
      } catch { /* preserve original failure */ }
    }
    evidence.cleanup = { requestedKeep: keep, browserDisconnectRequested: false, desktopTaskkillStatus: null, stubClosed: false, disposableRootRemoved: false, disposableRootRetained: false };
    if (desktop && existsSync(desktop.log)) evidence.desktopLogTailOnFailure = status === 0 ? null : evidenceTail(readFileSync(desktop.log, 'utf8'));
    if (browser) { try { await browser.close(); evidence.cleanup.browserDisconnectRequested = true; } catch { /* process kill below */ } }
    if (desktop && desktop.pid) {
      try {
        const killed = spawnSync('taskkill', ['/PID', String(desktop.pid), '/T', '/F'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
        evidence.cleanup.desktopTaskkillStatus = killed.status;
        evidence.cleanup.desktopTaskkillOutput = evidenceTail((killed.stdout || '') + (killed.stderr || ''), 700);
      } catch (error) { evidence.cleanup.desktopTaskkillError = String(error.message || error); }
      await sleep(500);
      let alive = false;
      try { process.kill(desktop.pid, 0); alive = true; } catch { alive = false; }
      evidence.cleanup.desktopProcessStillPresent = alive;
      if (alive && status === 0) { status = 1; evidence.cleanupError = 'Owned Desktop process was still present after taskkill'; }
    }
    if (stub) { try { await stub.close(); evidence.cleanup.stubClosed = true; } catch { /* already closed */ } }
    if (root) {
      const resolvedRoot = resolve(root);
      const expectedParent = resolve(tmpdir());
      const isOwnedTempRoot = dirname(resolvedRoot) === expectedParent && resolvedRoot.split(sep).pop().startsWith('agentteams-template-draft-e2e-');
      if (!keep && isOwnedTempRoot && existsSync(resolvedRoot)) {
        try { rmSync(resolvedRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); } catch (error) { evidence.cleanup.removeError = String(error.message || error); }
        evidence.cleanup.disposableRootRemoved = !existsSync(resolvedRoot);
        if (!evidence.cleanup.disposableRootRemoved && status === 0) { status = 1; evidence.cleanupError = 'Owned disposable root could not be removed'; }
      } else if (keep) { evidence.cleanup.disposableRootRetained = true; }
    }
    const finishedMs = Date.now();
    evidence.finishedAt = new Date(finishedMs).toISOString();
    evidence.durationMs = finishedMs - startedMs;
    evidence.exitStatus = status;
    evidence.result = status === 0 ? 'passed' : 'failed';
    evidence.assertions = evidence.assertions.map((item) => ({ ...item, status: item.pass ? 'passed' : 'failed' }));
    evidence.assertionsPassed = evidence.assertions.filter((item) => item.pass).length;
    evidence.assertionsFailed = evidence.assertions.filter((item) => !item.pass).length;
    if (evidence.template && evidence.template.seededStoreSha256) {
      evidence.template.expectedDraft = { sha256: evidence.expectedDraft.sha256, chars: evidence.expectedDraft.chars, lines: evidence.expectedDraft.lines };
    }
    evidence.artifacts = evidence.artifacts.map((item) => ({ ...item, exists: outDir ? existsSync(join(outDir, item.file)) : false }));
    const sanitized = sanitizeEvidence(evidence, root || '');
    writeEvidence(outDir, sanitized);
    console.log(JSON.stringify({ result: evidence.result, exitStatus: status, durationMs: evidence.durationMs, assertionsPassed: evidence.assertionsPassed, assertionsFailed: evidence.assertionsFailed, evidence: outDir ? join(outDir, 'evidence.json') : null, failure: evidence.failure ? evidence.failure.message : null, retainedForInspection: evidence.cleanup ? evidence.cleanup.disposableRootRetained : false }));
    if (status !== 0) console.error(sanitizeEvidence('[template-draft-e2e] FAILED: ' + (evidence.failure ? evidence.failure.message : evidence.cleanupError || 'unknown failure'), root || ''));
  }
  process.exitCode = status;
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath.toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) await main();
