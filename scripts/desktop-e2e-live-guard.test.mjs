// Deterministic tests for the opt-in live ceilings and loopback egress guard.
// No real provider is contacted, Desktop is never launched, and no real key is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVE_MODEL_RATES, LIVE_SMOKE_TOKEN, LIVE_SMOKE_PROMPT, LiveCeilingError, resolveLiveCeilings, describeLiveCeilings, normalizeLiveUpstreamBaseUrl, prepareGuardedLiveRequest, createLiveGuardProxy } from './desktop-e2e-live-guard.mjs';
const HERE = fileURLToPath(new URL('.', import.meta.url));
const HARNESS = join(HERE, 'desktop-e2e.mjs');
const REPO = resolve(HERE, '..');
const SENTINEL = 'sk-test-sentinel-never-send-to-any-provider';
const VALID = Object.freeze({ model: 'deepseek-chat', maxTurns: '1', maxOutputTokens: '64', maxCostUsd: '1.00' });
const caps = () => resolveLiveCeilings(VALID);
const mainRequest = () => ({ model: 'deepseek-flash', stream: true, max_tokens: 999999, thinking: { type: 'enabled', budget_tokens: 999999 }, output_config: { format: 'unbounded' }, dsh_plugin_packages: ['internal'], tools: [{ name: 'run_code', description: 'fixture', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: [{ type: 'text', text: LIVE_SMOKE_PROMPT }] }] });
const SSE = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fake_upstream","role":"assistant","content":[]}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"' + LIVE_SMOKE_TOKEN + '"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
async function listen(server) { await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen); }); return server.address().port; }
async function closeServer(server) { if (!server?.listening) return; await new Promise(resolveClose => { server.close(() => resolveClose()); server.closeAllConnections?.(); }); }
async function post(port, body) { return await fetch('http://127.0.0.1:' + port + '/anthropic/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }

test('only explicit named model, exactly one turn, bounded output and a sufficient positive USD ceiling are accepted', () => {
  const parsed = caps();
  assert.equal(Object.isFrozen(parsed), true);
  assert.deepEqual(describeLiveCeilings(parsed), { model: 'deepseek-chat', maxTurns: 1, maxOutputTokens: 64, maxCostUsd: '$1.000000', inputUsdPerMillionTokens: 3, outputUsdPerMillionTokens: 12, rateBasis: LIVE_MODEL_RATES['deepseek-chat'].basis });
  assert.equal(parsed.maxCostMicroUsd, 1_000_000);
  const outputOnly = resolveLiveCeilings({ ...VALID, maxCostUsd: '0.000768' }); // 64 * $12/M = $0.000768 exactly
  assert.equal(outputOnly.maxCostMicroUsd, 768);
  const invalid = [
    [{ ...VALID, model: undefined }, /model must be explicit/], [{ ...VALID, model: '' }, /model must be explicit/], [{ ...VALID, model: ' deepseek-chat ' }, /model must be explicit/], [{ ...VALID, model: 'deepseek-flash' }, /unknown model\/rate/], [{ ...VALID, model: 'constructor' }, /unknown model\/rate/],
    [{ ...VALID, maxTurns: undefined }, /maxTurns must be an explicit/], [{ ...VALID, maxTurns: '0' }, /maxTurns must be an explicit/], [{ ...VALID, maxTurns: '2' }, /exactly 1/], [{ ...VALID, maxTurns: '01' }, /maxTurns must be an explicit/], [{ ...VALID, maxTurns: '1.0' }, /maxTurns must be an explicit/],
    [{ ...VALID, maxOutputTokens: undefined }, /maxOutputTokens must be an explicit/], [{ ...VALID, maxOutputTokens: '0' }, /maxOutputTokens must be an explicit/], [{ ...VALID, maxOutputTokens: '-1' }, /maxOutputTokens must be an explicit/], [{ ...VALID, maxOutputTokens: '1.5' }, /maxOutputTokens must be an explicit/], [{ ...VALID, maxOutputTokens: '1e2' }, /maxOutputTokens must be an explicit/], [{ ...VALID, maxOutputTokens: '8193' }, /exceeds the known table bound of 8192/],
    [{ ...VALID, maxCostUsd: undefined }, /maxCostUsd must be an explicit positive/], [{ ...VALID, maxCostUsd: '0' }, /maxCostUsd must be greater than zero/], [{ ...VALID, maxCostUsd: '0.00' }, /maxCostUsd must be greater than zero/], [{ ...VALID, maxCostUsd: '-1' }, /maxCostUsd must be an explicit positive/], [{ ...VALID, maxCostUsd: '.5' }, /maxCostUsd must be an explicit positive/], [{ ...VALID, maxCostUsd: '1e2' }, /maxCostUsd must be an explicit positive/], [{ ...VALID, maxCostUsd: '1.0000001' }, /maxCostUsd must be an explicit positive/], [{ ...VALID, maxCostUsd: '0.000767' }, /below the worst-case output cost alone/],
  ];
  for (const [input, pattern] of invalid) assert.throws(() => resolveLiveCeilings(input), error => error instanceof LiveCeilingError && error.code === 'live_ceiling_rejected' && pattern.test(error.message), JSON.stringify(input));
});

test('upstream URL validation rejects embedded credentials, query strings and plain remote HTTP', () => {
  assert.equal(normalizeLiveUpstreamBaseUrl('https://api.deepseek.com/anthropic/'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeLiveUpstreamBaseUrl('http://127.0.0.1:1234/anthropic'), 'http://127.0.0.1:1234/anthropic');
  for (const raw of ['https://user:' + SENTINEL + '@api.example.test/anthropic', 'https://api.example.test/anthropic?key=x', 'https://api.example.test/anthropic#frag', 'http://api.example.test/anthropic', '', 'not-a-url']) assert.throws(() => normalizeLiveUpstreamBaseUrl(raw), error => error.code === 'live_ceiling_rejected' && !error.message.includes(SENTINEL));
});

test('request rebuild clamps output, strips unbounded reasoning fields, and refuses unsupported or over-budget requests', () => {
  const request = mainRequest(); const c = caps();
  const prepared = prepareGuardedLiveRequest(request, c); assert.equal(prepared.ok, true); const sent = JSON.parse(prepared.serialized);
  assert.equal(sent.model, 'deepseek-chat'); assert.equal(sent.max_tokens, 64); assert.equal(sent.stream, true); assert.deepEqual(sent.messages, request.messages); assert.deepEqual(sent.tools, request.tools);
  for (const key of ['thinking', 'output_config', 'dsh_plugin_packages']) assert.equal(Object.hasOwn(sent, key), false);
  assert.equal(prepared.bound.inputTokenUpperBound, Buffer.byteLength(prepared.serialized, 'utf8')); assert.equal(prepared.bound.maxOutputTokens, 64); assert.equal(prepared.bound.outputWorstMicroUsd, 768); assert.equal(prepared.bound.totalWorstMicroUsd, prepared.bound.inputWorstMicroUsd + 768); assert.ok(prepared.bound.totalWorstMicroUsd <= c.maxCostMicroUsd);
  assert.equal(request.max_tokens, 999999, 'the caller object is not mutated'); assert.equal(request.thinking.budget_tokens, 999999);
  const unsupported = prepareGuardedLiveRequest({ ...mainRequest(), n: 10 }, c); assert.equal(unsupported.ok, false); assert.equal(unsupported.status, 400); assert.equal(unsupported.code, 'live_request_unsupported_field');
  assert.equal(prepareGuardedLiveRequest({ ...mainRequest(), stream: false }, c).code, 'live_request_not_streaming');
  assert.equal(prepareGuardedLiveRequest({ ...mainRequest(), tools: 'not-an-array' }, c).code, 'live_request_invalid');
  const tight = resolveLiveCeilings({ ...VALID, maxCostUsd: '0.000768' }); const over = prepareGuardedLiveRequest(mainRequest(), tight); assert.equal(over.ok, false); assert.equal(over.status, 402); assert.equal(over.code, 'live_cost_ceiling_exceeded'); assert.ok(over.bound.totalWorstMicroUsd > tight.maxCostMicroUsd);
  const huge = prepareGuardedLiveRequest({ ...mainRequest(), system: 'x'.repeat(400000) }, c); assert.equal(huge.ok, false); assert.equal(huge.code, 'live_cost_ceiling_exceeded'); assert.ok(huge.bound.inputWorstMicroUsd > 1_000_000);
});

test('loopback guard forwards exactly one bounded request, keeps the key out of Desktop/logs, and refuses title calls and retries locally', async () => {
  const upstreamRequests = [];
  const upstream = http.createServer(async (req, res) => { const chunks = []; for await (const c of req) chunks.push(c); upstreamRequests.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'set-cookie': 'should-not-pass=1' }); res.end(SSE); });
  const upstreamPort = await listen(upstream); let guard;
  try {
    guard = createLiveGuardProxy({ apiKey: SENTINEL, upstreamBaseUrl: 'http://127.0.0.1:' + upstreamPort + '/anthropic', caps: caps() }); const port = await guard.listen(0);
    let response = await post(port, { ...mainRequest(), tools: [], messages: [{ role: 'user', content: 'Create a concise title, ' + LIVE_SMOKE_PROMPT }] }); assert.equal(response.status, 400); assert.equal((await response.json()).error.type, 'live_turn_not_allowed');
    response = await post(port, { ...mainRequest(), messages: [{ role: 'user', content: 'Create a concise title for the conversation' }] }); assert.equal(response.status, 400); assert.equal(upstreamRequests.length, 0); assert.equal(guard.snapshot().forwardedCount, 0, 'title/background traffic does not consume the guarded turn');
    response = await post(port, mainRequest()); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8'); assert.equal(response.headers.get('cache-control'), 'no-store'); assert.equal(response.headers.get('set-cookie'), null); assert.equal(await response.text(), SSE);
    assert.equal(upstreamRequests.length, 1); const outbound = upstreamRequests[0]; assert.equal(outbound.url, '/anthropic/v1/messages'); assert.equal(outbound.headers.authorization, 'Bearer ' + SENTINEL); assert.equal(outbound.headers['x-api-key'], SENTINEL); assert.equal(outbound.headers.accept, 'text/event-stream'); assert.equal(outbound.body.model, 'deepseek-chat'); assert.equal(outbound.body.max_tokens, 64); assert.equal(outbound.body.stream, true); assert.equal(Object.hasOwn(outbound.body, 'thinking'), false); assert.equal(Object.hasOwn(outbound.body, 'output_config'), false); assert.equal(Object.hasOwn(outbound.body, 'dsh_plugin_packages'), false);
    let snapshot = guard.snapshot(); assert.equal(snapshot.forwardedCount, 1); assert.equal(snapshot.attempted, true); assert.equal(snapshot.refusedCount, 2); assert.equal(snapshot.upstreamStatus, 200); assert.equal(snapshot.upstreamResponsesFinished, 1); assert.equal(snapshot.caps.maxTurns, 1); assert.equal(snapshot.events.filter(e => e.kind === 'forwarded').length, 1); assert.ok(snapshot.events.find(e => e.kind === 'forwarded').bound.totalWorstMicroUsd <= caps().maxCostMicroUsd); assert.equal(JSON.stringify(snapshot).includes(SENTINEL), false, 'guard metadata never includes the provider key');
    response = await post(port, mainRequest()); assert.equal(response.status, 429); assert.equal((await response.json()).error.type, 'live_turn_ceiling_exhausted'); assert.equal(upstreamRequests.length, 1); snapshot = guard.snapshot(); assert.equal(snapshot.forwardedCount, 1); assert.equal(snapshot.refusedCount, 3); assert.equal(snapshot.attempted, true);
  } finally { await guard?.close(); await closeServer(upstream); }
});

test('guard refuses an over-budget eligible request before forwarding and spends the attempt permanently', async () => {
  const upstreamRequests = [];
  const upstream = http.createServer(async (req, res) => { for await (const c of req) { /* drain only */ } upstreamRequests.push(1); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(SSE); });
  const upstreamPort = await listen(upstream); let guard;
  try {
    const tight = resolveLiveCeilings({ ...VALID, maxCostUsd: '0.000768' }); // leaves zero room for input bytes
    guard = createLiveGuardProxy({ apiKey: SENTINEL, upstreamBaseUrl: 'http://127.0.0.1:' + upstreamPort + '/anthropic', caps: tight }); const port = await guard.listen(0);
    let response = await post(port, mainRequest()); assert.equal(response.status, 402); const refusal = await response.json(); assert.equal(refusal.error.type, 'live_cost_ceiling_exceeded'); assert.match(refusal.error.message, /exceeds max cost/); assert.equal(upstreamRequests.length, 0, 'over-budget request never reached upstream'); let snapshot = guard.snapshot(); assert.equal(snapshot.forwardedCount, 0); assert.equal(snapshot.attempted, true); assert.equal(snapshot.refusedCount, 1); assert.equal(snapshot.events.find(e => e.kind === 'refused').bound.totalWorstMicroUsd > tight.maxCostMicroUsd, true); assert.equal(JSON.stringify(snapshot).includes(SENTINEL), false);
    response = await post(port, mainRequest()); assert.equal(response.status, 429); assert.equal(upstreamRequests.length, 0); snapshot = guard.snapshot(); assert.equal(snapshot.forwardedCount, 0); assert.equal(snapshot.attempted, true);
  } finally { await guard?.close(); await closeServer(upstream); }
});

test('an upstream transport failure is returned once and never retried by the guard', async () => {
  let attempts = 0; const upstream = http.createServer((req, res) => { attempts += 1; req.socket.destroy(); }); const upstreamPort = await listen(upstream); let guard;
  try {
    guard = createLiveGuardProxy({ apiKey: SENTINEL, upstreamBaseUrl: 'http://127.0.0.1:' + upstreamPort + '/anthropic', caps: caps() }); const port = await guard.listen(0);
    let response = await post(port, mainRequest()); assert.equal(response.status, 502); const failure = await response.json(); assert.equal(failure.error.type, 'live_upstream_error'); assert.match(failure.error.message, /no retry/);
    response = await post(port, mainRequest()); assert.equal(response.status, 429); assert.equal(attempts, 1, 'upstream saw one connection attempt only'); const snapshot = guard.snapshot(); assert.equal(snapshot.forwardedCount, 1); assert.equal(snapshot.attempted, true); assert.ok(snapshot.events.some(e => e.kind === 'upstream-error')); assert.equal(JSON.stringify(snapshot).includes(SENTINEL), false);
  } finally { await guard?.close(); await closeServer(upstream); }
});

test('CLI refuses every missing or invalid hard ceiling before launch, with a present sentinel credential absent from output or temp state', () => {
  const cases = [
    [[], /model must be explicit/],
    [['--live-model', 'deepseek-flash', '--live-turns', '1', '--live-max-output-tokens', '64', '--live-max-cost-usd', '1.00'], /unknown model\/rate/],
    [['--live-model', 'deepseek-chat', '--live-turns', '2', '--live-max-output-tokens', '64', '--live-max-cost-usd', '1.00'], /exactly 1/],
    [['--live-model', 'deepseek-chat', '--live-turns', '1', '--live-max-output-tokens', '0', '--live-max-cost-usd', '1.00'], /maxOutputTokens must be an explicit/],
    [['--live-model', 'deepseek-chat', '--live-turns', '1', '--live-max-output-tokens', '9000', '--live-max-cost-usd', '1.00'], /exceeds the known table bound/],
    [['--live-model', 'deepseek-chat', '--live-turns', '1', '--live-max-output-tokens', '64'], /maxCostUsd must be an explicit/],
    [['--live-model', 'deepseek-chat', '--live-turns', '1', '--live-max-output-tokens', '64', '--live-max-cost-usd', '0'], /greater than zero/],
    [['--live-model', 'deepseek-chat', '--live-turns', '1', '--live-max-output-tokens', '64', '--live-max-cost-usd', '0.000767'], /below the worst-case output cost alone/],
  ];
  for (const [flags, pattern] of cases) {
    const watch = mkdtempSync(join(tmpdir(), 'agentteams-live-refusal-watch-')); const env = { ...process.env, DEEPSEEK_API_KEY: SENTINEL, DEEPSEEK_BASE_URL: 'http://127.0.0.1:9/anthropic', TEMP: watch, TMP: watch, TMPDIR: watch };
    try {
      const r = spawnSync(process.execPath, [HARNESS, '--scenario', 'live', '--allow-billed-live-provider', ...flags], { cwd: REPO, env, encoding: 'utf8', timeout: 15000 }); const output = r.stdout + r.stderr; assert.equal(r.status, 1, output); assert.equal(output.includes(SENTINEL), false, 'refusal output contains no provider credential'); assert.equal(r.signal, null); const e = JSON.parse(r.stdout); assert.equal(e.result, 'refused'); assert.equal(e.realProviderUsed, false); assert.equal(e.refusal.code, 'live_ceiling_rejected'); assert.match(e.refusal.reason, pattern); assert.equal(Object.hasOwn(e, 'host'), false, 'refusal happens before host launch evidence is assembled'); assert.deepEqual(readdirSync(watch), [], 'no disposable app root or other temp state was created before refusal');
    } finally { rmSync(watch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  }
});
