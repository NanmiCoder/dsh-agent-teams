// Deterministic regression tests for the Desktop E2E model test double and live guards.
// These tests never launch Desktop or bill a provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'agentteams-desktop-e2e-fixture.mjs');
const HARNESS = join(HERE, 'desktop-e2e.mjs');
const REPO = resolve(HERE, '..');
const ATTEMPT = '8e386909-73ed-42e7-9e27-2d5172896868';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() { return await new Promise((resolvePort, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolvePort(port)); }); }); }
async function withFixture(fn) {
  const port = await freePort(); const logDir = mkdtempSync(join(tmpdir(), 'agentteams-fixture-test-'));
  const child = spawn(process.execPath, [FIXTURE, String(port), logDir], { env: { ...process.env, AGENTTEAMS_E2E_FIRST_WORKER_DELAY_MS: '0' }, stdio: 'ignore', windowsHide: true });
  try {
    let ready = false; for (let i = 0; i < 80 && !ready; i++) { try { ready = (await fetch('http://127.0.0.1:' + port + '/')).status === 404; } catch { await sleep(50); } }
    assert.equal(ready, true, 'fixture listener started'); await fn({ port, logDir });
  } finally { child.kill(); await sleep(150); rmSync(logDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}
async function anthropic(port, body) {
  const response = await fetch('http://127.0.0.1:' + port + '/anthropic/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-flash', stream: true, ...body }) });
  assert.equal(response.status, 200); const raw = await response.text(); let text = ''; let tool = null;
  for (const line of raw.split('\n')) { if (!line.startsWith('data: ')) continue; const event = JSON.parse(line.slice(6));
    if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') tool = { name: event.content_block.name, input: {} };
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') text += event.delta.text;
    if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') Object.assign(tool.input, JSON.parse(event.delta.partial_json)); }
  assert.ok(tool || text, 'fixture emitted a tool call or final text'); return { text, tool };
}
function workerThread() {
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'AgentTeams automatic task assignment from the shared task list.\nAttempt: 1\nAttempt id: ' + ATTEMPT + '\nCall agent_teams_claim_task for t1.' }] }]; let calls = 0;
  return { messages, async next(port, receipt, isError = false) {
    if (receipt !== undefined) { const toolUse = messages.at(-1).content[0]; assert.equal(toolUse.type, 'tool_use'); messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: [{ type: 'text', text: receipt }], ...(isError ? { is_error: true } : {}) }] }); }
    const reply = await anthropic(port, { tools: [{ name: 'run_code', description: 'fixture schema', input_schema: { type: 'object' } }], messages });
    if (reply.tool) { calls += 1; messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_local_' + calls + '_0', name: reply.tool.name, input: reply.tool.input }] }); } return reply;
  } };
}
function trace(logDir) { return readFileSync(join(logDir, 'model-trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(entry => entry.method === 'POST'); }
test('fixture follows real worker write, edit, read, claim, in_progress, completed protocol without looping', async () => {
  await withFixture(async ({ port, logDir }) => { const t = workerThread(); const seen = []; let r;
    r = await t.next(port); assert.equal(r.tool.name, 'run_code'); assert.match(r.tool.input.code, /await tools\.write\(\{ file_path: 'desktop-e2e-output\.txt', content: 'desktop-e2e-created-by-worker' \}\)/); seen.push(r.tool.input.description);
    r = await t.next(port, '<path>desktop-e2e-output.txt</path>\n<content>\nCreated file\n</content>'); assert.match(r.tool.input.code, /await tools\.edit\(\{ file_path: 'desktop-e2e-output\.txt', old_string: 'worker', new_string: 'verified' \}\)/); seen.push(r.tool.input.description);
    r = await t.next(port, 'The file desktop-e2e-output.txt has been updated successfully.'); assert.match(r.tool.input.code, /await tools\.read\(\{ file_path: 'desktop-e2e-output\.txt' \}\)/); seen.push(r.tool.input.description);
    r = await t.next(port, '<content>\n1: desktop-e2e-created-by-verified\n</content>'); assert.match(r.tool.input.code, /await tools\.agent_teams_claim_task\(\{ task_id: 't1' \}\)/); seen.push(r.tool.input.description);
    r = await t.next(port, 'Task t1 claimed by coder (attempt 1, attempt_id ' + ATTEMPT + ', status claimed).'); assert.match(r.tool.input.code, /agent_teams_update_task\(\{ task_id: 't1', attempt_id: '8e386909-73ed-42e7-9e27-2d5172896868', status: 'in_progress'/); seen.push(r.tool.input.description);
    r = await t.next(port, 'Task t1 attempt 1 → in_progress'); assert.match(r.tool.input.code, /status: 'completed'/); assert.match(r.tool.input.code, /desktop-e2e-created-by-verified/); assert.match(r.tool.input.code, /acceptanceResults:/); seen.push(r.tool.input.description);
    r = await t.next(port, 'Task t1 attempt 1 → completed'); assert.equal(r.tool, null); assert.match(r.text, /Fixture worker complete/); assert.equal(seen.length, 6);
    const requests = trace(logDir); assert.equal(requests.length, 7); assert.ok(requests.every(x => x.actor === 'worker:coder')); assert.deepEqual(requests.map(x => x.results?.length || 0), [0,1,1,1,1,1,1]);
  });
});
test('fixture stops immediately on a real host tool error and never retries denied mutation', async () => {
  await withFixture(async ({ port, logDir }) => { const t = workerThread(); let r;
    r = await t.next(port); assert.match(r.tool.input.code, /tools\.write/);
    r = await t.next(port, 'ToolCallError: File-effect journaling could not record the pre-image: managed tool arguments must be an object', true); assert.equal(r.tool, null); assert.match(r.text, /^Fixture worker stopped on a real host tool error:/); assert.doesNotMatch(r.text, /Fixture worker complete/);
    assert.equal(trace(logDir).length, 2, 'denial produces a stop response, not a retry storm');
  });
});
test('fixture routes title and captain requests without counting them as worker requests', async () => {
  await withFixture(async ({ port, logDir }) => {
    const title = await anthropic(port, { tools: [], messages: [{ role: 'user', content: 'Create a concise title' }] }); assert.equal(title.tool, null); assert.match(title.text, /Local fixture title/);
    const captain = await anthropic(port, { tools: [{ name: 'run_code', description: 'schema', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: 'AGENTTEAMS_REAL_E2E_TEAM stage a disposable team for explicit approval.' }] }); assert.equal(captain.tool.name, 'run_code'); assert.match(captain.tool.input.code, /tools\.agent_teams_create/); assert.match(captain.tool.input.code, /approval: 'required'/);
    assert.deepEqual(trace(logDir).map(x => x.actor), ['title', 'captain']);
  });
});
test('live-provider smoke refuses to run without explicit opt-in or hard ceilings and never marks itself passed', () => {
  const env = { ...process.env }; delete env.DEEPSEEK_API_KEY;
  let r = spawnSync(process.execPath, [HARNESS, '--scenario', 'live'], { cwd: REPO, env, encoding: 'utf8', timeout: 15000 }); assert.equal(r.status, 0, r.stderr); let e = JSON.parse(r.stdout); assert.equal(e.result, 'skipped'); assert.equal(e.realProviderUsed, false); assert.match(e.skipReason, /opt-in/);
  // Opt-in alone is insufficient: ceilings are validated before the key lookup, even when no key exists.
  r = spawnSync(process.execPath, [HARNESS, '--scenario', 'live', '--allow-billed-live-provider'], { cwd: REPO, env, encoding: 'utf8', timeout: 15000 }); assert.equal(r.status, 1); e = JSON.parse(r.stdout); assert.equal(e.result, 'refused'); assert.equal(e.realProviderUsed, false); assert.equal(e.refusal.code, 'live_ceiling_rejected'); assert.match(e.refusal.reason, /model must be explicit/);
  // With all four valid ceilings but no credential, skip honestly without launching or pretending a turn happened.
  r = spawnSync(process.execPath, [HARNESS, '--scenario', 'live', '--allow-billed-live-provider', '--live-model', 'deepseek-chat', '--live-turns', '1', '--live-max-output-tokens', '64', '--live-max-cost-usd', '1.00'], { cwd: REPO, env, encoding: 'utf8', timeout: 15000 }); assert.equal(r.status, 0, r.stderr); e = JSON.parse(r.stdout); assert.equal(e.result, 'skipped'); assert.equal(e.realProviderUsed, false); assert.match(e.skipReason, /no DEEPSEEK_API_KEY/); assert.equal(e.liveCeilings.maxTurns, 1); assert.equal(e.liveCeilings.maxOutputTokens, 64);
});
