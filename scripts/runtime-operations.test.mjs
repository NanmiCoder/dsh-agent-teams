// Runtime operations contract: real ResourceGovernor + durable coordinator + HTTP mapping.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { RuntimeOperations, RuntimeOperationsError } from '../lib/runtime-operations.js'
import { ResourceGovernorConfigError, ResourceGovernorInputError } from '../lib/resource-governor.js'
import { createOperationsRoute, OPERATIONS_ROUTE_PATH } from '../lib/runtime-operations-routes.js'
import { createTeamDir, writeTeam } from '../lib/state.js'
import { canonicalTeamWorkspace, hasWorktreeWorkspaceBinding } from '../lib/workspace-identity.js'
import { WorktreeError } from '../lib/worktree-isolation.js'
import { registerAgentTeamsTools } from '../lib/tools.js'
const ZERO = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
const noop = () => {}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, limitMs = 3500) {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) { if (predicate()) return true; await delay(25) }
  return predicate()
}
async function fixture(t, label, names = ['alice'], clock = { now: 1000000 }) {
  const workspace = canonicalTeamWorkspace(mkdtempSync(join(tmpdir(), 'agent-ops-' + label + '-')))
  const stateRoot = join(workspace, '.agent-teams')
  const started = clock.now
  const team = {
    id: 'alpha', name: 'Alpha', captainSessionId: 'captain-1', createdAt: started, phase: 'running', taskSeq: names.length,
    members: names.map((name, i) => ({ id: 'child-' + name[0], name, role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: started, status: 'working' })),
    tasks: names.map((name, i) => ({ id: 't' + (i + 1), subject: 'Task for ' + name, status: 'in_progress', assignee: name, dependencies: [], attempt: 1, attemptId: 'att-' + name + '-1', createdAt: started, updatedAt: started })),
  }
  await createTeamDir(stateRoot, team)
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return { workspace, stateRoot, team, clock }
}
function deps(clock, totals = new Map(), stops = [], warnings = []) {
  return {
    now: () => clock.now,
    async readTokenTotals(id) { return totals.get(id) },
    async stopMember(...args) { stops.push(args) },
    warn(message) { warnings.push(message) },
  }
}
function memberOf(result, id) { return result.governance.members.find(member => member.memberId === id) }

test('runtime operations validates configuration and exposes honest unlimited and disabled defaults', async (t) => {
  assert.throws(() => new RuntimeOperations({ budgets: { teamDefaults: { maxTokens: 0 } } }, deps({ now: 1 })), ResourceGovernorConfigError)
  assert.throws(() => new RuntimeOperations({ pollIntervalMs: 49 }, deps({ now: 1 })), TypeError)
  assert.throws(() => new RuntimeOperations({ worktrees: { enabled: true, timeoutMs: 0 } }, deps({ now: 1 })), WorktreeError)
  const f = await fixture(t, 'defaults', ['alice', 'bob'])
  const ops = new RuntimeOperations({}, deps(f.clock))
  await ops.onMemberDispatch(f.workspace, 'alpha', { ...f.team.members[0], id: '' }, 'att-empty-id')
  assert.equal((await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })).governance.members.length, 0, 'a not-yet-spawned member has no durable child id to govern')
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-a-1')
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[1], 'att-b-1')
  const snap = await ops.operationsSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(snap.version, 1)
  assert.equal(snap.budgets.configured, false)
  assert.equal(snap.budgets.governance.summary.ok, 2)
  assert.equal(snap.budgets.governance.members[0].budget.maxTokens, null)
  assert.equal(snap.budgets.governance.members[0].cost.kind, 'estimate')
  assert.equal(snap.budgets.governance.members[0].cost.estimatedUsd, null)
  assert.deepEqual(snap.worktrees, { enabled: false, selection: 'disabled', selectedMembers: [], entries: [], recovery: null, enabledInRepository: false })
  const ticked = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: f.clock.now + 100 })
  assert.equal(ticked.governance.actions.length, 0)
  assert.deepEqual(ticked.enforcedActionIds, [])
  await assert.rejects(() => ops.worktreeSnapshot({ workspace: '/', teamId: 'alpha' }), error => error instanceof RuntimeOperationsError && error.code === 'team_not_found' && error.status === 404)
  await assert.rejects(() => ops.prepareWorktreeIntegration({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'release' }), error => error instanceof RuntimeOperationsError && error.code === 'worktrees_disabled' && error.status === 409)
  assert.equal(existsSync(join(f.stateRoot, 'alpha', 'operations-governance.json')), true)
})

test('budget warning and exhaustion stop only the offending member, persist telemetry, and reset on a new epoch', async (t) => {
  const f = await fixture(t, 'enforce', ['alice', 'bob'])
  const totals = new Map(), stops = [], warnings = []
  const ops = new RuntimeOperations({ budgets: { warningRatio: 0.5, teamDefaults: { maxTokens: 100, maxWallTimeMs: 10000000 } }, pollIntervalMs: 60000 }, deps(f.clock, totals, stops, warnings))
  t.after(() => ops.dispose())
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-alice-1')
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[1], 'att-bob-1')
  totals.set('child-a', { uncachedInputTokens: 20, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 5 })
  totals.set('child-b', { uncachedInputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const warned = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: f.clock.now + 100 })
  assert.equal(memberOf(warned, 'child-a').state, 'warning')
  assert.deepEqual([...memberOf(warned, 'child-a').reasons], ['token'])
  assert.equal(memberOf(warned, 'child-a').usage.totalTokens, 50)
  assert.equal(memberOf(warned, 'child-a').cost.estimatedUsd, null, 'no rates means no fabricated price')
  assert.equal(memberOf(warned, 'child-b').state, 'ok')
  assert.equal(warned.governance.summary.warning, 1)
  assert.equal(warned.governance.summary.ok, 1)
  assert.equal(warned.governance.actions.length, 0, 'a warning never stops')
  assert.equal(stops.length, 0)
  totals.set('child-a', { uncachedInputTokens: 30, outputTokens: 40, cacheReadTokens: 20, cacheWriteTokens: 10 })
  const exhausted = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: f.clock.now + 200 })
  assert.equal(exhausted.governance.actions.length, 1)
  const action = exhausted.governance.actions[0]
  assert.equal(action.id, 'stop-member:child-a:epoch-0')
  assert.equal(action.kind, 'stop_member')
  assert.equal(action.scope, 'member')
  assert.deepEqual(action.target, { memberId: 'child-a', taskId: 't1' })
  assert.deepEqual([...action.reasons], ['token'])
  assert.deepEqual(exhausted.enforcedActionIds, ['child-a'])
  assert.equal(stops.length, 1)
  assert.equal(stops[0][0].id, action.id)
  assert.equal(stops[0][1], 'alpha')
  assert.equal(stops[0][2], 'alice')
  assert.equal(stops[0][3], f.workspace)
  assert.equal(memberOf(exhausted, 'child-a').terminal, false, 'the tick snapshot is the pre-enforcement proposal')
  assert.equal(memberOf(exhausted, 'child-a').usage.totalTokens, 100)
  assert.equal(memberOf(exhausted, 'child-b').state, 'ok')
  assert.equal(memberOf(exhausted, 'child-b').terminal, false)
  assert.equal(exhausted.governance.actions.length, 1, 'tick result reports the proposal once; post-settlement snapshot proposes none')
  const after = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha', nowMs: f.clock.now + 300 })
  assert.equal(after.governance.members.length, 2)
  assert.equal(after.governance.actions.length, 0)
  assert.equal(after.governance.summary.terminal, 1)
  assert.equal(after.governance.summary.ok, 1)
  assert.equal(memberOf(after, 'child-a').terminal, true, 'successful stop is followed by settlement')
  assert.equal(memberOf(after, 'child-b').usage.totalTokens, 10)
  assert.deepEqual(after.enforcement.executedActionIds, [action.id])
  const polledAgain = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: f.clock.now + 400 })
  assert.equal(polledAgain.governance.actions.length, 0)
  assert.equal(polledAgain.enforcedActionIds.length, 0)
  assert.equal(stops.length, 1, 'terminal member is never stopped twice')
  await ops.onMemberSettled(f.workspace, 'alpha', 'bob', 'completed')
  const bobDone = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(bobDone, 'child-b').terminal, true)
  assert.equal(bobDone.governance.actions.length, 0)
  const sidecar = JSON.parse(readFileSync(join(f.stateRoot, 'alpha', 'operations-governance.json'), 'utf8'))
  assert.equal(sidecar.version, 1)
  assert.equal(sidecar.telemetry.find(entry => entry.memberId === 'child-a').totals.outputTokens, 40)
  // A new attempt resets the member's budget epoch while cumulative host totals stay monotonic.
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-alice-2')
  const reset = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(reset, 'child-a').terminal, false)
  assert.equal(memberOf(reset, 'child-a').epoch, 1)
  assert.equal(memberOf(reset, 'child-a').usage.totalTokens, 0)
  totals.set('child-a', { uncachedInputTokens: 30, outputTokens: 45, cacheReadTokens: 20, cacheWriteTokens: 10 })
  const second = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: f.clock.now + 500 })
  assert.equal(memberOf(second, 'child-a').usage.totalTokens, 5, 'only the new delta is charged to the new epoch')
  assert.equal(memberOf(second, 'child-a').state, 'ok')
  assert.equal(stops.length, 1)
  assert.deepEqual(warnings, [])
})

