// t17 runtime integration contract: real security runtime + usage ledger + background supervisor
// metadata + read-only GitHub publication inspection, behind owner-authenticated routes and the
// captain surface tool. Files/SQLite are real temp fixtures; no daemon, model, or outbound network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { createTeamDir } from '../lib/state.js'
import { canonicalTeamWorkspace } from '../lib/workspace-identity.js'
import { installTeamSecurity, parseTeamSecurityConfig } from '../lib/team-security.js'
import { archiveTeam } from '../lib/team-lifecycle.js'
import { RuntimeIntegration, IntegrationError, INTEGRATION_ACTIONS, integrationErrorPayload } from '../lib/integration-runtime.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { registerIntegrationRoutes, INTEGRATION_ACTIONS_PATH, INTEGRATION_ROUTE_PREFIX } from '../lib/runtime-integration-routes.js'
import { BackgroundSupervisor } from '../lib/background-supervisor.js'
import { OBSERVABILITY_LEDGER_FILE } from '../lib/runtime-observability.js'
import { registerSurfaceTools } from '../lib/surface-tools.js'
import { TEAM_TOOL_NAMES } from '../lib/tool-names.js'

const NOW = 1_900_000_000_000
const WORKSPACE_TARGET = { workspace: '', stateRoot: '' }

async function fixture(t, label, budgets) {
  const workspace = canonicalTeamWorkspace(mkdtempSync(join(tmpdir(), 'agent-t17-' + label + '-')))
  const stateRoot = join(workspace, '.agent-teams')
  mkdirSync(stateRoot, { recursive: true })
  await createTeamDir(stateRoot, { id: 'alpha', name: 'Alpha', captainSessionId: 'captain-1', createdAt: NOW - 5000, phase: 'running', taskSeq: 1,
    members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: NOW - 5000, status: 'idle' }], tasks: [] })
  const warnings = []; const listeners = new Map()
  const ctx = { on(event, listener) { listeners.set(event, listener) }, logger: { warn: message => warnings.push(String(message)) }, get() { return undefined }, agents: { get() { return undefined } } }
  const security = installTeamSecurity(ctx, parseTeamSecurityConfig({ mode: 'standard' }), '.agent-teams')
  const clock = { at: NOW }
  const observability = { config: budgets === undefined ? {} : { budgets } }
  t.after(() => { try { rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort on Windows */ } })
  return { workspace, stateRoot, security, observability, warnings, clock }
}
function integration(f, overrides = {}) {
  return new RuntimeIntegration({ workspace: f.workspace, stateRoot: f.stateRoot, security: f.security, observability: f.observability, now: () => f.clock.at, ...overrides })
}
const expectIntegration = async (promise, code, status) => {
  await assert.rejects(promise, error => { assert.ok(error instanceof IntegrationError, 'expected IntegrationError, got ' + String(error)); assert.equal(error.code, code); if (status !== undefined) assert.equal(error.status, status); return true })
}

