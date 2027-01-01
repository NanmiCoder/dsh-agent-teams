#!/usr/bin/env node
// Deterministic loopback Anthropic Messages fixture for the real DSH Desktop E2E harness.
// It is a test double for the model endpoint ONLY: the packaged Desktop app, the installed
// plugin, the PTC host, filesystem tools, Git and the GUI are all real processes.
import http from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const port = Number(process.argv[2] || process.env.AGENTTEAMS_E2E_PORT || 18999);
const logDir = resolve(process.argv[3] || process.env.AGENTTEAMS_E2E_LOG_DIR || join(tmpdir(), 'agentteams-desktop-e2e-fixture'));
mkdirSync(logDir, { recursive: true });
const traceFile = join(logDir, 'model-trace.jsonl');
writeFileSync(traceFile, '');
let sequence = 0;

function trace(entry) { appendFileSync(traceFile, JSON.stringify({ at: Date.now(), ...entry }) + '\n'); }
function textOf(value) { return Array.isArray(value) ? value.map(part => part?.text || '').join('\n') : String(value ?? ''); }
function sanitizeForSummary(value) { return textOf(value).split('\n')[0].slice(0, 260); }
function sse(res, model, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  const emit = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  emit('message_start', { message: { id: 'msg_local_' + (++sequence), type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 123, output_tokens: 1 } } });
  events(emit);
  emit('message_stop', {});
  res.end();
}
function sendText(res, model, text) {
  sse(res, model, emit => {
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    emit('content_block_stop', { index: 0 });
    emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 24 } });
  });
}
function sendTool(res, model, code, description) {
  sse(res, model, emit => {
    emit('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_local_' + sequence + '_0', name: 'run_code', input: {} } });
    emit('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ code, description }) } });
    emit('content_block_stop', { index: 0 });
    emit('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } });
  });
}

const CREATE_CODE = [
  "const plan = await tools.agent_teams_create({ name: 'desktop-e2e-team', description: 'Disposable real Desktop E2E team', approval: 'required', plan: { members: [{ name: 'coder', role: 'coder', executionPrompt: 'You are the disposable E2E coder. Only touch files inside this disposable workspace.' }], tasks: [{ id: 'author', subject: 'Author the fixture file', description: 'Use tools.write to create desktop-e2e-output.txt with the exact text desktop-e2e-created-by-worker, then use tools.edit to replace worker with verified. Read the file back with tools.read and report its contents.', assignee: 'coder' }] } });",
  'inspect(plan);',
  "inspect({ e2eStage: 'create_submitted', ok: Boolean(plan && plan.team_id) });",
].join('\n');

