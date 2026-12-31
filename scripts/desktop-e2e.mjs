#!/usr/bin/env node
// Real DSH Desktop AgentTeams E2E harness. The model endpoint is a deterministic
// loopback test double unless the separately guarded live-provider smoke is used.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { resolveLiveCeilings, describeLiveCeilings, normalizeLiveUpstreamBaseUrl, createLiveGuardProxy, LIVE_SMOKE_TOKEN, LIVE_SMOKE_PROMPT } from './desktop-e2e-live-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const args = process.argv.slice(2);
function option(name, fallback) { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback; }
const flag = name => args.includes('--' + name);
const appExe = resolve(option('app', join(homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')));
const scenario = option('scenario', 'team');
const keep = flag('keep');
const outDir = option('out', '');
const startedAt = new Date().toISOString();
const evidence = {
  schema: 1, startedAt, scenario,
  classification: 'real packaged Desktop renderer + real DSH Desktop host + installed compiled AgentTeams plugin; deterministic loopback model test double',
  realProviderUsed: false, result: 'running',
  host: { platform: process.platform, release: (await import('node:os')).release(), node: process.version, appExecutable: appExe, appExists: existsSync(appExe) },
  plugin: { repo: REPO, version: JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version, compiledEntrySha256: sha256File(join(REPO, 'lib/index.js')) },
  assertions: [], checks: [], limitations: [
    'Model responses come from a loopback Anthropic Messages test double, not a billed provider.',
    'Screenshots are real renderer pixels captured over the packaged app CDP endpoint.',
    'The model test double receives the host-authored prompts and tool results; it is deterministic and not an LLM quality or provider-billing test.',
    'No DSH hardened sandbox, OS ACL confinement, linked-worktree journal, budget denial, provider fallback or billing correctness is claimed by this team scenario.',
    'The team scenario invokes explicit primary-scope rollback through owner-authenticated same-origin fetch in the real renderer; it is not a GUI rollback-button test and does not exercise a scoped linked-worktree journal.',
    'Authenticated reads report the observed default disposable runtime surfaces; disabled tracing/budgets/integration are recorded as disabled, not as exercised features. Route reads are not GUI-view evidence.',
    'No user Desktop profile, session store or original workspace is used; all mutable app state is under a fresh temporary root.',
  ], artifacts: [], cleanup: null,
};
function check(id, pass, detail) { evidence.assertions.push({ id, pass: Boolean(pass), detail }); if (!pass) throw new Error('E2E assertion failed: ' + id + ' :: ' + String(detail).slice(0, 700)); }
function note(id, detail) { evidence.checks.push({ id, detail }); }
function sha256File(file) { return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null; }
// Armed only after the live ceilings pass. Fixture/refusal paths never read the provider credential.
let redactionKey = null;
function armProviderRedaction(key) { redactionKey = typeof key === 'string' ? key : null; }
function sanitize(value) {
  let text = String(value).replace(/sk-local-fixture-not-a-secret/g, '[fixture-placeholder-key]').replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [redacted]');
  if (redactionKey && redactionKey.length >= 8 && redactionKey !== 'sk-local-fixture-not-a-secret') text = text.split(redactionKey).join('[redacted-provider-key]');
  const replacements = [[evidence.disposableRoot, '<disposable-root>'], [REPO, '<repo>'], [REPO.replace(/\\/g, '/'), '<repo>'], [homedir(), '<user-home>'], [homedir().replace(/\\/g, '/'), '<user-home>']];
  for (const [from, to] of replacements) if (from) text = text.split(from).join(to);
  return text;
}
function sanitizedDeep(value) { if (typeof value === 'string') return sanitize(value); if (Array.isArray(value)) return value.map(sanitizedDeep); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizedDeep(v)])); return value; }
function writeEvidence() { if (!outDir) return; mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(sanitizedDeep(evidence), null, 2) + '\n'); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(description, fn, timeoutMs = 30000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs; let lastError;
  while (Date.now() < deadline) { try { const value = await fn(); if (value) return value; } catch (e) { lastError = e; } await sleep(intervalMs); }
  throw new Error('Timed out waiting for ' + description + (lastError ? ': ' + lastError.message : ''));
}
async function freePort() { return await new Promise((resolvePort, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolvePort(port)); }); }); }
function run(file, argv, options = {}) { const r = spawnSync(file, argv, { encoding: 'utf8', timeout: 120000, ...options }); if (r.error) throw r.error; if (r.status !== 0) throw new Error(file + ' exited ' + r.status + ': ' + (r.stderr || r.stdout || '').slice(-2500)); return r; }