test('security integration mutates only live owned teams, never redeems plaintext, and exports verifiable audit', async t => {
  const f = await fixture(t, 'security'); const ri = integration(f)
  const snapshot = await ri.security('security_snapshot', { team_id: 'alpha' }, 'captain:captain-1')
  assert.equal(typeof snapshot, 'object'); assert.ok(snapshot !== null)
  const policy = await ri.security('network_set', { team_id: 'alpha', policy: { allowedHosts: ['api.example.test'], allowedSchemes: ['https'] } }, 'captain:captain-1')
  assert.equal(policy.ok, true); assert.deepEqual(policy.policy.allowedHosts, ['api.example.test'])
  const cleared = await ri.security('network_clear', { team_id: 'alpha' }, 'captain:captain-1'); assert.equal(cleared.policy, null)
  const registered = await ri.security('secret_register', { team_id: 'alpha', request: { name: 'ci-token', provider: 'env', reference: 'AGENT_TEAMS_T17_TOKEN' } }, 'captain:captain-1')
  assert.equal(registered.ok, true); assert.equal(registered.reference.name, 'ci-token')
  const issued = await ri.security('secret_issue_lease', { team_id: 'alpha', request: { secretId: registered.reference.id, agentId: 'alice', ttlMs: 60_000, maxUses: 1, now: f.clock.at } }, 'captain:captain-1')
  assert.equal(issued.ok, true); assert.ok(issued.lease.leaseId)
  const listed = await ri.security('secret_list_leases', { team_id: 'alpha' }, 'captain:captain-1')
  assert.equal(listed.leases.length, 1); assert.equal(listed.references[0].name, 'ci-token'); assert.equal(listed.leases[0].secretId, registered.reference.id); assert.equal(listed.leases[0].status, 'active'); assert.equal(JSON.stringify(listed).includes('AGENT_TEAMS_T17_TOKEN'), false); assert.equal(Object.hasOwn(listed.leases[0], 'reference'), false)
  const revoked = await ri.security('secret_revoke_lease', { team_id: 'alpha', lease_id: issued.lease.leaseId, agent_id: 'alice' }, 'captain:captain-1')
  assert.equal(revoked.ok, true); assert.equal(revoked.lease.revokedAt !== undefined || revoked.lease.revoked === true, true)
  const stopped = await ri.security('emergency_stop', { team_id: 'alpha', reason: 'integration test containment' }, 'captain:captain-1')
  assert.equal(stopped.stopped, true); assert.equal(typeof stopped.generation, 'number')
  const resumed = await ri.security('emergency_clear', { team_id: 'alpha', reason: 'containment verified' }, 'captain:captain-1'); assert.ok(resumed.emergency)
  const exported = await ri.security('audit_export', { team_id: 'alpha', limit: 50 }, 'captain:captain-1')
  const verified = await ri.security('audit_verify', { audit: exported }, 'captain:captain-1'); assert.equal(verified.ok, true); assert.equal(verified.verification.ok, true); assert.equal(verified.verification.status, 'intact')
  const tampered = structuredClone(exported); assert.ok(tampered.events.length > 0); tampered.events[0].reason = 'rewritten evidence'
  const detected = await ri.security('audit_verify', { audit: tampered }, 'captain:captain-1'); assert.equal(detected.ok, true); assert.equal(detected.verification.ok, false); assert.equal(detected.verification.status, 'tampered')
  await expectIntegration(ri.security('secret_register', { team_id: 'alpha', request: { name: 'bad', provider: 'env', reference: 'x' }, extra: true }, 'a'), 'invalid_request', 400)
  await expectIntegration(ri.security('emergency_stop', { team_id: 'ghost', reason: 'x' }, 'a'), 'team_not_found', 404)
  await archiveTeam(f.stateRoot, 'alpha', { actor: 'test' })
  await expectIntegration(ri.security('emergency_clear', { team_id: 'alpha' }, 'a'), 'team_not_live', 409)
  for (const forbidden of ['secret_redeem', 'secret_use_lease', 'vault_put', 'vault_delete', 'vault_get']) assert.equal(INTEGRATION_ACTIONS.includes(forbidden), false)
})