const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body = {};
  try { body = JSON.parse(raw); } catch {}
  const tools = (body.tools || []).map(t => t.name);
  const model = body.model || 'deepseek-flash';
  const messages = body.messages || [];
  if (process.env.AGENTTEAMS_E2E_RAW === '1') writeFileSync(join(logDir, 'request-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), raw);
  const last = messages[messages.length - 1];
  const results = last?.role === 'user' && Array.isArray(last.content) ? last.content.filter(c => c.type === 'tool_result').map(c => ({ isError: Boolean(c.is_error), text: textOf(c.content) })) : [];
  const userTexts = messages.filter(m => m.role === 'user').map(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : String(m.content));
  const system = textOf(body.system);
  // Route by the harness's unique captain prompt, not message count: Desktop conversation
  // history grows across turns and old sessions may carry many messages. Workers receive
  // a fresh delegated task transcript without the captain trigger. Title calls have no tools.
  const isTitle = tools.length === 0;
  const actor = isTitle ? 'title' : userTexts.some(t => t.includes('AGENTTEAMS_REAL_E2E_TEAM')) ? 'captain' : 'worker:coder';
  trace({ kind: 'request', method: req.method, path: req.url, model, tools, actor, messageCount: messages.length, results: results.map(r => ({ isError: r.isError, excerpt: r.text.slice(0, 2200) })), promptExcerpt: userTexts.at(-1)?.slice(0, 1600) });
  console.log(new Date().toISOString(), req.method, req.url, 'model', model, 'tools', tools.join(','), 'actor', actor, 'messages', messages.length, 'results', results.length);
  if (req.method === 'POST' && /\/v1\/messages$/.test(req.url.split('?')[0])) {
    if (isTitle) { sendText(res, model, 'Local fixture title'); return; }
    if (actor !== 'captain') {
      // State is the count of assistant tool calls in THIS worker transcript, not the
      // number of tool_results in the last message (always one). Never loop on denial.
      const steps = messages.reduce((count, message) => count + (Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_use' && part.name === 'run_code').length : 0), 0);
      const call = (code, description) => sendTool(res, model, code, description);
      if (results.some(r => r.isError)) { sendText(res, model, 'Fixture worker stopped on a real host tool error: ' + sanitizeForSummary(results.at(-1).text)); return; }
      if (steps === 0) {
        // Optional deterministic model latency lets the harness photograph the real running state.
        const delay = Math.max(0, Number(process.env.AGENTTEAMS_E2E_FIRST_WORKER_DELAY_MS || 0));
        if (delay > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
        call("const result = await tools.write({ file_path: 'desktop-e2e-output.txt', content: 'desktop-e2e-created-by-worker' });\ninspect(result);", 'Write disposable fixture file through real host filesystem tool'); return;
      }
      if (steps === 1) { call("const result = await tools.edit({ file_path: 'desktop-e2e-output.txt', old_string: 'worker', new_string: 'verified' });\ninspect(result);", 'Edit disposable fixture file through real host patch tool'); return; }
      if (steps === 2) { call("const result = await tools.read({ file_path: 'desktop-e2e-output.txt' });\ninspect(result);", 'Read back disposable fixture file through real host file read tool'); return; }
      const lastResult = results.at(-1)?.text || '';
      const attemptId = (userTexts.join('\n').match(/Attempt id:[ \t]*([A-Za-z0-9_-]+)/) || [])[1];
      if (steps === 3) {
        if (!lastResult.includes('desktop-e2e-created-by-verified') || lastResult.includes('desktop-e2e-created-by-worker')) { sendText(res, model, 'Fixture worker could not verify the read receipt.'); return; }
        if (!attemptId) { sendText(res, model, 'Fixture worker could not read its assignment attempt id.'); return; }
        call("const result = await tools.agent_teams_claim_task({ task_id: 't1' });\ninspect(result);", 'Claim assigned task and confirm the existing attempt'); return;
      }
      if (steps === 4) { call("const result = await tools.agent_teams_update_task({ task_id: 't1', attempt_id: '" + attemptId + "', status: 'in_progress', output: 'Real host write, edit and read receipts verified; finalizing this disposable fixture task.' });\ninspect(result);", 'Mark the real task in_progress before completing it'); return; }
      if (steps === 5) { call("const result = await tools.agent_teams_update_task({ task_id: 't1', attempt_id: '" + attemptId + "', status: 'completed', output: 'Fixture file authored, edited and read back through real host tools; content verified desktop-e2e-created-by-verified.', changedPaths: ['desktop-e2e-output.txt'], commandsRun: [{ command: 'real host tools.write then tools.edit then tools.read', status: 'passed', exitCode: 0, evidence: 'Write receipt Created file; edit receipt updated successfully; read receipt exact desktop-e2e-created-by-verified.' }], acceptanceResults: [{ criterion: 'Author and verify the disposable fixture file through real host filesystem tools', status: 'passed', evidence: 'Observed desktop-e2e-created-by-verified after real write and edit.' }] });\ninspect(result);", 'Complete the real task with structured host-verified acceptance evidence'); return; }
      if (steps === 6) { sendText(res, model, 'Fixture worker complete: the real host write, edit, read and task completion receipts were observed.'); return; }
      sendText(res, model, 'Fixture worker stopped: unexpected tool step ' + steps + '.'); return;
    }
    if (!results.length) {
      const lastUser = userTexts.at(-1) || '';
      if (lastUser.includes('AGENTTEAMS_REAL_E2E_TEAM')) { sendTool(res, model, CREATE_CODE, 'Stage real team plan for explicit GUI approval'); return; }
      const probe = 'const status = await tools.agent_teams_status({});\ninspect(status);\ninspect({ e2eStage: "status_probe_returned" });';
      sendTool(res, model, probe, 'Probe real AgentTeams status through host dispatch'); return;
    }
    const result = results[0].text;
    if (result.includes('create_submitted')) { sendText(res, model, 'Fixture scene complete: real create tool returned.'); return; }
    if (result.includes('status_probe_returned')) { sendText(res, model, 'Fixture scene complete: real host dispatch returned.'); return; }
    sendText(res, model, 'Fixture scene complete: host tool returned an error.'); return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { type: 'not_found', message: 'local fixture only implements Anthropic Messages POST' } }));
});
server.listen(port, '127.0.0.1', () => { console.log('fixture listening', port, 'log directory', logDir); writeFileSync(join(logDir, 'listener.json'), JSON.stringify({ port, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)); });
process.on('SIGTERM', () => server.close(() => process.exit(0)));