// Per-agent controls integration: real tool registration + runtime bridge + authenticated routes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { TEAM_TOOL_NAMES, MEMBER_TOOL_NAMES } from '../lib/tool-names.js'
import { createAgentControlRoutes, AGENT_CONTROL_ROUTE_PATHS } from '../lib/agent-control-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir, readTeam, readMailbox, writeTeam, initialRunningRuntimeControl, PROCESS_RUNTIME_OWNER_ID } from '../lib/state.js'
const requireTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href)
const noop = () => {}

async function mount(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-controls-integration-'))
  const stateRoot = join(workspace, '.agent-teams')
  const host = new Context()
  const prompt = host.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await prompt.await()
  const tr = host.plugin(ToolRuntime, { mode: 'native' })
  await tr.await()
  const definitions = [], agents = [], followups = [], cancels = [], steers = [], drained = []
  const pluginCtx = {
    on: () => noop, effect: setup => setup(), logger: { warn: noop, debug: noop, info: noop },
    tools: { register: definition => definitions.push(definition) },
    agents: { get: id => agents.find(agent => agent.id === id), list: () => agents.slice() },
    llm: { async resolveCallConfig(config) { return config }, async listModels() { return [] } },
    subagents: { followup: async (...args) => { followups.push(args); return 'notice-id' }, drainChildren: async (parent, ids) => { drained.push(...ids) }, registerContinuableSetup: () => noop, rootOf: null },
  }
  const runtime = registerAgentTeamsTools(pluginCtx, { stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 0, maxMembers: 8 })
  let owned
  const business = host.plugin({ inject: ['tools'], apply(ctx) { owned = ctx; for (const definition of definitions) ctx.tools.register(definition); ctx.provide('agents', { list: () => agents }) } })
  await business.await()
  const createAgent = (id, status = 'idle') => {
    const events = []
    const agent = { id, status, options: { provider: 'deepseek-official', model: 'deepseek-chat' },
      session: { id, header: { cwd: workspace, seedLength: 0 }, events, inheritedEventCount: 0, get seq() { return events.length }, snapshotEvents: () => events.slice(), eventAt: index => events[index], requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }), append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event } },
      cancel(cause, opts) { cancels.push({ id, cause, opts }); this.status = 'idle' }, steer(message) { steers.push({ id, message }) }, whenIdle: async () => {},
    }
    agent.ctx = createScope(owned, agent).ctx
    agents.push(agent)
    return agent
  }
  let seq = 0
  const executeTool = (agent, name, args) => host.tools.execute({ name: 'agent_teams_' + name, arguments: args, callId: 'ctrl-' + (++seq), agent, signal: new AbortController().signal })
  const now = Date.now()
  const captain = createAgent('captain-1', 'running')
  const alice = createAgent('child-a', 'running')
  const team = { id: 'alpha', name: 'Alpha', captainSessionId: captain.id, createdAt: now, phase: 'running', taskSeq: 9, runtimeControl: initialRunningRuntimeControl(now),
    members: [{ id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: 'working' }],
    tasks: [{ id: 't1', subject: 'API', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: now, updatedAt: now }] }
  await createTeamDir(stateRoot, team)
  t.after(() => rm(workspace, { recursive: true, force: true }))
  return { workspace, stateRoot, host, runtime, captain, alice, executeTool, followups, cancels, steers, drained, teamId: 'alpha' }
}

function webHarness(getGate, register) {
  const routes = []
  const server = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, getGate)
  register(server)
  async function call(method, path, body) {
    const pathname = path.split('?')[0]
    const route = routes.find(item => item.path === pathname)
    if (!route) return { status: 404, text: '' }
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
    req.method = method; req.url = path; req.headers = {}
    const chunks = []; let status = 0, headers = {}
    const res = { writeHead(code, extra = {}) { status = code; headers = { ...headers, ...extra }; return res }, end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) } }
    await route.handler(req, res, undefined)
    const text = Buffer.concat(chunks).toString('utf8')
    let json; try { json = JSON.parse(text) } catch {}
    return { status, headers, text, json }
  }
  return { routes, call }
}