test('usage integration: read-only queries never initialize caps; estimates and minted actuals are durable; preflight is advisory only', async t => {
  const f = await fixture(t, 'usage'); const ri = integration(f); const ledgerFile = join(f.stateRoot, OBSERVABILITY_LEDGER_FILE)
  assert.equal(existsSync(ledgerFile), false)
  const initial = await ri.usage('usage_report', { team_id: 'alpha' }); assert.equal(initial.available, false); assert.equal(initial.code, 'ledger_not_initialized'); assert.equal(existsSync(ledgerFile), false)
  assert.equal((await ri.usage('usage_forecast', {})).available, false); assert.equal(existsSync(ledgerFile), false)
  const noCaps = await ri.usage('usage_preflight', { team_id: 'alpha', model: 'test-model', request_tokens: { input: 10 } }); assert.equal(noCaps.available, false); assert.equal(noCaps.advisory, true); assert.equal(noCaps.hardGate, false); assert.equal(noCaps.verdict, 'block'); assert.equal(existsSync(ledgerFile), false)
  await assert.rejects(ri.usage('usage_record_actual', { team_id: 'alpha', request_id: 'bad-actual-1', model: 'test-model', adapter: 'host', event_type: 'tool/result', event_data: { usage: { inputTokens: 999, outputTokens: 1 } } }), e => e instanceof IntegrationError && e.code === 'invalid_usage_event')
  const estimate = await ri.usage('usage_record_estimate', { team_id: 'alpha', request_id: 'req-t17-estimate', model: 'test-model', at_ms: f.clock.at, tokens: { input: 100, output: 20, cacheRead: 0 } })
  assert.equal(estimate.ok, true); assert.equal(estimate.result.code, 'recorded'); assert.equal(existsSync(ledgerFile), true)
  const actual = await ri.usage('usage_record_actual', { team_id: 'alpha', request_id: 'req-t17-estimate', model: 'test-model', at_ms: f.clock.at + 1000, adapter: 'provider', event: { provider: 'openai', usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } })
  assert.equal(actual.ok, true); assert.equal(actual.result.request.source, 'actual'); assert.equal(actual.result.request.provenance.authority, 'provider')
  const report = await ri.usage('usage_report', { team_id: 'alpha' }); assert.equal(report.available, true); assert.ok(report.report)
  assert.ok((await ri.usage('usage_forecast', {})).available)

  const capped = await fixture(t, 'usage-caps', { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 1000 }] }); const cr = integration(capped)
  assert.equal((await cr.usage('usage_record_estimate', { team_id: 'alpha', request_id: 'req-cap-estimate', model: 'test-model', at_ms: capped.clock.at, tokens: { input: 100, output: 20 } })).ok, true)
  const blocked = await cr.usage('usage_preflight', { team_id: 'alpha', model: 'test-model', request_tokens: { input: 5000 } })
  assert.equal(blocked.available, true); assert.equal(blocked.advisory, true); assert.equal(blocked.hardGate, false); assert.equal(blocked.decision.verdict, 'block'); assert.equal(blocked.decision.allowed, false)
  const allowed = await cr.usage('usage_preflight', { team_id: 'alpha', model: 'test-model', request_tokens: { input: 100 } }); assert.equal(allowed.decision.verdict, 'allow'); assert.equal(allowed.hardGate, false)
})

test('background integration reads and controls host-created runs without creating or launching workers; GitHub inspection is local read-only', async t => {
  const f = await fixture(t, 'background'); const seed = new BackgroundSupervisor({ stateRoot: f.stateRoot })
  const run = seed.createRun({ teamId: 'alpha', title: 'pre-created host run', approval: { approvalId: 'apr-t17', approvedBy: 'human:test', scope: 'metadata-only fixture', approvedAt: NOW }, executor: resolve('scripts/fixtures/background-supervisor-executor.mjs'), steps: [{ stepId: 'one', payload: { action: 'append' } }] }); seed.close()
  const ri = integration(f, { supervisor: root => new BackgroundSupervisor({ stateRoot: root }) })
  const listed = await ri.background('background_list', { team_id: 'alpha' }, 'captain:captain-1', async () => {}); assert.equal(listed.runs.length, 1); assert.equal(listed.runs[0].runId, run.runId); assert.equal(listed.workerLaunchExposed, false)
  const inspected = await ri.background('background_inspect', { run_id: run.runId }, 'captain:captain-1', async () => {}); assert.equal(inspected.run.runId, run.runId); assert.equal(inspected.steps.length, 1)
  const paused = await ri.background('background_pause', { run_id: run.runId, reason: 'operator inspection' }, 'captain:captain-1', async () => {}); assert.equal(paused.run.status, 'paused'); assert.equal(paused.run.workerStarts, 0)
  const resumed = await ri.background('background_resume', { run_id: run.runId }, 'captain:captain-1', async () => {}); assert.equal(resumed.run.status, 'queued'); assert.equal(resumed.workerLaunchExposed, false); assert.equal(resumed.run.workerStarts, 0)
  const watchdog = await ri.watchdog({}); assert.equal(watchdog.ok, true); assert.ok(watchdog.watchdog)
  const cancelled = await ri.background('background_cancel', { run_id: run.runId, reason: 'done' }, 'captain:captain-1', async () => {}); assert.equal(cancelled.run.status, 'cancelled')
  await expectIntegration(ri.background('background_ack_alert', { team_id: 'alpha', alert_id: 'alert_missing' }, 'actor', async () => {}), 'alert_not_found', 404)
  await assert.rejects(ri.background('background_pause', { run_id: run.runId }, 'actor', async () => { throw new IntegrationError(403, 'team_scope_mismatch', 'no') }), e => e instanceof IntegrationError && e.status === 403)
  const github = ri.githubPublications({ repository: { owner: 'octocat', name: 'hello-world' } }); assert.deepEqual(github.publications, []); assert.equal(github.readOnly, true); assert.equal(github.outboundPublishingWired, false)
  await expectIntegration(async () => ri.githubPublications({ repository: { owner: 'bad owner', name: 'x' } }), 'invalid_request', 400)
  await expectIntegration(async () => ri.githubPublications({ repository: { owner: 'octocat', name: 'hello-world' }, request_id: 'pub_missing' }), 'publication_not_found', 404)
})