async function provision(root) {
  const home = join(root, 'home'); const profile = join(home, 'profiles', 'desktop'); const workspace = join(root, 'workspace'); const logs = join(root, 'run-logs');
  for (const d of [profile, workspace, logs, join(home, 'storages')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# Disposable AgentTeams Desktop E2E workspace\n');
  writeFileSync(join(workspace, '.gitignore'), '.agent-teams/\n*.tmp\n');
  run('git', ['init', '-b', 'main'], { cwd: workspace });
  run('git', ['config', 'user.name', 'AgentTeams Fixture'], { cwd: workspace });
  run('git', ['config', 'user.email', 'fixture@localhost.invalid'], { cwd: workspace });
  run('git', ['config', 'core.autocrlf', 'false'], { cwd: workspace });
  run('git', ['add', 'README.md', '.gitignore'], { cwd: workspace });
  run('git', ['commit', '-m', 'fixture baseline'], { cwd: workspace });
  evidence.workspace = { baselineCommit: run('git', ['rev-parse', 'HEAD'], { cwd: workspace }).stdout.trim(), branch: run('git', ['branch', '--show-current'], { cwd: workspace }).stdout.trim(), disposable: true };
  const now = new Date().toISOString();
  // A private v3 registry with only the disposable workspace. No default user path is referenced.
  const wsId = '11111111-2222-4333-8444-555555555555', envId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 3 }, global: { initialized: true, workspaceIds: [wsId], archivedSessionIds: [], pinnedSessionIds: [], defaultWorkspaceId: wsId }, tables: { workspaces: { [wsId]: { title: 't14-fixture-workspace', defaultEnvironmentId: envId, sessionIds: [], createdAt: now, updatedAt: now } }, environments: { [envId]: { resources: [{ kind: 'dir', path: workspace }], createdAt: now, updatedAt: now } } } }, null, 2));
  const baseBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host'];
  const profilePkg = { name: 'dsh-profile-desktop', private: true, dependencies: {}, dsh: { profile: { bundles: [...baseBundles, '@nanmicoder/dsh-agent-teams'] } } };
  writeFileSync(join(profile, 'package.json'), JSON.stringify(profilePkg, null, 2));
  writeFileSync(join(profile, 'cordis.yml'), '# Disposable profile for AgentTeams Desktop E2E\\n[]\\n');
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n');
  const pnpm = option('pnpm', join(dirname(appExe), 'resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs'));
  const spec = 'file:' + REPO.replace(/\\/g, '/');
  let injection = 'pnpm-offline-copy';
  if (existsSync(pnpm)) {
    try { run(process.execPath, [pnpm, 'add', '--ignore-scripts', '--offline', spec], { cwd: profile, env: { ...process.env, npm_config_update_notifier: 'false' } }); }
    catch (first) { try { run(process.execPath, [pnpm, 'add', '--ignore-scripts', spec], { cwd: profile, env: { ...process.env, npm_config_update_notifier: 'false' } }); injection = 'pnpm-local-directory-copy'; }
    catch (second) { throw new Error('Unable to inject local compiled plugin into disposable profile: ' + first.message + ' / ' + second.message); } }
  } else { throw new Error('Bundled pnpm not found at ' + pnpm); }
  evidence.plugin.injection = injection;
  const installed = join(profile, 'node_modules', '@nanmicoder', 'dsh-agent-teams');
  check('installed-copy-not-live-user-profile', existsSync(join(installed, 'lib', 'index.js')) && installed.startsWith(root), 'Disposable profile contains a copied compiled plugin package');
  evidence.plugin.installedEntrySha256 = sha256File(join(installed, 'lib', 'index.js'));
  evidence.plugin.installedFromLocalDirectory = true;
  check('disposable-install-matches-compiled-entry', evidence.plugin.installedEntrySha256 !== null && evidence.plugin.installedEntrySha256 === evidence.plugin.compiledEntrySha256, 'The disposable installed copy has the same compiled entry bytes as the current repo lib/index.js');
  return { root, home, profile, workspace, logs, fixtureLog: logs };
}

function scrubbedEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('DSH_') || k === 'ELECTRON_RUN_AS_NODE' || k === 'NODE_OPTIONS' || /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(k)) delete env[k];
  return env;
}
function launchDesktop(ctx, modelPort, debugPort, live = false) {
  const env = scrubbedEnv();
  env.DSH_HOME = ctx.home; env.DSH_DESKTOP_OPEN_DEVTOOLS = '0';
  // The live branch also gives Desktop only a loopback base URL and a placeholder. The real key exists only inside the egress guard.
  env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:' + modelPort + '/anthropic';
  env.DEEPSEEK_API_KEY = 'sk-local-fixture-not-a-secret';
  const log = join(ctx.root, 'desktop-' + Date.now() + '.log');
  const out = import('node:fs').then(fs => fs.openSync(log, 'w'));
  return out.then(fd => {
    const child = spawn(appExe, ['--remote-debugging-port=' + debugPort, '--remote-allow-origins=*', '--user-data-dir=' + join(ctx.root, 'userdata')], { env, detached: true, stdio: ['ignore', fd, fd], windowsHide: false });
    child.unref();
    if (!child.pid) throw new Error('Packaged Desktop process did not start');
    writeFileSync(join(ctx.root, 'pid.txt'), String(child.pid));
    return { child, pid: child.pid, log };
  });
}

function loadPlaywright() {
  const require = createRequire(import.meta.url); const candidates = [];
  if (process.env.PLAYWRIGHT_CORE_PATH) candidates.push(resolve(process.env.PLAYWRIGHT_CORE_PATH));
  const cache = join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData/Local'), 'npm-cache', '_npx');
  if (existsSync(cache)) for (const entry of readdirSync(cache)) candidates.push(join(cache, entry, 'node_modules', 'playwright-core'));
  for (const dir of candidates) if (existsSync(join(dir, 'package.json'))) return require(dir);
  throw new Error('playwright-core is required for CDP attach. Set PLAYWRIGHT_CORE_PATH or make npx-cached playwright-core available.');
}

async function connectApp(debugPort) {
  await waitFor('packaged Desktop CDP endpoint', async () => { const r = await fetch('http://127.0.0.1:' + debugPort + '/json/version'); return r.ok; }, 45000, 500);
  const { chromium } = loadPlaywright();
  let browser, page;
  await waitFor('packaged Desktop dsh-app renderer', async () => {
    if (!browser) browser = await chromium.connectOverCDP('http://127.0.0.1:' + debugPort);
    for (const c of browser.contexts()) for (const p of c.pages()) if (p.url().startsWith('dsh-app://')) { page = p; return true; }
    return false;
  }, 30000, 500);
  return { browser, page };
}

async function screenshot(page, outDirName, filename) {
  if (!outDir) return;
  const cdp = await page.context().newCDPSession(page);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, filename), Buffer.from(shot.data, 'base64'));
  await cdp.detach().catch(() => {});
  evidence.artifacts.push(filename);
}

async function stateFiles(ctx, team = 'desktop-e2e-team') {
  const root = join(ctx.workspace, '.agent-teams', team);
  const read = name => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : null;
  return { root, teamText: read('team.json') };
}

function traceEntries(ctx) { const p = join(ctx.logs, 'model-trace.jsonl'); return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; }

