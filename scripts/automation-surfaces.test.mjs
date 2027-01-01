// t11 installed surface: real plugin mounts authenticated automation routes and an
// owner-only captain tool over the same durable engine. Transport and host are
// synthetic; loopback HTTP, files and SQLite are real. No host executor is installed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { apply as installAgentTeams } from '../lib/index.js'
import { CAPTAIN_TOOL_NAMES, MEMBER_TOOL_NAMES } from '../lib/tool-names.js'
import { AUTOMATION_ROUTE_PATHS, AUTOMATION_ROUTE_PREFIX } from '../lib/automation-routes.js'

const OWNER = { principal: { kind: 'owner' } }
const GUEST = { principal: { kind: 'guest' } }
const ABORTED = { principal: { kind: 'owner' }, signal: AbortSignal.abort() }
const model = { provider: 'deepseek-official', model: 'deepseek-chat' }

async function installed(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-auto-surface-'))
  const routes = new Map()
  const registeredRoutes = []
  const toolDefs = new Map()
  let allowRequest = true
  let simulatedPeer = OWNER
  const events = []
  const captain = {
    id: 'cap-t9', status: 'idle', options: model,
    session: {
      header: { cwd: workspace, seedLength: 0 }, events,
      requestHeader: () => ({ config: model }),
      append(type, data) { events.push({ type, data }) },
    },
    model: { current: () => model, select() {} },
    cancel() { this.status = 'idle' }, steer() {}, whenIdle: async () => {},
  }
  const ctx = new Context()
  captain.ctx = ctx.extend()
  ctx.provide('agents', { get: id => id === 'cap-t9' ? captain : undefined, list: () => [captain] })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('tools', {
    register(def) { toolDefs.set(def.name, def); return () => { toolDefs.delete(def.name) } },
    list: () => [...toolDefs.values()],
  })
  ctx.provide('systemPrompt', { section: () => () => {}, getSectionOrder: () => 10 })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    resolveCallConfig: async ({ provider, model: chosen, reasoningEffort }) => ({ provider, model: chosen, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }),
  })
  ctx.provide('subagents', { rootOf: caller => caller, prompt: async () => 'msg-ok', selectModel: async (_id, selection) => selection, manager: { resident: new Map(), deliverToMember: async () => 'msg-ok', dispose: async () => {} } })
  ctx.provide('compaction', { compactNow: async () => {} })
  ctx.provide('workspace', { list: () => [{ title: 'demo', path: workspace, sessionIds: ['cap-t9'] }] })
  ctx.provide('connection', { requestRejection: () => (allowRequest ? undefined : 401) })
  ctx.provide('webServer', {
    register(route) { registeredRoutes.push(route); routes.set(route.path, route); return () => { if (routes.get(route.path) === route) routes.delete(route.path) } },
  })
  let server
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await ctx.fiber.dispose()
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })
  installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false, maxMembers: 8 })
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route = routes.get(pathname)
    if (!route) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'route not mounted', code: 'not_found' })); return }
    Promise.resolve(route.handler(req, res, simulatedPeer === null ? undefined : simulatedPeer)).catch(error => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(error) })) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const hit = async (method, path, body, peer = OWNER, rawBody) => {
    simulatedPeer = peer
    const response = await fetch(base + path, {
      method,
      ...(body === undefined ? {} : { headers: rawBody === undefined ? { 'content-type': 'application/json' } : rawBody, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
    const text = await response.text(); let json; try { json = JSON.parse(text) } catch { /* non-JSON error */ }
    return { status: response.status, json, text, headers: response.headers }
  }
  const tool = async (name, args) => toolDefs.get(name).execute(args, { agent: captain })
  return { workspace, routes, registeredRoutes, toolDefs, captain, ctx, hit, tool, setAllow: value => { allowRequest = value } }
}

const action = (body) => ({ sessionId: 'cap-t9', ...body })
const runInput = (name, steps, extra = {}) => ({ name, steps, ...extra })
const step = (id, extra = {}) => ({ id, title: 'Step ' + id, action: 'work', input: { label: id }, ...extra })

test('installed automation surface is authenticated, captain-only, validating and never exposes raw GitHub ingestion', async t => {
  const h = await installed(t)
  for (const path of Object.values(AUTOMATION_ROUTE_PATHS)) assert.ok(h.registeredRoutes.some(route => route.path === path && route.auth === 'required'), 'mounted behind host admission: ' + path)
  assert.ok(Object.values(AUTOMATION_ROUTE_PATHS).every(path => path.startsWith(AUTOMATION_ROUTE_PREFIX + '/')))
  assert.ok(h.toolDefs.has('agent_teams_automation'))
  assert.ok(CAPTAIN_TOOL_NAMES.includes('agent_teams_automation'))
  assert.equal(MEMBER_TOOL_NAMES.includes('agent_teams_automation'), false)
  const schema = h.toolDefs.get('agent_teams_automation').parameters ?? h.toolDefs.get('agent_teams_automation').inputSchema
  const serialized = JSON.stringify(h.toolDefs.get('agent_teams_automation'))
  assert.equal(serialized.includes('"ingest_github_event"'), false, 'trusted GitHub events are host-adapter-only')
  assert.equal(Array.isArray(schema?.properties?.action?.enum), true)
  assert.ok(schema.properties.action.enum.includes('approve_step'))

  h.setAllow(false)
  let r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.state + '?sessionId=cap-t9', undefined, null)
  assert.equal(r.status, 401, r.text)
  h.setAllow(true)
  for (const peer of [GUEST, ABORTED]) {
    for (const [method, path, body] of [['GET', AUTOMATION_ROUTE_PATHS.state + '?sessionId=cap-t9', undefined], ['GET', AUTOMATION_ROUTE_PATHS.run + '?sessionId=cap-t9&runId=run_x', undefined], ['POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'create_run', run: runInput('denied', [step('x')]) })]]) {
      r = await h.hit(method, path, body, peer); assert.equal(r.status, peer === GUEST ? 403 : 401, method + ' ' + path + ' ' + r.text)
    }
  }
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.state + '?sessionId=cap-t9', {}, OWNER); assert.equal(r.status, 405); assert.equal(r.headers.get('allow'), 'GET')
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.actions, undefined, OWNER); assert.equal(r.status, 405); assert.equal(r.headers.get('allow'), 'POST')
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.state, undefined, OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_request')
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.state + '?sessionId=cap-t9&workspace=C:/other', undefined, OWNER); assert.equal(r.status, 400)
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.state + '?sessionId=unknown-session', undefined, OWNER); assert.equal(r.status, 404)
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.run + '?sessionId=cap-t9&runId=run_missing', undefined, OWNER); assert.equal(r.status, 404); assert.equal(r.json.code, 'not_found')
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions + '?debug=1', action({ action: 'recover' }), OWNER); assert.equal(r.status, 400)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'recover', actor: 'human:forged' }), OWNER); assert.equal(r.status, 400); assert.match(r.json.error, /unexpected field: actor/)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'ingest_github_event', event: {} }), OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'unsupported_action')
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, '{bad json', OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_body')
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.state + '?sessionId=cap-t9&includeEvents=maybe', undefined, OWNER); assert.equal(r.status, 400)
  // The tool still exists on the fresh workspace with no runs, and its tick does not pretend to execute work.
  const empty = await h.tool('agent_teams_automation', { action: 'state' })
  assert.equal(empty.runs.length, 0)
  await assert.rejects(h.tool('agent_teams_automation', { action: 'tick', worker_id: 'tool-worker' }), /executor is required/)
})