function responseObject() {
  const chunks = []; let status = 0; let headers = {}
  const res = { writeHead(code, extra = {}) { status = code; headers = { ...headers, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])) }; return res }, end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) } }
  return { res, read() { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text) } catch { json = undefined } return { status, headers, text, json } } }
}
async function invoke(handler, method, url, body, peer) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]); req.method = method; req.url = url; req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  const holder = responseObject(); await handler(req, holder.res, peer); return holder.read()
}
function routeHarness(f, overrides = {}) {
  let gate; const routes = []; const host = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate); const warnings = []
  const deps = { security: f.security, observability: f.observability, now: () => f.clock.at, actor: 'owner-route', warn: message => warnings.push(message),
    resolveWorkspace: async sessionId => sessionId === 'captain-1' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined,
    resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' ? { workspace: f.workspace, stateRoot: teamId === 'alien' ? resolve(f.stateRoot, 'other-root') : f.stateRoot } : undefined, ...overrides }
  const dispose = registerIntegrationRoutes(host, deps)
  async function call(method, url, body, peer) { const parsed = new URL(url, 'http://localhost'); const route = routes.find(candidate => candidate.path === parsed.pathname); assert.ok(route, 'route registered for ' + parsed.pathname); assert.equal(route.auth, 'required'); assert.equal(route.kind, 'exact'); return await invoke(route.handler, method, url, body, peer) }
  return { routes, call, warnings, setGate(next) { gate = next }, dispose }
}