async function runTeam(ctx, modelPort, debugPort) {
  const { browser, page } = await connectApp(debugPort);
  ctx.browser = browser; ctx.page = page;
  await waitFor('real renderer composer', async () => await page.locator('[role=textbox]').count() > 0, 25000, 400);
  await page.waitForTimeout(900);
  let initialText = await page.locator('body').innerText();
  evidence.renderer = { urlScheme: page.url().split('/')[0] + '//' + page.url().split('/')[2], title: await page.title(), composerVisible: true };
  // Enable the installed plugin only inside this disposable profile if its Teams sidebar entry is not active.
  const enabledChip = page.locator('button[title="Enable AgentTeams multi-agent collaboration"]:not([aria-disabled=true])');
  note('initial-renderer-excerpt', initialText.slice(0, 300));
  // The Teams sidebar entry is created by the installed plugin. If a first-run plugin prompt appears, accept only in this disposable profile.
  if (initialText.includes('AgentTeams') && !initialText.includes('Local fixture title')) note('fresh-plugin-ui', 'AgentTeams controls present in disposable renderer');
  // Workspace binding: registered disposable workspace is the default; chooser remains available through the real UI.
  const choose = page.getByRole('button', { name: 'Choose workspace', exact: true });
  if (await choose.count()) { await page.keyboard.press('Escape').catch(() => {}); if (await choose.count()) { await choose.click(); await page.getByRole('menuitem', { name: 't14-fixture-workspace', exact: true }).click(); await page.waitForTimeout(2000); } }
  initialText = await page.locator('body').innerText();
  check('disposable-workspace-visible', initialText.includes('t14-fixture-workspace'), 'Disposable registered workspace appears in real Desktop');
  const prompt = 'AGENTTEAMS_REAL_E2E_TEAM stage a disposable team for explicit approval.';
  const box = page.locator('[role=textbox]').first();
  await box.click(); await page.keyboard.press('Control+A'); await page.keyboard.type(prompt, { delay: 1 }); await page.waitForTimeout(300); await page.keyboard.press('Enter');
  const approve = page.getByRole('button', { name: 'Approve & Run', exact: true });
  await approve.waitFor({ state: 'visible', timeout: 45000 });
  const teamFile = join(ctx.workspace, '.agent-teams', 'desktop-e2e-team', 'team.json');
  await waitFor('real staged team.json in disposable workspace', () => existsSync(teamFile), 15000);
  let state = JSON.parse(readFileSync(teamFile, 'utf8'));
  check('create-is-staged-not-auto-approved', state.phase === 'planning' || state.phase === 'staged', 'phase=' + state.phase + '; approval button remained necessary');
  check('real-gui-approval-control', await approve.count() === 1, 'Approve & Run is a real visible button in the packaged renderer');
  evidence.staged = { phase: state.phase, approvedAt: state.approvedAt ?? null, members: state.members?.map(m => ({ name: m.name, role: m.role })), tasks: state.tasks?.map(t => ({ id: t.id, subject: t.subject, status: t.status, assignee: t.assignee })) };
  await page.waitForTimeout(700);
  await screenshot(page, outDir, '01-staged-plan.png');
  await approve.click();
  const approvedAt = Date.now();
  note('approval-click', 'Real renderer Approve & Run clicked at ' + new Date().toISOString());
  // The model test double intentionally holds its first worker response briefly so this
  // screenshot proves the real host dispatched and is running work, not a cached end state.
  const activeState = await waitFor('real approved team actively running its worker', () => { const s = JSON.parse(readFileSync(teamFile, 'utf8')); return s.phase === 'running' && s.approvedAt && s.members?.some(m => /running|working/i.test(m.status || '')) && s.tasks?.some(t => /claimed|in_progress/i.test(t.status || '')) ? s : null; }, 15000, 100);
  await page.waitForTimeout(1800);
  evidence.running = { observedAt: new Date().toISOString(), phase: activeState.phase, approvedAt: activeState.approvedAt, tasks: activeState.tasks?.map(t => ({ id: t.id, status: t.status, assignee: t.assignee })), members: activeState.members?.map(m => ({ name: m.name, role: m.role, status: m.status })) };
  check('host-dispatched-worker-after-gui-approval', activeState.phase === 'running' && activeState.tasks?.some(t => /claimed|in_progress/i.test(t.status || '')) && activeState.members?.some(m => /running|working/i.test(m.status || '')), 'Persisted real team state advanced to running with an assigned worker after the GUI click');
  await screenshot(page, outDir, '02-approved-running.png');
  const target = join(ctx.workspace, 'desktop-e2e-output.txt');
  const expected = 'desktop-e2e-created-by-verified';
  await waitFor('real tools.write + tools.edit + tools.read to produce verified disposable file', () => existsSync(target) && readFileSync(target, 'utf8') === expected, 60000, 400);
  check('real-write-edit-read-file', readFileSync(target, 'utf8') === expected, 'Disposable workspace file equals ' + expected);
  await waitFor('completed task state persisted by real AgentTeams host', () => { try { const s = JSON.parse(readFileSync(teamFile, 'utf8')); return s.tasks?.some(t => t.id === 't1' && t.status === 'completed'); } catch { return false; } }, 45000, 500);
  await page.waitForTimeout(1800);
  state = JSON.parse(readFileSync(teamFile, 'utf8'));
  const finalTask = state.tasks?.find(t => t.id === 't1');
  check('task-persisted-completed-by-real-host', finalTask?.status === 'completed' && finalTask?.attempt === 1 && finalTask?.assignee === 'coder', 'Real team.json persisted t1 as completed by coder on attempt 1');
  const workerTrace = traceEntries(ctx).filter(e => e.kind === 'request' && e.actor && e.actor.startsWith('worker:'));
  check('worker-used-real-host-tools', workerTrace.length >= 7, 'Observed ' + workerTrace.length + ' scripted model requests for the real spawned worker across filesystem and task-lifecycle tools');
  const workerReceipts = workerTrace.flatMap(e => e.results || []);
  const successfulReceipt = pattern => workerReceipts.some(r => !r.isError && pattern.test(r.excerpt || ''));
  check('worker-write-receipt', successfulReceipt(/desktop-e2e-output\.txt[\s\S]*Created file/), 'Real host returned a successful Created file receipt to the worker for tools.write');
  check('worker-edit-receipt', successfulReceipt(/desktop-e2e-output\.txt[\s\S]*updated successfully/), 'Real host returned a successful update receipt to the worker for tools.edit');
  check('worker-read-receipt', successfulReceipt(new RegExp(expected)) && !workerReceipts.some(r => /^<path>[\s\S]*desktop-e2e-output\.txt[\s\S]*created-by-worker/.test(r.excerpt || '')), 'Real host returned the edited content on tools.read; no worker receipt contains the pre-edit content');
  check('worker-claim-receipt', successfulReceipt(/t1 claimed by coder[\s\S]*attempt_id/), 'Real host returned the existing coder attempt for tools.agent_teams_claim_task');
  check('worker-in-progress-receipt', successfulReceipt(/t1 attempt 1[\s\S]*in_progress/), 'Real host accepted the in_progress transition');
  check('worker-completed-receipt', successfulReceipt(/t1 attempt 1[\s\S]*completed/), 'Real host accepted the structured completed transition');
  check('no-host-tool-error-in-worker-path', workerReceipts.length >= 6 && !workerReceipts.some(r => r.isError), 'All ' + workerReceipts.length + ' worker tool_result receipts were error-free');
  const finalMember = state.members?.find(m => m.name === 'coder');
  check('worker-returned-idle-after-completion', finalMember?.status === 'idle', 'Real host observed coder idle after task completion');
  evidence.team = { finalPhase: state.phase, approvedAt: state.approvedAt, taskStates: state.tasks?.map(t => ({ id: t.id, status: t.status, attempt: t.attempt, assignee: t.assignee })), members: state.members?.map(m => ({ name: m.name, role: m.role, status: m.status })) };
  evidence.outputFile = { relativePath: 'desktop-e2e-output.txt', existsInDisposableWorkspace: true, contentSha256: createHash('sha256').update(readFileSync(target)).digest('hex') };
  const status = run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: ctx.workspace }).stdout.trim();
  evidence.gitAfter = status.split('\n').filter(Boolean);
  check('workspace-change-is-observable-uncommitted', status.includes('?? desktop-e2e-output.txt'), 'Git sees new fixture file; harness never commits it');
  await screenshot(page, outDir, '03-team-completed.png');
  // Sanitized model/host receipt summary: metadata only, no system prompts or auth material.
  evidence.modelExchanges = traceEntries(ctx).filter(e => e.kind === 'request').map(e => ({ at: e.at, actor: e.actor, model: e.model, tools: e.tools, messageCount: e.messageCount, resultCount: e.results?.length || 0, resultErrors: (e.results || []).filter(r => r.isError).length, resultExcerpts: (e.results || []).map(r => sanitize(r.excerpt).slice(0, 420)) }));
  const auditDir = join(ctx.workspace, '.agent-teams', 'desktop-e2e-team');
  const stateFiles = readdirSync(auditDir, { recursive: true }).map(String).map(s => s.replace(/\\/g, '/')).sort();
  evidence.stateFiles = stateFiles;
  evidence.auditFiles = readdirSync(auditDir).filter(n => /audit|recovery|operation/i.test(n));
  const generationFiles = stateFiles.filter(n => /^side-effects\/journal\/generations\/.*\.json$/.test(n));
  const blobFiles = stateFiles.filter(n => /^side-effects\/journal\/blobs\/[^/]+$/.test(n));
  evidence.recoveryJournal = { primary: { generations: generationFiles.length, blobs: blobFiles.length, headPresent: stateFiles.includes('side-effects/journal/head.json'), checkpointPresent: stateFiles.includes('recovery-checkpoint.json'), finalReceipts: [] }, scopedLinkedWorktreeExercised: false };
  check('primary-recovery-journal-materialized', generationFiles.length >= 2 && blobFiles.length >= 1 && stateFiles.includes('side-effects/journal/head.json') && stateFiles.includes('recovery-checkpoint.json'), 'Real host materialized primary side-effect journal generations, blob(s), head and recovery checkpoint while executing the worker tools');
  let journalHead = null; let journalReceipts = [];
  try {
    journalHead = JSON.parse(readFileSync(join(auditDir, 'side-effects', 'journal', 'head.json'), 'utf8'));
    const generation = JSON.parse(readFileSync(join(auditDir, 'side-effects', 'journal', 'generations', String(journalHead.generation).padStart(20, '0') + '.json'), 'utf8'));
    journalReceipts = generation.journal?.receipts || [];
  } catch { /* absence is reported by the assertion below */ }
  const imageSummary = image => image ? { exists: Boolean(image.exists), sha256: image.sha256 ?? null, size: image.size ?? null } : null;
  evidence.recoveryJournal.primary.headGeneration = journalHead?.generation ?? null;
  evidence.recoveryJournal.primary.finalReceipts = journalReceipts.map(r => ({ note: r.note, operation: r.operation, target: r.target, status: r.status, preImage: imageSummary(r.preImage), postImage: imageSummary(r.postImage) }));
  const digest = text => createHash('sha256').update(text).digest('hex');
  const writeReceipt = journalReceipts.find(r => r.note === 'tool:write' && r.target === 'desktop-e2e-output.txt');
  const editReceipt = journalReceipts.find(r => r.note === 'tool:edit' && r.target === 'desktop-e2e-output.txt');
  check('primary-recovery-journal-committed-write-edit', Boolean(writeReceipt && editReceipt) && writeReceipt.operation === 'create' && writeReceipt.status === 'committed' && writeReceipt.preImage?.exists === false && writeReceipt.postImage?.sha256 === digest('desktop-e2e-created-by-worker') && writeReceipt.postImage?.size === 29 && editReceipt.operation === 'modify' && editReceipt.status === 'committed' && editReceipt.preImage?.sha256 === digest('desktop-e2e-created-by-worker') && editReceipt.postImage?.sha256 === digest(expected) && editReceipt.postImage?.size === expected.length, 'Real host journal recorded committed create (pre-image absent, 29-byte worker content) and committed modify (pre-image = worker bytes, post-image = 31-byte verified content) receipts with canonical tool names');
  evidence.recovery = { requested: false };
  await proveAuthenticatedV04AndRollback(ctx, page, state, target, expected, digest);
}