test('genuine liveness transitions, parked idle work, terminal outcomes and stall deadlines', async (t) => {
  const f = await fixture(t, 'liveness', ['alice'])
  const stops = []
  const ops = new RuntimeOperations({ budgets: { teamDefaults: { maxTokens: 1000, stallTimeoutMs: 1000, stallGraceMs: 500, maxWallTimeMs: 10000000 } }, pollIntervalMs: 60000 }, deps(f.clock, new Map(), stops))
  t.after(() => ops.dispose())
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-1')
  const t0 = f.clock.now
  f.clock.now = t0 + 200
  await ops.onMemberStatus(f.workspace, 'alpha', 'child-a', 'running')
  let snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, false)
  assert.equal(memberOf(snap, 'child-a').timing.lastProgressAtMs, t0 + 200)
  assert.equal(memberOf(snap, 'child-a').timing.lastHeartbeatAtMs, t0 + 200)
  // An idle child that still owns open work is parked/resumable, not failed.
  f.clock.now = t0 + 700
  await ops.onMemberStatus(f.workspace, 'alpha', 'child-a', 'idle')
  snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, false)
  assert.equal(memberOf(snap, 'child-a').timing.lastProgressAtMs, t0 + 700)
  const parked = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: t0 + 1700 })
  assert.equal(memberOf(parked, 'child-a').state, 'warning')
  assert.deepEqual([...memberOf(parked, 'child-a').reasons], ['stalled'])
  assert.equal(stops.length, 0)
  // Completing the task makes the next genuine idle transition terminal.
  await writeTeam(f.stateRoot, { ...f.team, tasks: f.team.tasks.map(task => ({ ...task, status: 'completed', updatedAt: t0 + 1800 })) })
  f.clock.now = t0 + 1800
  await ops.onMemberStatus(f.workspace, 'alpha', 'child-a', 'idle')
  snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, true)
  assert.equal(snap.governance.actions.length, 0, 'completed member proposes no stop even while a historical warning remains visible')
  f.clock.now = t0 + 1900
  await ops.onMemberStatus(f.workspace, 'alpha', 'child-a', 'running')
  snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').timing.lastProgressAtMs, t0 + 700, 'terminal observation cannot revive a member or move progress')
  // A new retry epoch, then idle after the host marked it stopping => cancelled outcome.
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-2')
  await writeTeam(f.stateRoot, { ...f.team, members: f.team.members.map(member => ({ ...member, stopping: true })) })
  f.clock.now = t0 + 2100
  await ops.onMemberStatus(f.workspace, 'alpha', 'child-a', 'idle')
  snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, true)
  assert.equal(memberOf(snap, 'child-a').epoch, 1)
  // Explicit settlement is terminal and suppresses proposals; no stop RPC is needed.
  await writeTeam(f.stateRoot, f.team)
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-3')
  await ops.onMemberSettled(f.workspace, 'alpha', 'alice', 'failed')
  snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, true)
  assert.equal(memberOf(snap, 'child-a').epoch, 2)
  // Fresh epoch: actual elapsed time beyond hard stall deadline triggers one member-scoped stop.
  f.clock.now = t0 + 2300
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-4')
  f.clock.now = t0 + 2500
  await ops.onMemberStatus(f.workspace, 'alpha', 'child-a', 'running')
  const soft = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: t0 + 3500 })
  assert.equal(memberOf(soft, 'child-a').state, 'warning')
  assert.deepEqual([...memberOf(soft, 'child-a').reasons], ['stalled'])
  assert.equal(soft.governance.actions.length, 0)
  const beforeDeadline = f.clock.now = t0 + 3999
  const stillSoft = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha', nowMs: beforeDeadline })
  assert.equal(memberOf(stillSoft, 'child-a').state, 'warning')
  const hardNow = t0 + 4000
  const hard = await ops.tickGovernance({ workspace: f.workspace, teamId: 'alpha', nowMs: hardNow })
  assert.equal(hard.governance.actions.length, 1)
  assert.deepEqual([...hard.governance.actions[0].reasons], ['stalled'])
  assert.equal(hard.governance.actions[0].id, 'stop-member:child-a:epoch-3')
  assert.deepEqual(hard.enforcedActionIds, ['child-a'])
  assert.equal(stops.length, 1)
  assert.equal(stops[0][2], 'alice')
})