test('owner-auth integration route fails closed, normalizes aliases, scopes teams and maps adapter errors', async t => {
  const f = await fixture(t, 'routes'); const rh = routeHarness(f)
  assert.deepEqual(rh.routes.map(route => route.path), [INTEGRATION_ACTIONS_PATH]); assert.equal(INTEGRATION_ACTIONS_PATH.startsWith(INTEGRATION_ROUTE_PREFIX + '/'), true)
  const body = { sessionId: 'captain-1', action: 'security_snapshot', teamId: 'alpha' }
  rh.setGate(undefined); let r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, body); assert.equal(r.status, 503); assert.equal(r.headers['cache-control'], 'no-store')
  rh.setGate({ requestRejection: () => 401 }); assert.equal((await rh.call('POST', INTEGRATION_ACTIONS_PATH, body)).status, 401)
  rh.setGate({ requestRejection: () => 403 }); assert.equal((await rh.call('POST', INTEGRATION_ACTIONS_PATH, body)).status, 403)
  rh.setGate(undefined); r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, body, { principal: { kind: 'guest' } }); assert.equal(r.status, 403); assert.equal(r.json.error, 'forbidden'); assert.equal(r.headers['cache-control'], 'no-store')
  const aborted = new AbortController(); aborted.abort(); r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, body, { principal: { kind: 'owner' }, signal: aborted.signal }); assert.equal(r.status, 401); assert.equal(r.json.error, 'unauthorized')
  rh.setGate({ requestRejection: () => undefined }); const OWNER = { principal: { kind: 'owner' } }
  r = await rh.call('GET', INTEGRATION_ACTIONS_PATH, undefined, OWNER); assert.equal(r.status, 405); assert.equal(r.headers.allow, 'POST')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH + '?x=1', body, OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_request')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, '{broken', OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_body')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'unknown', action: 'usage_report' }, OWNER); assert.equal(r.status, 404); assert.equal(r.json.code, 'not_found')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'drop_everything' }, OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'unsupported_action')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, body, OWNER); assert.equal(r.status, 200); assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['content-type'], 'application/json; charset=utf-8'); assert.ok(r.json && typeof r.json === 'object')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'usage_report', teamId: 'alpha' }, OWNER); assert.equal(r.status, 200); assert.equal(r.json.available, false); assert.equal(existsSync(join(f.stateRoot, OBSERVABILITY_LEDGER_FILE)), false)
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'usage_record_actual', teamId: 'alpha', requestId: 'bad-route-actual', model: 'test-model', adapter: 'host', eventType: 'tool/result', eventData: { usage: { inputTokens: 10, outputTokens: 2 } } }, OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_usage_event')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'usage_record_actual', teamId: 'alpha', requestId: 'bad-route-provider', model: 'test-model', adapter: 'provider', event: { provider: 'google', usage: {} } }, OWNER); assert.equal(r.status, 400); assert.equal(typeof r.json.code, 'string')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'usage_record_estimate', teamId: 'alpha', requestId: 'route-estimate-1', model: 'test-model', tokens: { input: 10, output: 2 } }, OWNER); assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.result.code, 'recorded'); assert.equal(existsSync(join(f.stateRoot, OBSERVABILITY_LEDGER_FILE)), true)
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'usage_report', teamId: 'alien' }, OWNER); assert.equal(r.status, 403); assert.equal(r.json.code, 'team_scope_mismatch')
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'github_publications', repository: { owner: 'octocat', name: 'hello-world' } }, OWNER); assert.equal(r.status, 200); assert.deepEqual(r.json.publications, []); assert.equal(r.json.readOnly, true); assert.equal(r.json.outboundPublishingWired, false)
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'security_register', teamId: 'alpha', request: { name: 'x' } }, OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_request')
  assert.deepEqual(rh.warnings, [])
  r = await rh.call('POST', INTEGRATION_ACTIONS_PATH, JSON.stringify({ sessionId: 'captain-1', action: 'usage_report', padding: 'x'.repeat(300000) }), OWNER); assert.equal(r.status, 413); assert.equal(r.json.code, 'invalid_body')
  const failing = routeHarness(f, { now: () => { throw new Error('synthetic internal failure') } }); failing.setGate({ requestRejection: () => undefined })
  r = await failing.call('POST', INTEGRATION_ACTIONS_PATH, { sessionId: 'captain-1', action: 'usage_report' }, OWNER); assert.equal(r.status, 500); assert.equal(r.json.code, 'internal_error'); assert.equal(r.json.error, 'integration request failed'); assert.equal(r.text.includes('synthetic internal failure'), false); assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(failing.warnings.length, 1); assert.match(failing.warnings[0], /integration request failed: synthetic internal failure/)
})

test('compiled captain surface tool exposes integration through the caller-owned workspace and rejects foreign captains', async t => {
  const f = await fixture(t, 'surface'); const tools = new Map()
  const runtime = { security: f.security, observability: { config: {} } }
  registerSurfaceTools({ ctx: { tools: { register(definition) { tools.set(definition.name, definition) } } }, config: { stateDir: '.agent-teams', maxMembers: 6 }, runtime })
  assert.equal(TEAM_TOOL_NAMES.length, 40); assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_integration'))
  const tool = tools.get('agent_teams_integration'); assert.ok(tool && typeof tool.execute === 'function')
  const captain = { id: 'captain-1', session: { header: { cwd: f.workspace } } }
  const snapshot = await tool.execute({ action: 'security_snapshot', team_id: 'alpha' }, { agent: captain }); assert.equal(typeof snapshot, 'object'); assert.ok(snapshot !== null)
  const report = await tool.execute({ action: 'usage_report', team_id: 'alpha' }, { agent: captain }); assert.equal(report.ok, true); assert.equal(report.available, false); assert.equal(existsSync(join(f.stateRoot, OBSERVABILITY_LEDGER_FILE)), false)
  await assert.rejects(tool.execute({ action: 'security_snapshot', team_id: 'alpha' }, { agent: { id: 'intruder-1', session: { header: { cwd: f.workspace } } } }), /not led by the calling session/)
  await assert.rejects(tool.execute({ action: 'usage_report', team_id: 'ghost' }, { agent: captain }), /was not found in live, archived or trash state/)
  await assert.rejects(tool.execute({ action: 'usage_report', team_id: 'alpha' }, {}), /require a calling agent/)
  assert.equal(integrationErrorPayload(new IntegrationError(409, 'x', 'y'))?.status, 409)
})