// Same-origin request from the packaged renderer. The host owns authentication;
// this harness never reads, forges or copies a credential into the request.
async function rendererApi(page, method, route, body) {
  const init = { method, headers: { accept: 'application/json' } };
  if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
  const response = await page.evaluate(async ({ route, init }) => {
    try {
      const res = await fetch(route, init);
      const text = await res.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* error text is not JSON */ }
      return { status: res.status, contentType: res.headers.get('content-type'), cacheControl: res.headers.get('cache-control'), text, parsed };
    } catch (error) { return { transportError: String(error) }; }
  }, { route, init });
  if (response.transportError) throw new Error('Renderer request transport failed for ' + route.split('?')[0] + ': ' + response.transportError);
  return response;
}

async function proveAuthenticatedV04AndRollback(ctx, page, state, target, expected, digest) {
  const teamId = 'desktop-e2e-team';
  const sessionId = state.captainSessionId;
  check('captured-captain-session-for-owner-routes', typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256, 'Persisted real team.json supplied the disposable captain session identifier');
  const base = '/plugins/dsh-agent-teams';
  const query = '?sessionId=' + encodeURIComponent(sessionId) + '&teamId=' + encodeURIComponent(teamId);
  const reads = [];
  const read = async (label, route) => {
    const response = await rendererApi(page, 'GET', route);
    const parsed = response.parsed || {};
    reads.push({ label, route, response, parsed });
    check('authenticated-read-' + label, response.status === 200 && response.contentType === 'application/json; charset=utf-8' && response.cacheControl === 'no-store', 'Real packaged renderer same-origin GET returned ' + response.status + ' with JSON/no-store for ' + label);
    return parsed;
  };
  const recoveryBefore = await read('recovery-snapshot', base + '/recovery' + query);
  const primaryScope = recoveryBefore.scope?.kind === 'primary' && recoveryBefore.scope?.worktreeId === null && resolve(recoveryBefore.scope?.root || '').toLowerCase() === resolve(ctx.workspace).toLowerCase();
  check('authenticated-recovery-snapshot-schema-and-primary-scope', recoveryBefore.schema === 'agent-teams-recovery-snapshot' && recoveryBefore.teamId === teamId && primaryScope && recoveryBefore.journal?.status === 'valid' && recoveryBefore.journal?.receiptCount === 2 && recoveryBefore.journal?.pendingReceiptIds?.length === 0 && recoveryBefore.receipts?.length === 2 && recoveryBefore.receipts.every(r => r.status === 'committed'), 'Authenticated real recovery snapshot is valid, primary-scoped to the disposable workspace, and reports two committed receipts with no pending ids');
  const control = await read('control-center', base + '/control-center' + query);
  const notificationTypes = new Set((control.notifications || []).map(n => n.type));
  check('authenticated-control-center-real-team-state', control.ok === true && Number.isInteger(control.revision) && Array.isArray(control.threads) && Array.isArray(control.instructions) && Array.isArray(control.notifications) && notificationTypes.has('approval_required') && notificationTypes.has('task_completed'), 'Owner control-center returned its observed aggregate with the real approval and completion notifications for this disposable team');
  const integration = await read('integration-queue', base + '/integration-queue' + query);
  check('authenticated-integration-queue-honest-inert-state', integration.enabled === false && Array.isArray(integration.items) && integration.items.length === 0 && Number.isFinite(integration.generatedAtMs), 'Owner integration-queue GET returned its real inert state (enabled=false, empty items); this is not evidence of an enabled queue workflow');
  const insights = await read('insights', base + '/insights' + query);
  check('authenticated-insights-schema-and-observed-outcome', insights.schema === 'agent-teams-insights-response' && insights.version === 1 && insights.teamId === teamId && insights.archived === false && insights.readOnly === true && insights.advisoryOnly === true && insights.report?.schema === 'agent-teams-insights' && insights.report?.summary?.outcomes?.completed === 1 && insights.report?.summary?.tasks?.completed === 1, 'Owner insights GET returned read-only advisory report scoped to this team, counting one completed run/task from the actual persisted team');
  const observability = await read('observability', base + '/observability' + query);
  check('authenticated-observability-schema-and-observed-capability-state', observability.schema === 'agent-teams-runtime-observability' && observability.version === 1 && observability.teamId === teamId && observability.status?.tracing?.enabled === false && observability.status?.budgets?.enabled === false && observability.traces?.enabled === false && observability.traces?.records?.length === 0 && observability.budget?.enabled === false, 'Owner observability overview returned its real runtime schema; optional tracing and budgets are disabled in this disposable profile and no trace/budget exercise is claimed');
  const audit = await read('security-audit-verify', base + '/security/audit/verify' + query);
  check('authenticated-security-audit-intact', audit.schema === 'agent-teams-security-audit-verification' && audit.version === 1 && audit.ok === true && audit.status === 'intact' && audit.algorithm === 'sha256' && audit.verification?.ok === true && audit.verification?.status === 'intact' && audit.verification?.records >= 24 && audit.verification?.chained === audit.verification?.records && audit.verification?.unchained === 0 && audit.verification?.issues?.length === 0, 'Owner audit verification read the real hash chain as intact with all retained records chained and no issues (workspace-wide chain, not team-isolated evidence)');
  const rawReadBodies = reads.map(r => r.response.text).join('\n');
  const actualKey = process.env.DEEPSEEK_API_KEY;
  const leaked = rawReadBodies.includes('sk-local-fixture-not-a-secret') || /Bearer\s+[A-Za-z0-9._-]{8,}/.test(rawReadBodies) || /\bsk-[A-Za-z0-9_-]{16,}/.test(rawReadBodies) || (actualKey && actualKey.length >= 8 && rawReadBodies.includes(actualKey));
  check('authenticated-reads-contain-no-credential-material', !leaked, 'Captured JSON bodies from all six GET routes contained no fixture key, bearer value, sk-style token or harness provider key');
  evidence.authenticatedReads = reads.map(({ label, route, response, parsed }) => ({ label, method: 'GET', path: route.replace(encodeURIComponent(sessionId), '<disposable-captain-session>'), status: response.status, contentType: response.contentType, cacheControl: response.cacheControl, schema: parsed.schema ?? null, body: parsed }));
  evidence.guiViewsObserved = { renderer: 'real packaged Desktop AgentTeams Team workspace sidebar (screenshots 01-03)', authenticatedRouteReadsAreNotGuiViews: true, v04FeaturePanelsExercised: false };

  const recoveryPath = base + '/recovery';
  const refusal = await rendererApi(page, 'POST', recoveryPath, { action: 'rollback', confirm: 'ROLLBACK_NOW', receiptIds: recoveryBefore.receipts.map(r => r.id), sessionId, teamId });
  const stillExpected = existsSync(target) && readFileSync(target, 'utf8') === expected;
  check('real-rollback-refuses-unrecognized-confirmation', refusal.status === 400 && refusal.contentType === 'application/json; charset=utf-8' && refusal.parsed?.code === 'confirmation_required' && stillExpected, 'Real owner-authenticated POST with unrecognized confirmation returned 400 confirmation_required; target bytes and committed receipts remained intact');
  const afterConfirmation = await rendererApi(page, 'GET', recoveryPath + query);
  check('confirmation-refusal-did-not-mutate-journal', afterConfirmation.status === 200 && afterConfirmation.parsed?.receipts?.every(r => r.status === 'committed') && existsSync(target), 'Snapshot after confirmation refusal still showed both receipts committed and the target present');

  const unknownId = '00000000-0000-4000-8000-000000000000';
  const unknown = await rendererApi(page, 'POST', recoveryPath, { action: 'rollback', confirm: 'ROLLBACK_FILE_EFFECTS', receiptIds: [unknownId], sessionId, teamId });
  check('real-rollback-refuses-unknown-receipt-without-side-effects', unknown.status === 404 && unknown.parsed?.schema === 'agent-teams-recovery-rollback-result' && unknown.parsed?.status === 'not_found' && unknown.parsed?.ok === false && unknown.parsed?.code === 'receipt_not_found' && unknown.parsed?.results?.length === 1 && unknown.parsed.results[0]?.receiptId === unknownId && unknown.parsed.results[0]?.status === 'refused' && unknown.parsed.results[0]?.changed === false && unknown.parsed.results[0]?.code === 'receipt_not_found' && existsSync(target) && readFileSync(target, 'utf8') === expected, 'Real owner-authenticated rollback for an unknown id returned 404 not_found and left the target bytes present; no requested real receipt was restored');
  const afterUnknown = await rendererApi(page, 'GET', recoveryPath + query);
  check('unknown-receipt-refusal-preserved-committed-journal', afterUnknown.status === 200 && afterUnknown.parsed?.receipts?.length === 2 && afterUnknown.parsed.receipts.every(r => r.status === 'committed' && r.restoreCount === 0), 'After unknown-receipt refusal both real receipts remained committed with restoreCount 0');
  evidence.recovery.guards = { unrecognizedConfirmation: refusal.parsed, unknownReceipt: unknown.parsed, journalUnchanged: true };

  const orderedIds = [...recoveryBefore.receipts].sort((a, b) => b.preparedAt - a.preparedAt || b.id.localeCompare(a.id)).map(r => r.id);
  const rollback = await rendererApi(page, 'POST', recoveryPath, { action: 'rollback', confirm: 'ROLLBACK_FILE_EFFECTS', receiptIds: orderedIds, sessionId, teamId });
  const restored = rollback.parsed || {};
  check('real-owner-rollback-completed-against-desktop-worker-journal', rollback.status === 200 && rollback.contentType === 'application/json; charset=utf-8' && rollback.cacheControl === 'no-store' && restored.schema === 'agent-teams-recovery-rollback-result' && restored.ok === true && restored.status === 'completed' && restored.scope?.kind === 'primary' && restored.results?.length === 2 && restored.results.every(r => r.status === 'restored' && r.changed === true) && orderedIds.every(id => restored.results.some(r => r.receiptId === id)), 'Explicitly confirmed owner-authenticated rollback restored both primary receipts newest-first through the installed runtime');
  const targetRemoved = !existsSync(target);
  check('real-file-restored-to-pre-write-state', targetRemoved && !existsSync(target), 'Before the worker tools.write the target did not exist; after rollback it is absent again (exact pre-write state)');
  const recoveryAfter = await rendererApi(page, 'GET', recoveryPath + query);
  const after = recoveryAfter.parsed || {};
  check('real-journal-receipts-became-rolled-back', recoveryAfter.status === 200 && after.journal?.status === 'valid' && after.journal?.pendingReceiptIds?.length === 0 && after.receipts?.length === 2 && after.receipts.every(r => r.status === 'rolled_back' && r.restoreCount === 1), 'Fresh owner-authenticated recovery snapshot reads both real receipts as rolled_back with restoreCount 1 and a valid journal');
  const afterState = JSON.parse(readFileSync(join(ctx.workspace, '.agent-teams', teamId, 'team.json'), 'utf8'));
  check('rollback-did-not-reopen-completed-task', JSON.stringify(afterState.tasks?.map(t => ({ id: t.id, status: t.status, attempt: t.attempt, assignee: t.assignee }))) === JSON.stringify(state.tasks?.map(t => ({ id: t.id, status: t.status, attempt: t.attempt, assignee: t.assignee }))), 'Rollback changed regular file bytes only; persisted task completion/attempt/assignee are unchanged');
  const statusAfter = run('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: ctx.workspace }).stdout.trim();
  evidence.gitAfterRollback = statusAfter.split('\n').filter(Boolean);
  evidence.recovery.rollback = { transport: 'real packaged renderer global fetch to same-origin authenticated owner route; host session, no copied or forged credential', mode: 'explicit POST confirmation, primary scope, no force', requestedNewestFirst: orderedIds.map(id => ({ id, note: recoveryBefore.receipts.find(r => r.id === id)?.note })), response: restored, fileAbsentAfterRollback: targetRemoved, gitAfterRollback: evidence.gitAfterRollback, taskStatesUnchanged: true };
  evidence.recovery.after = { schema: after.schema, generatedAt: after.generatedAt, teamId: after.teamId, scope: after.scope, journal: after.journal, receipts: after.receipts?.map(r => ({ id: r.id, note: r.note, operation: r.operation, target: r.target, status: r.status, restoreCount: r.restoreCount, preImage: r.preImage, postImage: r.postImage })) };
}
async function runLiveScenario(caps, upstreamBaseUrl, providerKey) {
  evidence.classification = 'real packaged Desktop renderer + real DSH Desktop host + opt-in billed live-provider smoke through a one-request loopback egress guard; no mocked model responses';
  evidence.limitations = [
    'This is an explicitly billed opt-in smoke. Only one eligible request (the harmless smoke prompt with tools available) is forwarded to the configured live provider. Background/title requests are refused locally and never forwarded or counted as a turn.',
    'It proves one real provider reply reached the packaged renderer and that the egress guard forwarded at most one request; it does not test team orchestration, model tool execution, actual invoice amounts, hardened sandbox, recovery or provider fallback.',
    'Four explicit operator ceilings are mandatory: --live-model deepseek-chat --live-turns 1 --live-max-output-tokens N --live-max-cost-usd X. The local rate table is a conservative planning bound, not a provider price quote. Only one model alias is in the table.',
    'The real API key exists only in the loopback guard closure. Desktop receives a loopback base URL and a fake placeholder key. The guard inserts the real credential only for the single validated upstream request and never writes it to disk, logs or evidence.',
    'Ceilings are checked before reading the provider credential or launching Desktop. Cost uses outbound UTF-8 bytes as an upper bound on text input tokens plus the explicit output ceiling; a request exceeding the bound is refused locally and consumes the one attempt without being forwarded. The upstream timeout never retries.',
    'Only a disposable DSH_HOME/profile/workspace is used. This billed branch is shipped unexecuted in this verification because no real provider credential is present; never infer real-provider success or billing from the deterministic team scenario.',
  ];
  evidence.liveCeilings = describeLiveCeilings(caps);
  evidence.providerKeyInjectedIntoDesktop = false;
  check('packaged-desktop-executable-present', existsSync(appExe), appExe);
  if (process.platform !== 'win32') throw new Error('This harness currently targets the packaged Windows DSH Desktop app.');
  const root = mkdtempSync(join(tmpdir(), 'agentteams-desktop-live-'));
  evidence.disposableRoot = root;
  let ctx, debugPort, desktop, guard;
  try {
    debugPort = await freePort(); evidence.host.debugPort = debugPort;
    guard = createLiveGuardProxy({ apiKey: providerKey, upstreamBaseUrl, caps });
    const guardPort = await guard.listen(0);
    evidence.host.modelEndpoint = 'http://127.0.0.1:' + guardPort + '/anthropic';
    evidence.upstreamOrigin = guard.snapshot().upstream;
    evidence.realProviderUsed = true;
    ctx = await provision(root); evidence.disposableRoot = root;
    desktop = await launchDesktop(ctx, guardPort, debugPort); ctx.pid = desktop.pid; evidence.host.pid = desktop.pid;
    const { browser, page } = await connectApp(debugPort); ctx.browser = browser; ctx.page = page;
    await waitFor('real renderer composer', async () => await page.locator('[role=textbox]').count() > 0, 25000, 400);
    await page.waitForTimeout(900);
    const choose = page.getByRole('button', { name: 'Choose workspace', exact: true });
    if (await choose.count()) { await page.keyboard.press('Escape').catch(() => {}); if (await choose.count()) { await choose.click(); await page.getByRole('menuitem', { name: 't14-fixture-workspace', exact: true }).click(); await page.waitForTimeout(2000); } }
    const initialText = await page.locator('body').innerText();
    check('disposable-workspace-visible', initialText.includes('t14-fixture-workspace'), 'Disposable registered workspace appears in the real Desktop before the billed prompt');
    const token = LIVE_SMOKE_TOKEN;
    const box = page.locator('[role=textbox]').first();
    await box.click(); await page.keyboard.press('Control+A'); await page.keyboard.type(LIVE_SMOKE_PROMPT, { delay: 1 }); await page.waitForTimeout(300); await page.keyboard.press('Enter');
    note('billed-provider-opt-in', 'All explicit ceilings passed. Desktop received only a loopback guard endpoint and a placeholder key; the guard allows only one eligible upstream request.');
    await waitFor('real provider reply echoed smoke token in renderer', async () => { const t = await page.locator('body').innerText(); return t.split(token).length - 1 >= 2 ? t : null; }, 120000, 1000);
    await page.waitForTimeout(1800);
    const rendered = await page.locator('body').innerText();
    const occurrences = rendered.split(token).length - 1;
    const snapshot = guard.snapshot();
    evidence.live = { optInFlag: true, realProviderReplyObserved: true, tokenOccurrencesInRenderer: occurrences, noTeamToolsRequested: true, credentialIsolation: { desktopApiKeyWasPlaceholder: true, realKeyHeldOnlyByLoopbackGuard: true, credentialWrittenToEvidence: false, upstreamUrlValidated: true }, guard: snapshot };
    check('live-provider-reply-reached-real-renderer', occurrences >= 2, 'The renderer contained the prompt token plus at least one model reply token (' + occurrences + ' occurrences)');
    check('exactly-one-live-turn-forwarded', snapshot.forwardedCount === 1 && snapshot.attempted === true && snapshot.events.filter(e => e.kind === 'forwarded').length === 1, 'The egress guard forwarded exactly one validated request; subsequent eligible attempts are refused without an upstream retry');
    check('live-upstream-response-completed', snapshot.upstreamStatus === 200 && snapshot.upstreamResponsesFinished === 1, 'The one forwarded request completed a real upstream response; no retry was attempted');
    check('guarded-request-used-explicit-output-and-cost-ceilings', snapshot.caps.maxTurns === 1 && snapshot.caps.maxOutputTokens === caps.maxOutputTokens && snapshot.caps.maxCostUsd === describeLiveCeilings(caps).maxCostUsd && snapshot.events.some(e => e.kind === 'forwarded' && e.bound && e.bound.totalWorstMicroUsd <= caps.maxCostMicroUsd), 'The forwarded request was rebuilt with the explicit output cap and its worst-case bound was within the explicit cost ceiling');
    await screenshot(page, outDir, 'live-provider-reply.png');
    evidence.result = 'passed'; evidence.finishedAt = new Date().toISOString();
  } catch (error) {
    evidence.result = 'failed'; evidence.failure = sanitize(error.stack || error.message); evidence.finishedAt = new Date().toISOString();
    if (guard) evidence.live = { ...(evidence.live || {}), optInFlag: true, guard: guard.snapshot() };
    if (outDir) { try { await screenshot(ctx?.page, outDir, 'failure-renderer.png'); } catch {} }
    process.exitCode = 1;
  } finally {
    if (ctx?.browser) await ctx.browser.close().catch(() => {});
    if (ctx?.pid) { spawnSync('taskkill', ['/PID', String(ctx.pid), '/T', '/F'], { stdio: 'ignore' }); await sleep(900); }
    if (guard) { if (!evidence.live) evidence.live = { optInFlag: true }; evidence.live.guard = guard.snapshot(); await guard.close().catch(() => {}); }
    writeEvidence();
    if (ctx && !keep) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); evidence.cleanup = { disposableRootRemoved: !existsSync(root) }; writeEvidence(); } catch (e) { evidence.cleanup = { disposableRootRemoved: false, error: sanitize(e.message) }; writeEvidence(); } }
    else if (ctx) { evidence.cleanup = { disposableRootRetained: true }; writeEvidence(); }
  }
  console.log(JSON.stringify({ result: evidence.result, realProviderUsed: evidence.realProviderUsed, liveCeilings: evidence.liveCeilings, assertions: evidence.assertions, evidence: outDir || null, cleanup: evidence.cleanup, failure: evidence.failure ? evidence.failure.split('\n')[0] : undefined }, null, 2));
}