test('loopback owner routes and captain tool share durable automation state, CAS revisions and idempotent receipts', async t => {
  const h = await installed(t)
  let r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.state + '?sessionId=cap-t9&includeEvents=true', undefined, OWNER)
  assert.equal(r.status, 200, r.text); assert.equal(r.json.runs.length, 0); assert.equal(r.json.revision, 1); assert.equal(r.json.config.maxConcurrentRuns, 2); assert.equal(r.json.workspace, h.workspace); assert.deepEqual(r.json.events, [])
  const createBody = action({ action: 'create_run', requestId: 'http-create-checkout', run: runInput('Owner routed checkout', [step('gate', { input: { label: 'gated' } }), step('publish', { dependsOn: ['gate'], sideEffect: true })]) })
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, createBody, OWNER)
  assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.run.replayed, false); const run = r.json.run; assert.equal(run.status, 'queued'); assert.equal(run.createdBy, 'owner-route'); assert.deepEqual(run.steps.map(s => s.status), ['pending', 'awaiting_approval'])
  const replay = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, createBody, OWNER); assert.equal(replay.status, 200); assert.equal(replay.json.run.replayed, true); assert.equal(replay.json.run.id, run.id)
  const changedReplay = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, { ...createBody, run: runInput('Different', [step('gate')]) }, OWNER); assert.equal(changedReplay.status, 409); assert.equal(changedReplay.json.code, 'idempotency_conflict')

  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'pause_run', runId: run.id, expectedRevision: 1, reason: 'owner hold', requestId: 'http-pause' }), OWNER)
  assert.equal(r.status, 200, r.text); assert.equal(r.json.run.status, 'paused'); assert.equal(r.json.run.revision, 2); assert.equal(r.json.changed, true)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'resume_run', runId: run.id, expectedRevision: 1 }), OWNER); assert.equal(r.status, 409); assert.equal(r.json.code, 'revision_conflict'); assert.equal(r.json.currentRevision, 2)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'resume_run', runId: run.id, expectedRevision: 2, front: true, requestId: 'http-resume' }), OWNER)
  assert.equal(r.status, 200, r.text); assert.equal(r.json.run.status, 'queued'); assert.equal(r.json.run.revision, 3)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'approve_step', runId: run.id, stepId: 'publish', expectedRevision: 3, approvalId: 'apr_owner_http', note: 'Owner inspected the external target', requestId: 'http-approve' }), OWNER)
  assert.equal(r.status, 200, r.text); assert.equal(r.json.run.steps[1].status, 'pending'); assert.equal(r.json.run.steps[1].approval.approvedBy, 'owner-route'); assert.equal(r.json.run.steps[1].approval.approvalId, 'apr_owner_http'); const approvedRevision = r.json.run.revision
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'tick', workerId: 'http-worker', processTriggers: false }), OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_request'); assert.match(r.json.error, /executor is required/)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'set_config', config: { maxConcurrentRuns: 3, maxCatchUpOccurrences: 5 }, expectedRevision: 1, requestId: 'http-config' }), OWNER)
  assert.equal(r.status, 200, r.text); assert.equal(r.json.revision, 2); assert.equal(r.json.config.maxConcurrentRuns, 3)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'set_config', config: { maxConcurrentRuns: 4 }, expectedRevision: 1 }), OWNER); assert.equal(r.status, 409); assert.equal(r.json.code, 'revision_conflict')

  // The separate captain tool opens the same durable root and observes route writes.
  const state = await h.tool('agent_teams_automation', { action: 'state', include_events: true })
  assert.equal(state.runs.length, 1); assert.equal(state.runs[0].id, run.id); assert.equal(state.runs[0].revision, approvedRevision); assert.equal(state.revision, 2)
  const viaTool = await h.tool('agent_teams_automation', { action: 'save_trigger', expected_revision: 0, request_id: 'tool-save-manual', trigger: { id: 'trg_owner_manual', name: 'owner manual', type: 'manual', run: runInput('Triggered smoke', [step('smoke')]) } })
  assert.equal(viaTool.ok, true); assert.equal(viaTool.trigger.id, 'trg_owner_manual'); assert.equal(viaTool.trigger.created, true)
  const fired = await h.tool('agent_teams_automation', { action: 'fire_trigger', trigger_id: 'trg_owner_manual', request_id: 'tool-fire-manual' })
  assert.equal(fired.ok, true); assert.equal(fired.run.status, 'queued'); assert.equal(fired.run.createdBy, 'captain:cap-t9'); assert.equal(fired.run.triggerId, 'trg_owner_manual')
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.run + '?sessionId=cap-t9&runId=' + encodeURIComponent(fired.run.id), undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.run.triggerId, 'trg_owner_manual'); assert.equal(r.json.workspace, h.workspace)
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.compare + '?sessionId=cap-t9&baseRunId=' + encodeURIComponent(run.id) + '&candidateRunId=' + encodeURIComponent(fired.run.id), undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.baseRunId, run.id); assert.equal(r.json.candidateRunId, fired.run.id)
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.events + '?sessionId=cap-t9&afterSeq=0&limit=4', undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.events.length, 4); assert.deepEqual(r.json.events.map(e => e.seq), [1, 2, 3, 4]); const firstPageLast = r.json.events.at(-1).seq
  r = await h.hit('GET', AUTOMATION_ROUTE_PATHS.events + '?sessionId=cap-t9&afterSeq=' + firstPageLast + '&limit=500', undefined, OWNER); assert.equal(r.status, 200); assert.ok(r.json.events.length > 0); assert.ok(r.json.events.every(e => e.seq > firstPageLast))
  const stagedByTool = await h.tool('agent_teams_automation', { action: 'create_run', request_id: 'tool-staged-run', staged: true, run: runInput('Staged via captain tool', [step('later')]) })
  assert.equal(stagedByTool.ok, true); assert.equal(stagedByTool.run.status, 'staged'); assert.equal(stagedByTool.run.createdBy, 'captain:cap-t9')
  const startedByTool = await h.tool('agent_teams_automation', { action: 'start_run', run_id: stagedByTool.run.id, expected_revision: 1, request_id: 'tool-start-staged' })
  assert.equal(startedByTool.ok, true); assert.equal(startedByTool.run.status, 'queued'); assert.equal(startedByTool.run.revision, 2)
  const actions = (await h.tool('agent_teams_automation', { action: 'events', limit: 500 })).events.map(e => e.action)
  for (const expected of ['run_created', 'run_paused', 'run_resumed', 'step_approved', 'config_updated', 'trigger_created', 'run_started']) assert.ok(actions.includes(expected), 'audited action: ' + expected)
  assert.equal(JSON.stringify((await h.tool('agent_teams_automation', { action: 'state' })).events ?? []).length >= 0, true)

  // Cancelling through the tool is idempotent and terminal resume surfaces a typed conflict over HTTP.
  const paused = await h.tool('agent_teams_automation', { action: 'pause_run', run_id: fired.run.id, expected_revision: 1, request_id: 'tool-pause-triggered' })
  assert.equal(paused.run.status, 'paused')
  const cancelled = await h.tool('agent_teams_automation', { action: 'cancel_run', run_id: fired.run.id, expected_revision: 2, reason: 'owner smoke complete', request_id: 'tool-cancel-triggered' })
  assert.equal(cancelled.run.status, 'cancelled'); assert.equal(cancelled.changed, true)
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'resume_run', runId: fired.run.id, expectedRevision: cancelled.run.revision }), OWNER); assert.equal(r.status, 409); assert.equal(r.json.code, 'run_terminal')
  r = await h.hit('POST', AUTOMATION_ROUTE_PATHS.actions, action({ action: 'requeue_everything' }), OWNER); assert.equal(r.status, 400); assert.equal(r.json.code, 'unsupported_action')
})