test('all control tools are exposed to captains only and tool results are wired to durable runtime state', async (t) => {
  const f = await mount(t)
  for (const name of ['agent_teams_stop_member', 'agent_teams_retry_task', 'agent_teams_retry_member', 'agent_teams_agent_controls']) {
    assert.ok(TEAM_TOOL_NAMES.includes(name), name + ' missing from stable API names')
    assert.ok(!MEMBER_TOOL_NAMES.includes(name), name + ' must not be exposed to members')
  }
  // The read-only snapshot works through the real tool schema and runtime bridge.
  const snapshot = await f.executeTool(f.captain, 'agent_controls', {})
  assert.equal(snapshot.isError, false, JSON.stringify(snapshot))
  assert.equal(snapshot.value.team_id, 'alpha')
  assert.equal(snapshot.value.members[0].member_name, 'alice')
  assert.equal(snapshot.value.members[0].can_stop, true)
  assert.equal(snapshot.value.members[0].can_retry, false, 'running work is not retryable')
  assert.equal(snapshot.value.tasks[0].task_id, 't1')
  // Stop through the model-facing tool: real cancellation and durable receipt.
  const stopped = await f.executeTool(f.captain, 'stop_member', { member_name: 'alice', reason: 'wrong path', request_id: 'tool-stop-1' })
  assert.equal(stopped.isError, false, JSON.stringify(stopped))
  assert.equal(stopped.value.cancelled_count, 1)
  assert.deepEqual(stopped.value.cancelled_task_ids, ['t1'])
  assert.equal(stopped.value.replayed, false)
  assert.equal(f.cancels.length, 1)
  assert.equal(f.cancels[0].id, 'child-a')
  assert.deepEqual(f.drained, ['child-a'])
  assert.equal(f.steers.length, 0, 'stop sends a durable queued notice, not a steer')
  assert.equal(f.followups.length, 1, 'the interrupted member receives one queued control notice')
  assert.equal(f.followups[0][1], 'child-a')
  assert.match(f.followups[0][2][0].text, /Do not continue cancelled tasks/)
  const replay = await f.executeTool(f.captain, 'stop_member', { member_name: 'alice', reason: 'wrong path', request_id: 'tool-stop-1' })
  assert.equal(replay.isError, false, JSON.stringify(replay))
  assert.equal(replay.value.replayed, true)
  assert.equal(f.cancels.length, 1)
  let disk = await readTeam(f.stateRoot, 'alpha')
  assert.equal(disk.tasks[0].status, 'cancelled')
  assert.equal(disk.tasks[0].attemptId, undefined)
  assert.equal(disk.tasks[0].output, 'wrong path')
  assert.equal(disk.controlReceipts.length, 1)
  assert.equal(disk.controlReceipts[0].requestId, 'tool-stop-1')
  // A cancelled attempt cannot be updated by the stopped member with its old capability.
  const late = await f.executeTool(f.alice, 'update_task', { task_id: 't1', status: 'completed', attempt_id: 'att-a1', output: 'late' })
  assert.equal(late.isError, true)
  assert.equal((await readTeam(f.stateRoot, 'alpha')).tasks[0].status, 'cancelled')
  // The post-stop snapshot reflects ineligible stop and retryable cancelled task.
  const after = await f.executeTool(f.captain, 'agent_controls', {})
  assert.equal(after.isError, false, JSON.stringify(after))
  assert.equal(after.value.members[0].can_stop, false)
  assert.equal(after.value.tasks[0].can_retry, true)
  assert.equal(after.value.tasks[0].status, 'cancelled')
})