test('durable sidecar restores governor state and token snapshots across restart without double charging', async (t) => {
  const f = await fixture(t, 'restart', ['alice'])
  const totals = new Map([['child-a', { uncachedInputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }]])
  const stops = []
  const config = { budgets: { warningRatio: 0.25, teamDefaults: { maxTokens: 100, maxWallTimeMs: 10000000 } }, pollIntervalMs: 60000 }
  const first = new RuntimeOperations(config, deps(f.clock, totals, stops))
  await first.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-1')
  let tick = await first.tickGovernance({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(tick, 'child-a').state, 'warning')
  assert.equal(memberOf(tick, 'child-a').usage.totalTokens, 25)
  assert.equal(memberOf(tick, 'child-a').usage.eventCount, 1)
  first.dispose()
  f.clock.now += 100
  const second = new RuntimeOperations(config, deps(f.clock, totals, stops))
  t.after(() => second.dispose())
  let snap = await second.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').usage.totalTokens, 25)
  assert.equal(memberOf(snap, 'child-a').state, 'warning')
  assert.equal(memberOf(snap, 'child-a').epoch, 0)
  tick = await second.tickGovernance({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(tick, 'child-a').usage.totalTokens, 25, 'unchanged cumulative totals add no second charge')
  assert.equal(memberOf(tick, 'child-a').usage.eventCount, 1)
  assert.equal(stops.length, 0)
  totals.set('child-a', { uncachedInputTokens: 30, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 })
  tick = await second.tickGovernance({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(tick, 'child-a').usage.totalTokens, 50)
  totals.set('child-a', { uncachedInputTokens: 60, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 })
  tick = await second.tickGovernance({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(tick, 'child-a').usage.totalTokens, 100)
  assert.equal(tick.enforcedActionIds.length, 1)
  assert.equal(stops.length, 1)
  second.dispose()
  const third = new RuntimeOperations(config, deps(f.clock, totals, stops))
  t.after(() => third.dispose())
  snap = await third.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, true)
  assert.equal(memberOf(snap, 'child-a').usage.totalTokens, 100)
  tick = await third.tickGovernance({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(tick.enforcedActionIds.length, 0)
  assert.equal(stops.length, 1, 'restart never repeats a settled stop')
})

test('corrupt or incompatible durable governance fails closed and is not silently reset', async (t) => {
  const f = await fixture(t, 'corrupt', ['alice'])
  const file = join(f.stateRoot, 'alpha', 'operations-governance.json')
  writeFileSync(file, '{not json', 'utf8')
  const ops = new RuntimeOperations({ budgets: { teamDefaults: { maxTokens: 100 } } }, deps(f.clock))
  t.after(() => ops.dispose())
  await assert.rejects(() => ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' }), error => error instanceof RuntimeOperationsError && error.code === 'governance_state_corrupt' && error.status === 409)
  assert.equal(readFileSync(file, 'utf8'), '{not json')
  writeFileSync(file, JSON.stringify({ version: 99, governor: {} }), 'utf8')
  const other = new RuntimeOperations({ budgets: { teamDefaults: { maxTokens: 100 } } }, deps(f.clock))
  await assert.rejects(() => other.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' }), error => error instanceof RuntimeOperationsError && error.code === 'governance_state_corrupt')
  await assert.rejects(() => ops.tickGovernance({ workspace: f.workspace, teamId: 'missing' }), error => error.code === 'team_not_found' && error.status === 404)
})

test('periodic polling enforces an exhausted member without a manual tick', async (t) => {
  const f = await fixture(t, 'timer', ['alice'])
  f.clock.now = Date.now()
  const totals = new Map([['child-a', { uncachedInputTokens: 12, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }]])
  const stops = [], warnings = []
  const ops = new RuntimeOperations({ budgets: { teamDefaults: { maxTokens: 10 } }, pollIntervalMs: 50 }, { readTokenTotals: async id => totals.get(id), stopMember: async (...args) => { stops.push(args) }, warn: message => warnings.push(message) })
  t.after(() => ops.dispose())
  await ops.onMemberDispatch(f.workspace, 'alpha', f.team.members[0], 'att-timer')
  ops.start()
  assert.equal(await waitFor(() => stops.length === 1), true, JSON.stringify(warnings))
  assert.equal(stops[0][0].id, 'stop-member:child-a:epoch-0')
  assert.equal(stops[0][2], 'alice')
  const snap = await ops.budgetSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(memberOf(snap, 'child-a').terminal, true)
  assert.equal(snap.enforcement.lastTickError, undefined)
  assert.ok(snap.enforcement.lastTickAtMs >= f.clock.now)
})
async function invokeRoute(handler, method, url, body) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method; req.url = url; req.headers = {}
  const chunks = []; let status = 0, headers = {}
  const res = { writeHead(code, extra = {}) { status = code; headers = { ...headers, ...extra }; return res }, end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) } }
  await handler(req, res)
  const text = Buffer.concat(chunks).toString('utf8')
  let json; try { json = JSON.parse(text) } catch { /* plain error */ }
  return { status, headers, text, json }
}

test('operations route is captain-resolved, maps every action, and hides internal failures', async () => {
  assert.equal(OPERATIONS_ROUTE_PATH, '/plugins/dsh-agent-teams/operations')
  const calls = [], resolutions = [], warnings = []
  let fail
  const runtime = {}
  for (const name of ['operationsSnapshot', 'checkpointWorktree', 'prepareWorktreeIntegration', 'integrateWorktree', 'cleanupWorktree', 'recoverWorktrees']) {
    runtime[name] = async input => { calls.push([name, input]); if (fail !== undefined) throw fail; return { ok: name, input } }
  }
  const handler = createOperationsRoute({ runtime, resolveTeamTarget: async (sessionId, teamId) => { resolutions.push([sessionId, teamId]); return sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: 'C:\\work\\alpha', stateRoot: 'C:\\work\\alpha\\.agent-teams' } : undefined }, warn: message => warnings.push(message) })
  let response = await invokeRoute(handler, 'GET', OPERATIONS_ROUTE_PATH)
  assert.equal(response.status, 400); assert.equal(response.json.code, 'invalid_request'); assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(resolutions.length, 0, 'missing session/team is rejected before lookup')
  response = await invokeRoute(handler, 'GET', OPERATIONS_ROUTE_PATH + '?sessionId=intruder&teamId=alpha')
  assert.equal(response.status, 404); assert.equal(response.json.code, 'team_not_found'); assert.equal(calls.length, 0)
  response = await invokeRoute(handler, 'GET', OPERATIONS_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha&includeRemoved=true')
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store'); assert.match(response.headers['content-type'], /^application\/json/)
  assert.deepEqual(resolutions, [['intruder', 'alpha'], ['captain-1', 'alpha']])
  assert.deepEqual(calls.pop(), ['operationsSnapshot', { workspace: 'C:\\work\\alpha', teamId: 'alpha', includeRemoved: true }])
  response = await invokeRoute(handler, 'DELETE', OPERATIONS_ROUTE_PATH)
  assert.equal(response.status, 405); assert.equal(response.headers.allow, 'GET, POST'); assert.equal(response.json.code, 'method_not_allowed')
  response = await invokeRoute(handler, 'POST', OPERATIONS_ROUTE_PATH, '{broken')
  assert.equal(response.status, 400); assert.equal(response.json.code, 'invalid_request')
  response = await invokeRoute(handler, 'POST', OPERATIONS_ROUTE_PATH, { teamId: 'alpha', action: 'recover' })
  assert.equal(response.status, 400); assert.equal(response.json.code, 'invalid_request')
  response = await invokeRoute(handler, 'POST', OPERATIONS_ROUTE_PATH, { sessionId: 'intruder', teamId: 'alpha', action: 'recover' })
  assert.equal(response.status, 404); assert.equal(response.json.code, 'team_not_found'); assert.equal(calls.length, 0)
  const post = async body => invokeRoute(handler, 'POST', OPERATIONS_ROUTE_PATH, { sessionId: 'captain-1', teamId: 'alpha', ...body })
  const workspace = 'C:\\work\\alpha'
  response = await post({ action: 'checkpoint', worktreeId: 'wt-1', message: 'save progress' })
  assert.equal(response.status, 200); assert.deepEqual(calls.pop(), ['checkpointWorktree', { workspace, teamId: 'alpha', worktreeId: 'wt-1', message: 'save progress' }])
  response = await post({ action: 'plan_integration', memberName: 'alice', target: 'release', expectedTargetCommit: 'abc' })
  assert.equal(response.status, 200); assert.deepEqual(calls.pop(), ['prepareWorktreeIntegration', { workspace, teamId: 'alpha', memberName: 'alice', target: 'release', expectedTargetCommit: 'abc' }])
  response = await post({ action: 'integrate', worktreeId: 'wt-1', target: 'release', expectedTargetCommit: 'abc', message: 'merge reviewed' })
  assert.equal(response.status, 200); assert.deepEqual(calls.pop(), ['integrateWorktree', { workspace, teamId: 'alpha', worktreeId: 'wt-1', target: 'release', expectedTargetCommit: 'abc', message: 'merge reviewed' }])
  response = await post({ action: 'cleanup', memberName: 'alice', force: true })
  assert.equal(response.status, 200); assert.deepEqual(calls.pop(), ['cleanupWorktree', { workspace, teamId: 'alpha', memberName: 'alice', force: true }])
  response = await post({ action: 'cleanup', worktreeId: 'wt-1' })
  assert.equal(response.status, 200); assert.deepEqual(calls.pop(), ['cleanupWorktree', { workspace, teamId: 'alpha', worktreeId: 'wt-1' }])
  response = await post({ action: 'recover' })
  assert.equal(response.status, 200); assert.deepEqual(calls.pop(), ['recoverWorktrees', { workspace, teamId: 'alpha' }])
  const before = calls.length
  for (const bad of [{ action: 'checkpoint', force: true }, { action: 'cleanup', force: 'yes' }, { action: 'plan_integration' }, { action: 'integrate', target: 42 }, { action: 'checkpoint', message: 'x'.repeat(10001) }, { action: 'nuke' }]) {
    response = await post(bad); assert.equal(response.status, 400, JSON.stringify(bad)); assert.equal(calls.length, before, 'invalid input never reaches operations: ' + JSON.stringify(bad))
  }
  assert.equal((await post({ action: 'plan_integration', target: '   ' })).json.code, 'invalid_request')
  assert.equal((await post({ action: 'nuke' })).json.code, 'invalid_action')
  for (const [error, status, code] of [[new RuntimeOperationsError('member_active', 'busy', 409), 409, 'member_active'], [new ResourceGovernorInputError('bad token delta'), 400, 'invalid_input'], [new WorktreeError('invalid_input', 'bad arg'), 400, 'invalid_input'], [new WorktreeError('worktree_not_found', 'missing'), 404, 'worktree_not_found'], [new WorktreeError('worktree_unmerged', 'unmerged'), 409, 'worktree_unmerged'], [new WorktreeError('git_command_failed', 'git exploded'), 422, 'git_command_failed']]) {
    fail = error; response = await post({ action: 'checkpoint', worktreeId: 'wt-1' }); fail = undefined
    assert.equal(response.status, status, error.message); assert.equal(response.json.code, code); assert.equal(response.headers['cache-control'], 'no-store')
  }
  fail = new Error('secret C:\\Users\\private\\token leaked in internal stack')
  response = await post({ action: 'checkpoint', worktreeId: 'wt-1' }); fail = undefined
  assert.equal(response.status, 500); assert.equal(response.json.code, 'internal_error'); assert.equal(response.json.error, 'operations request failed'); assert.equal(response.text.includes('secret'), false)
  assert.equal(warnings.some(message => message.includes('secret')), true, 'the operator warning keeps diagnostics server-side')
})

async function gitOpsFixture(t, label, names = ['alice', 'bob', 'carol']) {
  const f = await fixture(t, 'git-' + label, names)
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(f.workspace, 'init', '-b', 'main')
  git(f.workspace, 'config', 'user.name', 'Agent Teams Test')
  git(f.workspace, 'config', 'user.email', 'agent-teams-test@local')
  git(f.workspace, 'config', 'commit.gpgsign', 'false')
  git(f.workspace, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(f.workspace, 'README.md'), 'runtime operations fixture\n')
  mkdirSync(join(f.workspace, 'src'), { recursive: true })
  writeFileSync(join(f.workspace, 'src', 'app.txt'), 'base\n')
  git(f.workspace, 'add', 'README.md', 'src/app.txt')
  git(f.workspace, 'commit', '-m', 'base')
  const base = git(f.workspace, 'rev-parse', 'HEAD')
  assert.match(base, /^[0-9a-f]{40,64}$/)
  return { ...f, git, base }
}

test('runtime worktrees provision concurrently selected members from captured base and leave a dirty primary checkout untouched', async (t) => {
  const f = await gitOpsFixture(t, 'concurrent')
  const primaryHead = f.git(f.workspace, 'rev-parse', 'HEAD')
  writeFileSync(join(f.workspace, 'src', 'app.txt'), 'primary user edit\n')
  writeFileSync(join(f.workspace, 'staged.txt'), 'primary staged work\n')
  f.git(f.workspace, 'add', 'staged.txt')
  writeFileSync(join(f.workspace, 'untracked.txt'), 'primary untracked work\n')
  const trackedBefore = f.git(f.workspace, 'status', '--porcelain', '--untracked-files=no')
  const unstagedBefore = f.git(f.workspace, 'diff', '--', 'src/app.txt')
  const stagedBefore = f.git(f.workspace, 'diff', '--cached', '--name-only')
  const audit = [], warnings = []
  const ops = new RuntimeOperations({ stateDir: '.agent-teams', worktrees: { enabled: true, members: ['alice', 'bob'], onAudit: event => audit.push(event) } }, deps(f.clock, new Map(), [], warnings))
  t.after(() => ops.dispose())
  const fresh = f.team.members.map(member => ({ ...member, id: '' }))
  const [alice, bob, carol] = await Promise.all([ops.ensureMemberWorktree(f.workspace, f.team, fresh[0]), ops.ensureMemberWorktree(f.workspace, f.team, fresh[1]), ops.ensureMemberWorktree(f.workspace, f.team, fresh[2])])
  assert.equal(carol, undefined, 'a member outside the explicit selection keeps its caller-chosen cwd')
  assert.equal(alice.record.state, 'ready'); assert.equal(bob.record.state, 'ready')
  assert.notEqual(alice.record.path, f.workspace); assert.notEqual(bob.record.path, f.workspace); assert.notEqual(alice.record.path.toLowerCase(), bob.record.path.toLowerCase())
  assert.notEqual(alice.record.id, bob.record.id); assert.notEqual(alice.record.branch, bob.record.branch)
  for (const member of [alice, bob]) {
    assert.equal(member.record.baseCommit, f.base); assert.equal(member.record.headCommit, f.base)
    assert.equal(readFileSync(join(member.record.path, 'src', 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'base\n')
    assert.equal(readFileSync(join(member.record.path, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'runtime operations fixture\n')
    assert.equal(existsSync(join(member.record.path, 'staged.txt')), false, 'staged primary work is not copied')
    assert.equal(existsSync(join(member.record.path, 'untracked.txt')), false, 'untracked primary work is not copied')
    assert.equal(existsSync(join(member.record.path, '.agent-teams')), false, 'runtime state is not part of the captured tree')
    assert.equal(f.git(member.record.path, 'symbolic-ref', '--short', 'HEAD'), member.record.branch)
    assert.equal(f.git(member.record.path, 'status', '--porcelain'), '')
  }
  assert.equal(alice.binding.worktreeId, alice.record.id); assert.equal(alice.binding.memberName, 'alice')
  assert.equal(alice.binding.memberId, undefined, 'binding is initially child-id agnostic')
  assert.equal(ops.bindChildMember(f.workspace, alice.binding, 'child-a').memberId, 'child-a')
  assert.equal(ops.bindChildMember(f.workspace, alice.binding, '  ').memberId, undefined, 'blank host ids are ignored')
  assert.equal(hasWorktreeWorkspaceBinding(alice.record.path), true)
  const again = await ops.ensureMemberWorktree(f.workspace, f.team, fresh[0])
  assert.equal(again.record.id, alice.record.id, 'redelivery reuses the durable ready record instead of creating a second tree')
  const snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(snapshot.enabled, true); assert.equal(snapshot.selection, 'explicit'); assert.deepEqual(snapshot.selectedMembers, ['alice', 'bob'])
  assert.equal(snapshot.entries.length, 2)
  assert.deepEqual(snapshot.entries.map(entry => entry.memberName).sort(), ['alice', 'bob'])
  for (const entry of snapshot.entries) { assert.equal(entry.status.clean, true); assert.equal(entry.status.aheadOfBase, 0); assert.equal(entry.statusError, undefined) }
  assert.equal(audit.filter(event => event.action === 'provision.ready').length, 2); assert.equal(audit.some(event => event.action.startsWith('cleanup.')), false)
  assert.deepEqual(warnings, [])
  assert.equal(f.git(f.workspace, 'rev-parse', 'HEAD'), primaryHead)
  assert.equal(f.git(f.workspace, 'status', '--porcelain', '--untracked-files=no'), trackedBefore)
  assert.equal(f.git(f.workspace, 'diff', '--', 'src/app.txt'), unstagedBefore)
  assert.equal(f.git(f.workspace, 'diff', '--cached', '--name-only'), stagedBefore)
  assert.equal(readFileSync(join(f.workspace, 'src', 'app.txt'), 'utf8'), 'primary user edit\n')
  assert.equal(readFileSync(join(f.workspace, 'staged.txt'), 'utf8'), 'primary staged work\n')
  assert.equal(readFileSync(join(f.workspace, 'untracked.txt'), 'utf8'), 'primary untracked work\n')
})

test('runtime worktree operations checkpoint, guard integration targets, merge cleanly, and refuse conflicts without partial changes', async (t) => {
  const f = await gitOpsFixture(t, 'flow', ['alice', 'bob'])
  const primaryHead = f.git(f.workspace, 'rev-parse', 'HEAD')
  writeFileSync(join(f.workspace, 'src', 'app.txt'), 'primary edit stays\n')
  writeFileSync(join(f.workspace, 'untracked.txt'), 'primary untracked stays\n')
  f.git(f.workspace, 'branch', 'release', f.base)
  const targetDir = mkdtempSync(join(tmpdir(), 'agent-ops-merge-target-'))
  f.git(f.workspace, 'worktree', 'add', '-b', 'merge-target', targetDir, f.base)
  writeFileSync(join(targetDir, 'target-only.txt'), 'target branch work\n')
  f.git(targetDir, 'add', 'target-only.txt')
  f.git(targetDir, 'commit', '-m', 'target advances independently')
  const targetPin = f.git(targetDir, 'rev-parse', 'HEAD')
  f.git(f.workspace, 'worktree', 'remove', targetDir)
  t.after(() => rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const ops = new RuntimeOperations({ stateDir: '.agent-teams', worktrees: { enabled: true } }, deps(f.clock))
  t.after(() => ops.dispose())
  const freshAlice = { ...f.team.members[0], id: '' }; const freshBob = { ...f.team.members[1], id: '' }
  const alice = await ops.ensureMemberWorktree(f.workspace, f.team, freshAlice)
  const bob = await ops.ensureMemberWorktree(f.workspace, f.team, freshBob)
  assert.equal(alice.record.baseCommit, f.base); assert.equal(bob.record.baseCommit, f.base)
  writeFileSync(join(alice.record.path, 'src', 'app.txt'), 'alice changes app\n')
  writeFileSync(join(alice.record.path, 'notes.txt'), 'alice notes\n')
  let snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  let aliceEntry = snapshot.entries.find(entry => entry.memberName === 'alice')
  assert.equal(aliceEntry.status.clean, false); assert.equal(aliceEntry.status.aheadOfBase, 0)
  assert.equal(aliceEntry.status.changedFiles.includes('src/app.txt'), true); assert.equal(aliceEntry.status.changedFiles.includes('notes.txt'), true)
  assert.deepEqual(aliceEntry.status.untracked, ['notes.txt']); assert.deepEqual(aliceEntry.status.unstaged, ['src/app.txt'])
  assert.equal(aliceEntry.status.changes.find(change => change.path === 'src/app.txt').unstaged, true)
  assert.equal(aliceEntry.status.changes.find(change => change.path === 'notes.txt').untracked, true)
  await assert.rejects(() => ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice' }), error => error instanceof RuntimeOperationsError && error.code === 'member_active' && error.status === 409)
  await assert.rejects(() => ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', force: true }), error => error.code === 'member_active', 'force never bypasses the live member/cwd guard')
  assert.equal(existsSync(alice.record.path), true)
  const checkpoint = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', message: 'alice: complete work' })
  assert.equal(checkpoint.worktreeId, alice.record.id); assert.equal(checkpoint.committed, true); assert.equal(checkpoint.commit, checkpoint.headCommit); assert.equal(checkpoint.message, 'alice: complete work')
  assert.notEqual(checkpoint.commit, f.base)
  const repeated = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', worktreeId: alice.record.id })
  assert.equal(repeated.committed, false); assert.equal(repeated.commit, checkpoint.commit)
  snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  aliceEntry = snapshot.entries.find(entry => entry.memberName === 'alice')
  assert.equal(aliceEntry.status.clean, true); assert.equal(aliceEntry.status.aheadOfBase, 1); assert.equal(aliceEntry.record.headCommit, checkpoint.commit)
  assert.equal(f.git(f.workspace, 'rev-parse', 'main'), primaryHead, 'checkpoint does not move the primary branch')
  assert.equal(f.git(f.workspace, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  assert.equal(readFileSync(join(f.workspace, 'src', 'app.txt'), 'utf8'), 'primary edit stays\n')
  const blockedMain = await ops.prepareWorktreeIntegration({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'main', expectedTargetCommit: primaryHead })
  assert.equal(blockedMain.status, 'fast_forward'); assert.equal(blockedMain.applicable, false); assert.equal(blockedMain.reason, 'target_checked_out'); assert.equal(canonicalTeamWorkspace(blockedMain.targetWorktreePath), f.workspace)
  await assert.rejects(() => ops.integrateWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'main', expectedTargetCommit: primaryHead }), error => error instanceof WorktreeError && error.code === 'target_checked_out')
  assert.equal(f.git(f.workspace, 'rev-parse', 'main'), primaryHead)
  await assert.rejects(() => ops.integrateWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'release', expectedTargetCommit: targetPin }), error => error instanceof WorktreeError && error.code === 'target_changed')
  assert.equal(f.git(f.workspace, 'rev-parse', 'release'), f.base, 'stale pin refuses without moving target')
  const releasePlan = await ops.prepareWorktreeIntegration({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'release', expectedTargetCommit: f.base })
  assert.equal(releasePlan.status, 'fast_forward'); assert.equal(releasePlan.applicable, true); assert.equal(releasePlan.targetCommit, f.base); assert.equal(releasePlan.sourceCommit, checkpoint.commit); assert.equal(releasePlan.fastForwardCommit, checkpoint.commit); assert.equal(releasePlan.targetCheckedOut, false); assert.deepEqual(releasePlan.conflicts, [])
  const ff = await ops.integrateWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'release', expectedTargetCommit: f.base })
  assert.equal(ff.applied, true); assert.equal(ff.strategy, 'fast_forward'); assert.equal(ff.previousTargetCommit, f.base); assert.equal(ff.newTargetCommit, checkpoint.commit)
  assert.equal(f.git(f.workspace, 'rev-parse', 'release'), checkpoint.commit)
  assert.equal(f.git(f.workspace, 'show', 'release:src/app.txt'), 'alice changes app')
  assert.equal(f.git(f.workspace, 'rev-parse', 'main'), primaryHead)
  writeFileSync(join(bob.record.path, 'bob.txt'), 'bob non-conflicting work\n')
  const bobCheckpoint = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', message: 'bob: feature' })
  const mergePlan = await ops.prepareWorktreeIntegration({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', target: 'merge-target', expectedTargetCommit: targetPin })
  assert.equal(mergePlan.status, 'merge'); assert.equal(mergePlan.applicable, true); assert.match(mergePlan.mergeTree, /^[0-9a-f]{40,64}$/); assert.deepEqual(mergePlan.conflicts, [])
  const merged = await ops.integrateWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', target: 'merge-target', expectedTargetCommit: targetPin, message: 'merge bob feature' })
  assert.equal(merged.applied, true); assert.equal(merged.strategy, 'merge'); assert.equal(merged.previousTargetCommit, targetPin); assert.match(merged.newTargetCommit, /^[0-9a-f]{40,64}$/); assert.notEqual(merged.newTargetCommit, merged.mergeTree, 'newTargetCommit is the commit, mergeTree is the candidate tree it records'); assert.equal(merged.mergeTree, mergePlan.mergeTree)
  assert.equal(f.git(f.workspace, 'rev-parse', 'merge-target'), merged.newTargetCommit)
  assert.equal(f.git(f.workspace, 'rev-list', '--parents', '-n', '1', merged.newTargetCommit), [merged.newTargetCommit, targetPin, bobCheckpoint.commit].join(' '))
  assert.equal(f.git(f.workspace, 'show', 'merge-target:bob.txt'), 'bob non-conflicting work'); assert.equal(f.git(f.workspace, 'show', 'merge-target:target-only.txt'), 'target branch work')
  assert.equal(f.git(f.workspace, 'status', '--porcelain', '--untracked-files=no'), 'M src/app.txt', 'primary edits survive checkpoints and both integrations')
  assert.equal(f.git(f.workspace, 'rev-parse', 'main'), primaryHead)
  writeFileSync(join(bob.record.path, 'src', 'app.txt'), 'bob conflicting app\n')
  const bobConflictCommit = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', message: 'bob: conflicting change' })
  const releaseBeforeConflict = f.git(f.workspace, 'rev-parse', 'release')
  const conflictPlan = await ops.prepareWorktreeIntegration({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', target: 'release', expectedTargetCommit: releaseBeforeConflict })
  assert.equal(conflictPlan.status, 'conflict'); assert.equal(conflictPlan.applicable, false); assert.equal(conflictPlan.reason, 'conflict'); assert.deepEqual(conflictPlan.conflicts, ['src/app.txt'])
  const conflicted = await ops.integrateWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', target: 'release', expectedTargetCommit: releaseBeforeConflict })
  assert.equal(conflicted.applied, false); assert.equal(conflicted.status, 'conflict'); assert.deepEqual(conflicted.conflicts, ['src/app.txt']); assert.equal(conflicted.newTargetCommit, undefined)
  assert.equal(f.git(f.workspace, 'rev-parse', 'release'), releaseBeforeConflict, 'conflicting integration leaves target exactly where it was')
  assert.equal(f.git(f.workspace, 'rev-parse', bob.record.branch), bobConflictCommit.commit, 'source branch is not rewritten or rolled back')
  snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  const bobEntry = snapshot.entries.find(entry => entry.memberName === 'bob')
  assert.equal(bobEntry.status.clean, true); assert.equal(bobEntry.status.conflicted.length, 0, 'conflict detection leaves no in-progress merge in the member checkout')
  assert.equal(bobEntry.record.integrations.length, 1, 'only the earlier clean merge is recorded'); assert.equal(bobEntry.record.integrations[0].targetBranch, 'merge-target')
  assert.equal(readFileSync(join(bob.record.path, 'src', 'app.txt'), 'utf8'), 'bob conflicting app\n')
  assert.equal(f.git(f.workspace, 'status', '--porcelain', '--untracked-files=no'), 'M src/app.txt')
  assert.equal(f.git(f.workspace, 'rev-parse', 'main'), primaryHead)
})

test('runtime worktree cleanup refuses active members, honors unmerged-work guards, and requires explicit force authorization', async (t) => {
  const f = await gitOpsFixture(t, 'cleanup', ['alice', 'bob'])
  const primaryHead = f.git(f.workspace, 'rev-parse', 'HEAD')
  writeFileSync(join(f.workspace, 'src', 'app.txt'), 'primary dirty edit\n')
  writeFileSync(join(f.workspace, 'primary-only.txt'), 'primary untracked\n')
  f.git(f.workspace, 'branch', 'release', f.base)
  const ops = new RuntimeOperations({ stateDir: '.agent-teams', worktrees: { enabled: true } }, deps(f.clock))
  t.after(() => ops.dispose())
  const freshAlice = { ...f.team.members[0], id: '' }; const freshBob = { ...f.team.members[1], id: '' }
  const alice = await ops.ensureMemberWorktree(f.workspace, f.team, freshAlice)
  const bob = await ops.ensureMemberWorktree(f.workspace, f.team, freshBob)
  let snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.deepEqual(snapshot.recovery.entries, [], 'a newly initialized runtime recovers an empty pool without inventing work')
  assert.deepEqual(snapshot.entries.map(entry => entry.memberName), ['alice', 'bob'])
  await assert.rejects(() => ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', force: true }), error => error instanceof RuntimeOperationsError && error.code === 'member_active' && error.status === 409)
  assert.equal(existsSync(alice.record.path), true); assert.equal(f.git(f.workspace, 'rev-parse', '--verify', 'refs/heads/' + alice.record.branch), alice.record.headCommit)
  writeFileSync(join(alice.record.path, 'src', 'app.txt'), 'alice integrated change\n')
  const aliceCheckpoint = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', message: 'alice: ready to integrate' })
  const integrated = await ops.integrateWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', target: 'release', expectedTargetCommit: f.base })
  assert.equal(integrated.applied, true); assert.equal(integrated.strategy, 'fast_forward'); assert.equal(f.git(f.workspace, 'rev-parse', 'release'), aliceCheckpoint.commit)
  writeFileSync(join(bob.record.path, 'bob-private.txt'), 'bob unintegrated work\n')
  const bobCheckpoint = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', message: 'bob: unintegrated' })
  // A member that is still working or owns an open task keeps its cwd even when its work is clean and integrated.
  await writeTeam(f.stateRoot, { ...f.team, members: f.team.members.map(member => member.name === 'alice' ? { ...member, status: 'removed' } : member) })
  await assert.rejects(() => ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice' }), error => error instanceof RuntimeOperationsError && error.code === 'member_active', 'finishing the member is not enough while its assigned task is open')
  const completedTasks = f.team.tasks.map(task => ({ ...task, status: 'completed' }))
  await writeTeam(f.stateRoot, { ...f.team, tasks: completedTasks, members: f.team.members.map(member => member.name === 'alice' ? { ...member, status: 'removed' } : member) })
  const cleaned = await ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice' })
  assert.deepEqual(cleaned, { worktreeId: alice.record.id, removed: true, alreadyRemoved: false, forced: false, pathRemoved: true, branchRemoved: true })
  assert.equal(existsSync(alice.record.path), false); assert.equal(hasWorktreeWorkspaceBinding(alice.record.path), false)
  assert.throws(() => f.git(f.workspace, 'rev-parse', '--verify', 'refs/heads/' + alice.record.branch), 'only the merged member branch is deleted')
  assert.equal(f.git(f.workspace, 'rev-parse', 'release'), aliceCheckpoint.commit, 'cleaning the source does not remove the integrated commit from its target')
  assert.equal(f.git(f.workspace, 'show', 'release:src/app.txt'), 'alice integrated change')
  snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.deepEqual(snapshot.entries.map(entry => entry.memberName), ['bob'], 'removed worktrees are omitted by default')
  snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha', includeRemoved: true })
  const tombstone = snapshot.entries.find(entry => entry.memberName === 'alice')
  assert.equal(tombstone.record.state, 'removed'); assert.equal(tombstone.status, null); assert.equal(tombstone.record.cleanupRequested, undefined)
  const again = await ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', worktreeId: alice.record.id })
  assert.equal(again.removed, true); assert.equal(again.alreadyRemoved, true); assert.equal(again.pathRemoved, false); assert.equal(again.branchRemoved, false)
  // Bob's task is open too; only after closing it can cleanup reach the unmerged-work guard.
  await assert.rejects(() => ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob' }), error => error instanceof RuntimeOperationsError && error.code === 'member_active')
  await writeTeam(f.stateRoot, { ...f.team, tasks: completedTasks, members: f.team.members.map(member => ({ ...member, status: 'removed' })) })
  await assert.rejects(() => ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob' }), error => error instanceof WorktreeError && error.code === 'unmerged_commits' && error.worktreeId === bob.record.id)
  assert.equal(existsSync(join(bob.record.path, 'bob-private.txt')), true, 'non-force refusal preserves the unmerged checkout')
  assert.equal(f.git(f.workspace, 'rev-parse', '--verify', 'refs/heads/' + bob.record.branch), bobCheckpoint.commit)
  snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha', includeRemoved: true })
  assert.equal(snapshot.entries.find(entry => entry.memberName === 'bob').record.state, 'ready', 'refused cleanup leaves the ready record unchanged')
  const forced = await ops.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'bob', force: true })
  assert.equal(forced.worktreeId, bob.record.id); assert.equal(forced.removed, true); assert.equal(forced.forced, true); assert.equal(forced.pathRemoved, true); assert.equal(forced.branchRemoved, true)
  assert.equal(existsSync(bob.record.path), false); assert.equal(hasWorktreeWorkspaceBinding(bob.record.path), false)
  assert.throws(() => f.git(f.workspace, 'rev-parse', '--verify', 'refs/heads/' + bob.record.branch), 'only explicit separately authorized force discards unmerged work')
  snapshot = await ops.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha', includeRemoved: true })
  const bobTombstone = snapshot.entries.find(entry => entry.memberName === 'bob')
  assert.equal(bobTombstone.record.state, 'removed'); assert.equal(bobTombstone.record.headCommit, bobCheckpoint.commit)
  assert.deepEqual(bobTombstone.record.checkpoints.map(entry => entry.commit), [bobCheckpoint.commit], 'tombstone retains the audit trail even after forced deletion')
  assert.equal(f.git(f.workspace, 'rev-parse', 'main'), primaryHead); assert.equal(f.git(f.workspace, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  assert.equal(readFileSync(join(f.workspace, 'src', 'app.txt'), 'utf8'), 'primary dirty edit\n'); assert.equal(readFileSync(join(f.workspace, 'primary-only.txt'), 'utf8'), 'primary untracked\n')
})

test('runtime recovery retries only stored explicit cleanup authorization after a failed process', async (t) => {
  const f = await gitOpsFixture(t, 'recover', ['alice'])
  const wrapperPath = join(f.stateRoot, 'fault-git.cjs')
  const flagPath = join(f.stateRoot, 'inject-cleanup-failure.flag')
  const logPath = join(f.stateRoot, 'fault-git.log')
  const wrapper = [
    "const { existsSync, appendFileSync } = require('node:fs')",
    "const { spawnSync } = require('node:child_process')",
    'const args = process.argv.slice(2)',
    'appendFileSync(' + JSON.stringify(logPath) + ', JSON.stringify(args) + "\\n")',
    "if (existsSync(" + JSON.stringify(flagPath) + ") && args.includes('worktree') && args.includes('remove')) { process.stderr.write('injected worktree remove failure\\n'); process.exit(1) }",
    "const child = spawnSync('git', args, { stdio: 'inherit' })",
    'if (child.error) { process.stderr.write(String(child.error) + "\\n"); process.exit(1) }',
    'process.exit(child.status === null ? 1 : child.status)',
  ].join('\n')
  writeFileSync(wrapperPath, wrapper + '\n')
  const worktrees = { enabled: true, gitCommand: process.execPath, gitPrefixArgs: [wrapperPath], timeoutMs: 30000 }
  const first = new RuntimeOperations({ stateDir: '.agent-teams', worktrees }, deps(f.clock))
  let second
  t.after(() => { first.dispose(); second?.dispose() })
  const alice = await first.ensureMemberWorktree(f.workspace, f.team, { ...f.team.members[0], id: '' })
  writeFileSync(join(alice.record.path, 'valuable.txt'), 'unmerged committed work\n')
  const saved = await first.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', message: 'valuable but unintegrated' })
  assert.equal(saved.committed, true)
  writeFileSync(join(alice.record.path, 'valuable.txt'), 'uncheckpointed dirty work\n')
  await writeTeam(f.stateRoot, { ...f.team, tasks: f.team.tasks.map(task => ({ ...task, status: 'completed' })), members: f.team.members.map(member => ({ ...member, status: 'removed' })) })
  writeFileSync(flagPath, 'fail the next removal\n')
  await assert.rejects(() => first.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice', force: true }), error => error instanceof WorktreeError && error.code === 'cleanup_incomplete')
  const pending = await first.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha', includeRemoved: true })
  assert.equal(pending.entries.length, 1); assert.equal(pending.entries[0].record.state, 'cleanup_pending'); assert.equal(pending.entries[0].record.cleanupRequested.force, true)
  assert.equal(pending.entries[0].record.cleanupRequested.reason, undefined, 'the request stores authorization for retry, not an engine-internal rollback reason')
  assert.equal(pending.entries[0].status, null, 'a cleanup-pending checkout is never presented as a clean ready worktree')
  assert.equal(existsSync(alice.record.path), true); assert.equal(readFileSync(join(alice.record.path, 'valuable.txt'), 'utf8'), 'uncheckpointed dirty work\n')
  assert.equal(f.git(f.workspace, 'rev-parse', '--verify', 'refs/heads/' + alice.record.branch), saved.commit)
  assert.equal(hasWorktreeWorkspaceBinding(alice.record.path), true)
  assert.match(readFileSync(logPath, 'utf8'), /worktree.*remove/)
  first.dispose()
  rmSync(flagPath)
  // A fresh coordinator (cold plugin restart) initializes the durable engine; recovery consumes the stored authorization once.
  second = new RuntimeOperations({ stateDir: '.agent-teams', worktrees }, deps(f.clock))
  const after = await second.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha', includeRemoved: true })
  assert.equal(after.entries.length, 1); assert.equal(after.entries[0].record.state, 'removed'); assert.equal(after.entries[0].record.headCommit, saved.commit)
  assert.equal(after.entries[0].record.cleanupRequested, undefined)
  assert.equal(after.recovery.entries.length, 1)
  const recovered = after.recovery.entries[0]
  assert.equal(recovered.worktreeId, alice.record.id); assert.equal(recovered.stateBefore, 'cleanup_pending'); assert.equal(recovered.stateAfter, 'removed'); assert.equal(recovered.action, 'cleanup_completed'); assert.deepEqual(recovered.issues, [])
  assert.equal(existsSync(alice.record.path), false); assert.equal(hasWorktreeWorkspaceBinding(alice.record.path), false)
  assert.throws(() => f.git(f.workspace, 'rev-parse', '--verify', 'refs/heads/' + alice.record.branch))
  const visible = await second.worktreeSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.deepEqual(visible.entries, [], 'a recovered tombstone is hidden from the default inventory')
  assert.equal(visible.recovery.entries.length, 1, 'the last recovery report remains visible to the captain')
  // A second recovery has nothing left to remove and is idempotent.
  const again = await second.recoverWorktrees({ workspace: f.workspace, teamId: 'alpha' })
  assert.deepEqual(again.entries.filter(entry => entry.worktreeId === alice.record.id), [])
  const tombstone = await second.cleanupWorktree({ workspace: f.workspace, teamId: 'alpha', worktreeId: alice.record.id })
  assert.equal(tombstone.removed, true); assert.equal(tombstone.alreadyRemoved, true); assert.equal(tombstone.pathRemoved, false); assert.equal(tombstone.branchRemoved, false)
})
test('plugin runtime constructs operations from validated config, delegates durable snapshots and exposes no implicit worktree action', async (t) => {
  const f = await fixture(t, 'wiring')
  const disposers = []
  const pluginCtx = {
    on: () => noop,
    effect: setup => { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose) },
    logger: { warn: noop, debug: noop, info: noop },
    tools: { register: noop },
    agents: { get: () => undefined, list: () => [] },
    llm: { async resolveCallConfig(config) { return config }, async listModels() { return [] } },
    subagents: { followup: async () => 'notice-id', drainChildren: async () => {}, registerContinuableSetup: () => noop, rootOf: null },
  }
  const runtime = registerAgentTeamsTools(pluginCtx, { stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 0, maxMembers: 8, budgets: { members: { alice: { maxTokens: 100 } }, warningRatio: 0.5 } })
  t.after(() => { for (const dispose of disposers.reverse()) dispose() })
  const view = await runtime.operationsSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(view.version, 1); assert.equal(view.teamId, 'alpha')
  assert.equal(view.budgets.configured, true)
  assert.equal(view.budgets.governance.members.length, 0, 'snapshot is read-only and does not invent a member registration')
  assert.equal(view.worktrees.enabled, false); assert.equal(view.worktrees.enabledInRepository, false)
  assert.deepEqual(view.worktrees.entries, [])
  await assert.rejects(() => runtime.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', memberName: 'alice' }), error => error instanceof RuntimeOperationsError && error.code === 'worktrees_disabled' && error.status === 409)
  await assert.rejects(() => runtime.recoverWorktrees({ workspace: f.workspace, teamId: 'alpha' }), error => error instanceof RuntimeOperationsError && error.code === 'worktrees_disabled')
  assert.deepEqual((await runtime.operationsSnapshot({ workspace: f.workspace, teamId: 'alpha' })).worktrees.entries, [], 'refused actions never provision artifacts')
  assert.equal(existsSync(join(f.workspace, '.git')), false, 'worktree actions never initialize Git in a non-repository workspace')
})
//__MORE__