async function main() {
  if (scenario === 'live') {
    if (!flag('allow-billed-live-provider')) { evidence.result = 'skipped'; evidence.skipReason = 'Live-provider smoke is opt-in: pass --allow-billed-live-provider; a real provider key is never read implicitly by fixture runs.'; evidence.finishedAt = new Date().toISOString(); if (outDir) writeEvidence(); console.log(JSON.stringify(evidence, null, 2)); return; }
    let caps, upstreamBaseUrl;
    try {
      // Deliberately BEFORE process.env.DEEPSEEK_API_KEY is read: reject absent, unknown, or contradictory ceilings first.
      caps = resolveLiveCeilings({ model: option('live-model'), maxTurns: option('live-turns'), maxOutputTokens: option('live-max-output-tokens'), maxCostUsd: option('live-max-cost-usd') });
      upstreamBaseUrl = normalizeLiveUpstreamBaseUrl(process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic');
    } catch (error) {
      evidence.result = 'refused'; evidence.realProviderUsed = false; evidence.refusal = { code: error.code || 'live_configuration_rejected', reason: error.message }; evidence.finishedAt = new Date().toISOString();
      if (outDir) writeEvidence(); console.log(JSON.stringify({ result: evidence.result, realProviderUsed: false, refusal: evidence.refusal, evidence: outDir || null }, null, 2)); process.exitCode = 1; return;
    }
    const providerKey = process.env.DEEPSEEK_API_KEY; armProviderRedaction(providerKey);
    if (!providerKey) { evidence.result = 'skipped'; evidence.skipReason = 'Ceilings were valid, but no DEEPSEEK_API_KEY is present in the harness environment; live-provider smoke was not launched and no provider request was sent.'; evidence.realProviderUsed = false; evidence.liveCeilings = describeLiveCeilings(caps); evidence.finishedAt = new Date().toISOString(); if (outDir) writeEvidence(); console.log(JSON.stringify(evidence, null, 2)); return; }
    await runLiveScenario(caps, upstreamBaseUrl, providerKey); return;
  }
  if (scenario !== 'team') throw new Error('Unknown scenario ' + scenario + ' (supported: team, live)');
  check('packaged-desktop-executable-present', existsSync(appExe), appExe);
  if (process.platform !== 'win32') throw new Error('This harness currently targets the packaged Windows DSH Desktop app.');
  const root = mkdtempSync(join(tmpdir(), 'agentteams-desktop-e2e-'));
  evidence.disposableRoot = root;
  let ctx, debugPort, modelPort, fixtureProcess, desktop, browser;
  try {
    debugPort = await freePort(); modelPort = await freePort();
    evidence.host.debugPort = debugPort; evidence.host.loopbackFixturePort = modelPort;
    ctx = await provision(root); evidence.disposableRoot = root;
    fixtureProcess = spawn(process.execPath, [join(REPO, 'scripts/fixtures/agentteams-desktop-e2e-fixture.mjs'), String(modelPort), ctx.logs], { env: { ...scrubbedEnv(), AGENTTEAMS_E2E_LOG_DIR: ctx.logs, AGENTTEAMS_E2E_FIRST_WORKER_DELAY_MS: '5000' }, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    await waitFor('loopback model fixture listener', async () => { const r = await fetch('http://127.0.0.1:' + modelPort + '/'); return r.status === 404; }, 12000, 250);
    desktop = await launchDesktop(ctx, modelPort, debugPort); ctx.pid = desktop.pid; evidence.host.pid = desktop.pid;
    await runTeam(ctx, modelPort, debugPort);
    evidence.result = 'passed'; evidence.finishedAt = new Date().toISOString();
  } catch (error) {
    evidence.result = 'failed'; evidence.failure = sanitize(error.stack || error.message); evidence.finishedAt = new Date().toISOString();
    if (outDir) { try { await screenshot(ctx?.page, outDir, 'failure-renderer.png'); } catch {} if (ctx?.logs && existsSync(join(ctx.logs, 'model-trace.jsonl'))) evidence.modelExchanges = traceEntries(ctx).filter(e => e.kind === 'request').map(e => ({ at: e.at, actor: e.actor, messageCount: e.messageCount, results: (e.results || []).map(r => ({ isError: r.isError, excerpt: sanitize(r.excerpt).slice(0, 700) })) })); }
    process.exitCode = 1;
  } finally {
    if (ctx?.browser) await ctx.browser.close().catch(() => {});
    if (ctx?.pid) { spawnSync('taskkill', ['/PID', String(ctx.pid), '/T', '/F'], { stdio: 'ignore' }); await sleep(900); }
    if (fixtureProcess && fixtureProcess.pid) { try { fixtureProcess.kill(); } catch {} }
    writeEvidence();
    if (ctx && !keep) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); evidence.cleanup = { disposableRootRemoved: !existsSync(root) }; writeEvidence(); } catch (e) { evidence.cleanup = { disposableRootRemoved: false, error: sanitize(e.message) }; writeEvidence(); } }
    else if (ctx) { evidence.cleanup = { disposableRootRetained: true }; writeEvidence(); }
  }
  console.log(JSON.stringify({ result: evidence.result, assertions: evidence.assertions, evidence: outDir || null, disposableRoot: evidence.disposableRoot, cleanup: evidence.cleanup, failure: evidence.failure ? evidence.failure.split('\n')[0] : undefined }, null, 2));
}
main().catch(error => { evidence.result = 'failed'; evidence.failure = sanitize(error.stack || error.message); evidence.finishedAt = new Date().toISOString(); writeEvidence(); console.error(error.stack || error); process.exitCode = 1; });