test('authenticated control routes enforce host auth and map results/errors without leaking internals', async (t) => {
  const f = await mount(t)
  const gate = { current: undefined }
  const routes = createAgentControlRoutes({ runtime: f.runtime, warn: noop, resolveTeamTarget: async (sessionId, teamId) => sessionId === f.captain.id && teamId === 'alpha' ? { workspace: f.workspace, stateRoot: f.stateRoot, captain: f.captain } : undefined })
  const harness = webHarness(() => gate.current, server => { for (const route of routes) server.register({ kind: 'exact', path: route.path, handler: route.handler }) })
  const call = harness.call
  assert.deepEqual(routes.map(x => x.path), [...AGENT_CONTROL_ROUTE_PATHS])
  assert.ok(harness.routes.every(route => route.auth === 'required'))
  // Authentication gates every route, including reads.
  for (const path of [AGENT_CONTROL_ROUTE_PATHS[1] + '?sessionId=captain-1&teamId=alpha', AGENT_CONTROL_ROUTE_PATHS[0], AGENT_CONTROL_ROUTE_PATHS[2], AGENT_CONTROL_ROUTE_PATHS[3], AGENT_CONTROL_ROUTE_PATHS[4]]) {
    const method = path === AGENT_CONTROL_ROUTE_PATHS[1] + '?sessionId=captain-1&teamId=alpha' ? 'GET' : 'POST'
    gate.current = undefined
    let r = await call(method, path)
    assert.equal(r.status, 503, path)
    gate.current = { requestRejection: () => 401 }
    r = await call(method, path)
    assert.equal(r.status, 401, path)
    gate.current = { requestRejection: () => 403 }
    r = await call(method, path)
    assert.equal(r.status, 403, path)
  }
  assert.equal(f.cancels.length, 0, 'unauthenticated calls never mutate')
  assert.equal(f.steers.length, 0)
  gate.current = { requestRejection: () => undefined }
  let r = await call('GET', '/plugins/dsh-agent-teams/agent-controls?sessionId=captain-1&teamId=alpha')
  assert.equal(r.status, 200, r.text)
  assert.equal(r.headers['cache-control'], 'no-store')
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.members[0].stop.eligible, true)
  assert.equal((await call('GET', '/plugins/dsh-agent-teams/agent-controls?sessionId=captain-1&teamId=alpha&messageLimit=0')).status, 400)
  r = await call('GET', '/plugins/dsh-agent-teams/agent-controls?sessionId=other&teamId=alpha')
  assert.equal(r.status, 404); assert.equal(r.json.code, 'team_not_found')
  const stopBody = { sessionId: 'captain-1', teamId: 'alpha', memberName: 'alice', reason: 'wrong direction', requestId: 'route-stop-1' }
  r = await call('POST', '/plugins/dsh-agent-teams/stop-member', stopBody)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.cancelledCount, 1)
  assert.equal(r.json.replayed, false)
  assert.equal(r.json.interrupted, true)
  assert.equal(f.cancels.length, 1)
  assert.equal((await call('POST', '/plugins/dsh-agent-teams/stop-member', stopBody)).json.replayed, true)
  assert.equal(f.cancels.length, 1, 'stop replay is side-effect free')
  r = await call('POST', '/plugins/dsh-agent-teams/message', { sessionId: 'captain-1', teamId: 'alpha', to: 'alice', content: 'hello', requestId: 5 })
  assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_request_id')
  const retryBody = { sessionId: 'captain-1', teamId: 'alpha', taskId: 't1', reason: 'retry through route', requestId: 'route-retry-1' }
  r = await call('POST', '/plugins/dsh-agent-teams/retry-task', retryBody)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.replayed, false)
  assert.equal(r.json.task.attempt, 2)
  assert.equal(r.json.task.status, 'claimed')
  const retryReplay = await call('POST', '/plugins/dsh-agent-teams/retry-task', retryBody)
  assert.equal(retryReplay.status, 200, retryReplay.text)
  assert.equal(retryReplay.json.replayed, true)
  assert.deepEqual(retryReplay.json.task, r.json.task)
  r = await call('POST', '/plugins/dsh-agent-teams/retry-task', { ...retryBody, taskId: 'missing', requestId: 'route-retry-missing' })
  assert.equal(r.status, 404, r.text); assert.equal(r.json.code, 'task_not_found')
  assert.equal(r.headers['cache-control'] ?? 'no-store', 'no-store')
  // Unexpected runtime failures must not leak internal paths/messages to the browser.
  const failing = createAgentControlRoutes({ runtime: { ...f.runtime, retryTask: async () => { throw new Error('C:/private/secret-host-path') } }, warn: noop, resolveTeamTarget: async () => ({ workspace: f.workspace, stateRoot: f.stateRoot }) })
  const failingHarness = webHarness(() => ({ requestRejection: () => undefined }), server => { for (const route of failing) server.register({ kind: 'exact', path: route.path, handler: route.handler }) })
  const failed = await failingHarness.call('POST', '/plugins/dsh-agent-teams/retry-task', { sessionId: 'captain-1', teamId: 'alpha', taskId: 't1' })
  assert.equal(failed.status, 500)
  assert.equal(failed.json.code, 'internal_error')
  assert.doesNotMatch(failed.text, /private|secret-host-path/)
})
