// t10 runtime integration: installed plugin routes/tool -> runtime adapter -> durable
// supervision state, plus the real scheduler consuming a paused member's state.
// Host agents and transport are synthetic; state, locks and scheduler are real.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { apply as installAgentTeams } from '../lib/index.js'
import { createTeamDir, initialRunningRuntimeControl, readTeam, appendMailbox, createMessage, readMailbox } from '../lib/state.js'
import { CAPTAIN_TOOL_NAMES, MEMBER_TOOL_NAMES } from '../lib/tool-names.js'
import { beginPauseMember, finalizePauseMember, resumeMember, getSupervisionSnapshot } from '../lib/human-supervision.js'
import { installTeamScheduler } from '../lib/scheduler.js'

const OWNER = { principal: { kind: 'owner' } }
const GUEST = { principal: { kind: 'guest' } }
const ABORTED = { principal: { kind: 'owner' }, signal: AbortSignal.abort() }
const PREFIX = '/plugins/dsh-agent-teams/supervision'
const model = { provider: 'deepseek-official', model: 'deepseek-chat' }

function makeTeam(id, extra = {}) {
  return {
    id, name: 'Team ' + id, captainSessionId: 'cap-t9', createdAt: 1000, phase: 'running', taskSeq: 3,
    runtimeControl: initialRunningRuntimeControl(1000),
    members: [
      { id: 'mem-alice', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      { id: 'mem-bob', name: 'bob', role: 'reviewer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
    ],
    tasks: [
      { id: 't1', subject: 'Delivered widget', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt: 1000, updatedAt: 2000, completedAt: 2000, output: 'Completed widget', humanReview: { required: true, state: 'pending' } },
      { id: 't2', subject: 'Review follow-up', status: 'pending', assignee: 'bob', dependencies: ['t1'], attempt: 0, createdAt: 1000, updatedAt: 1000 },
    ],
    ...extra,
  }
}

/** Real installed plugin over an in-memory host with real loopback HTTP. */
async function installed(t, label) {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-sup-' + label + '-'))
  const stateRoot = join(workspace, '.agent-teams')
  const routes = new Map()
  const registeredRoutes = []
  const toolDefs = new Map()
  let allowRequest = true
  let simulatedPeer = OWNER
  const cancelCalls = []
  const events = []
  const deliveries = []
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
  const liveAlice = {
    id: 'mem-alice', status: 'running',
    cancel(reason, options) { cancelCalls.push({ reason, options }); return true },
    steer() {},
  }
  const ctx = new Context()
  captain.ctx = ctx.extend()
  ctx.provide('agents', { get: id => id === 'cap-t9' ? captain : id === 'mem-alice' ? liveAlice : undefined, list: () => [captain] })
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
  ctx.provide('subagents', {
    rootOf: caller => caller,
    prompt: async () => 'msg-ok',
    selectModel: async (_id, selection) => selection,
    manager: { resident: new Map(), deliverToMember: async (_root, childId, content, options) => { deliveries.push({ childId, text: content.map(block => block.text).join(''), delivery: options.delivery }); return 'msg-ok' }, dispose: async () => {} },
  })
  ctx.provide('compaction', { compactNow: async () => {} })
  ctx.provide('workspace', { list: () => [{ title: 'demo', path: workspace, sessionIds: ['cap-t9'] }] })
  ctx.provide('connection', { requestRejection: () => (allowRequest ? undefined : 401) })
  ctx.provide('webServer', {
    register(route) {
      registeredRoutes.push(route)
      routes.set(route.path, route)
      return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
    },
  })
  let server
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })
  installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false, maxMembers: 8 })
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route = routes.get(pathname)
    if (!route) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'route not mounted', code: 'not_found' })); return }
    Promise.resolve(route.handler(req, res, simulatedPeer === null ? undefined : simulatedPeer)).catch(error => {
      res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(error) }))
    })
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
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { /* non-JSON error */ }
    return { status: response.status, json, text }
  }
  return { workspace, stateRoot, routes, registeredRoutes, toolDefs, cancelCalls, deliveries, captain, ctx, hit, setAllow: value => { allowRequest = value } }
}

test('installed plugin serves authenticated supervision state and actions through its owner-only captain tool', async t => {
  const h = await installed(t, 'runtime')
  await createTeamDir(h.stateRoot, makeTeam('acme'))
  for (const path of [PREFIX + '/state', PREFIX + '/actions']) {
    assert.ok(h.registeredRoutes.some(route => route.path === path && route.auth === 'required'), 'mounted behind host authentication: ' + path)
  }
  assert.ok(h.toolDefs.has('agent_teams_supervision'))
  assert.ok(CAPTAIN_TOOL_NAMES.includes('agent_teams_supervision'))
  assert.equal(MEMBER_TOOL_NAMES.includes('agent_teams_supervision'), false)

  // Host admission gate, admitted non-owner, aborted peer and bare 401.
  h.setAllow(false)
  let r = await h.hit('GET', PREFIX + '/state?sessionId=cap-t9&teamId=acme', undefined, null)
  assert.equal(r.status, 401, r.text)
  h.setAllow(true)
  for (const peer of [GUEST, ABORTED]) {
    r = await h.hit('GET', PREFIX + '/state?sessionId=cap-t9&teamId=acme', undefined, peer)
    assert.equal(r.status, peer === GUEST ? 403 : 401, r.text)
    r = await h.hit('POST', PREFIX + '/actions', { action: 'pause_member', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 0, memberName: 'alice' }, peer)
    assert.equal(r.status, peer === GUEST ? 403 : 401, r.text)
  }
  assert.equal(h.cancelCalls.length, 0, 'unauthorized actions never reach the runtime')

  const statePath = PREFIX + '/state?sessionId=cap-t9&teamId=acme'
  r = await h.hit('GET', statePath)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.workspace, h.workspace)
  assert.equal(r.json.revision, 0)
  assert.deepEqual(r.json.pausedMembers, [])
  assert.deepEqual(r.json.members.map(m => [m.name, m.paused]), [['alice', false], ['bob', false]])
  assert.equal(r.json.readiness.t2.ready, false)
  assert.match(r.json.readiness.t2.unsatisfiedDependencies[0], /t1/)
  assert.equal(r.json.runtimeControl.status, 'running')

  // Read/action validation fail closed and never leak host internals.
  for (const [method, path, body, status] of [
    ['POST', statePath, undefined, 405],
    ['GET', PREFIX + '/actions', undefined, 405],
    ['GET', statePath + '&actor=spoof', undefined, 400],
    ['GET', PREFIX + '/state?sessionId=cap-other&teamId=acme', undefined, 404],
    ['POST', PREFIX + '/actions?extra=1', { action: 'pause_member', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 0, memberName: 'alice' }, 400],
    ['POST', PREFIX + '/actions', { action: 'pause_member', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 0, memberName: 'alice', actor: 'spoof' }, 400],
    ['POST', PREFIX + '/actions', { action: 'pause_member', sessionId: 'cap-t9', teamId: 'acme', memberName: 'alice' }, 400],
    ['POST', PREFIX + '/actions', { action: 'not_an_action', sessionId: 'cap-t9', teamId: 'acme' }, 400],
  ]) {
    r = await h.hit(method, path, body)
    assert.equal(r.status, status, method + ' ' + path + ' -> ' + r.text)
  }
  r = await h.hit('POST', PREFIX + '/actions', 'not-json', undefined, { 'content-type': 'text/plain' })
  assert.equal(r.status, 400, r.text)

  // Registered captain tool reaches the same runtime/durable state as HTTP.
  const raw = (name, args) => h.toolDefs.get(name).execute(args, { agent: h.captain })
  let added = await raw('agent_teams_supervision', {
    action: 'add_task', team_id: 'acme', expected_revision: 0, request_id: 'tool-add', task_id: 't3',
    subject: 'Human inserted task', description: 'Act on live evidence', priority: 'high', requires_review: true,
  })
  const addedId = added.task.id
  assert.equal(added.changed, true, JSON.stringify(added))
  assert.equal(added.revision, 1)
  assert.equal(added.wakeMembers.length > 0, true)
  assert.equal(addedId, 't4', 'new tasks receive the next generated id; caller cannot choose an existing id')

  // Durable member pause: only alice is quiesced; the live agent is cancelled with inbox kept.
  const pauseBody = { action: 'pause_member', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 1, requestId: 'http-pause', memberName: 'alice', reason: 'human is inspecting alice output' }
  r = await h.hit('POST', PREFIX + '/actions', pauseBody)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.ok, true); assert.equal(r.json.action, 'pause_member'); assert.equal(r.json.paused, true)
  assert.equal(r.json.changed, true); assert.equal(r.json.quiescence, 'quiescent'); assert.equal(r.json.revision, 2)
  assert.deepEqual(r.json.workspace, h.workspace)
  assert.deepEqual(h.cancelCalls, [{ reason: { kind: 'user' }, options: { keepInbox: true } }])
  r = await h.hit('GET', statePath)
  assert.equal(r.status, 200, r.text)
  assert.deepEqual(r.json.pausedMembers, ['alice'])
  assert.equal(r.json.members.find(m => m.name === 'alice').paused, true)
  assert.equal(r.json.members.find(m => m.name === 'alice').pauseReason, 'human is inspecting alice output')
  assert.equal(r.json.members.find(m => m.name === 'bob').paused, false)
  assert.equal(r.json.runtimeControl.revision, 1, 'pause reserved one runtime-control revision')
  assert.equal(r.json.runtimeControl.status, 'running')
  const pauseAudit = r.json.audit.find(event => event.action === 'pause_member')
  assert.equal(pauseAudit.actor, 'owner-route', 'host attribution wins; body actor was rejected')
  assert.equal(pauseAudit.memberName, 'alice')
  assert.equal(Object.hasOwn(pauseAudit, 'reason'), false, 'reason is metadata-only, never copied into audit')

  // Replaying the same request is idempotent and does not cancel or mutate again.
  r = await h.hit('POST', PREFIX + '/actions', pauseBody)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.replayed, true); assert.equal(r.json.changed, true, 'replay returns the original stored outcome'); assert.equal(r.json.paused, true); assert.equal(r.json.quiescence, 'quiescent')
  assert.equal(h.cancelCalls.length, 1)

  // Stale CAS fails closed with current revision, and changes nothing.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'edit_task', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 1, taskId: 't2', priority: 'low' })
  assert.equal(r.status, 409, r.text)
  assert.equal(r.json.code, 'supervision_revision_conflict'); assert.equal(r.json.revision, 2)

  // Resume re-admits only alice and wakes her; bob is untouched.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'resume_member', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 2, requestId: 'http-resume', memberName: 'alice' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.changed, true); assert.equal(r.json.paused, false); assert.equal(r.json.shouldWake, true)
  assert.deepEqual(r.json.wakeMembers, ['alice']); assert.equal(r.json.revision, 3)
  r = await h.hit('GET', statePath)
  assert.deepEqual(r.json.pausedMembers, [])
  assert.equal(r.json.runtimeControl.revision, 2)
  assert.equal(r.json.runtimeControl.status, 'running')

  // Live graph edit through HTTP.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'edit_task', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 3, requestId: 'http-edit', taskId: 't2', priority: 'high', dependencies: ['t1', addedId] })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.changed, true); assert.equal(r.json.revision, 4)
  assert.equal(r.json.task.dependencies.includes(addedId), true)

  // Human result review: rework requires a note, archives the result, and keeps the attempt counter.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'request_rework', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 4, taskId: 't1' })
  assert.equal(r.status, 400, r.text); assert.equal(r.json.code, 'invalid_request')
  r = await h.hit('POST', PREFIX + '/actions', { action: 'request_rework', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 4, requestId: 'http-rework', taskId: 't1', note: 'Please attach the missing benchmark evidence.' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.changed, true); assert.equal(r.json.revision, 5)
  assert.equal(r.json.task.status, 'pending'); assert.equal(r.json.task.attempt, 1); assert.equal(r.json.task.output, undefined)
  r = await h.hit('GET', statePath)
  assert.equal(r.json.tasks.find(t => t.id === 't1').humanReview.state, 'rework_requested')
  assert.equal(r.json.tasks.find(t => t.id === 't1').humanReview.history[0].output, 'Completed widget')
  assert.equal(r.json.revision, 5)
})

test('the real scheduler skips a paused member, keeps serving others, and releases durable mail after resume', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-sup-sched-'))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  const stateRoot = join(workspace, '.agent-teams')
  const team = makeTeam('flow', {
    taskSeq: 2,
    tasks: [
      { id: 't1', subject: 'Alice task', status: 'pending', assignee: 'alice', dependencies: [], attempt: 0, createdAt: 1000, updatedAt: 1000 },
      { id: 't2', subject: 'Bob task', status: 'pending', assignee: 'bob', dependencies: [], attempt: 0, createdAt: 1000, updatedAt: 1000 },
    ],
  })
  await createTeamDir(stateRoot, team)
  const calls = []
  const captain = { id: 'cap-t9', status: 'idle' }
  const alice = { id: 'mem-alice', status: 'idle' }
  const bob = { id: 'mem-bob', status: 'idle' }
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} }, on() {}, effect() { return () => {} },
    agents: { get: id => id === 'cap-t9' ? captain : id === 'mem-alice' ? alice : id === 'mem-bob' ? bob : undefined },
  }
  const scheduler = installTeamScheduler(ctx, {
    stateDir: '.agent-teams',
    dispatch: async (_captain, teamId, memberName, text, _signal, mode, attemptId) => {
      calls.push({ teamId, memberName, mode, attemptId });
      // Model a real host: accepting a queue turn makes the recipient busy until it finishes.
      if (mode === 'queue') { if (memberName === 'bob') bob.status = 'running'; if (memberName === 'alice') alice.status = 'running' }
      return true
    },
  })
  const now = Date.now()
  const paused = await beginPauseMember(stateRoot, 'flow', { expectedRevision: 0, requestId: 'pause-alice', memberName: 'alice', reason: 'operator inspecting' }, { actor: 'human:test', now })
  assert.equal(paused.quiescence, 'pending')
  const finalized = await finalizePauseMember(stateRoot, 'flow', { requestId: 'pause-alice', memberName: 'alice', ok: true })
  assert.equal(finalized.quiescence, 'quiescent')
  await appendMailbox(stateRoot, 'flow', 'alice', { ...createMessage('captain', 'alice', 'Held steering for alice'), id: 'mail-held-1', ts: now })

  await scheduler.kickTeam(workspace, 'flow', captain)
  assert.deepEqual(calls.map(call => call.memberName), ['bob'], 'only the unpaused member is dispatched')
  let fresh = await readTeam(stateRoot, 'flow')
  assert.equal(fresh.tasks.find(task => task.id === 't1').status, 'pending')
  assert.equal(fresh.tasks.find(task => task.id === 't1').attempt, 0, 'paused member incurs no attempt')
  assert.equal(fresh.tasks.find(task => task.id === 't2').attempt, 1)
  assert.equal(calls[0].teamId, 'flow'); assert.equal(calls[0].mode, 'queue')

  // Repeated kicks (manual or mailbox wake) still never disturb paused alice.
  await scheduler.kickMember(workspace, 'flow', 'alice', captain)
  await scheduler.kickTeam(workspace, 'flow', captain)
  assert.equal(calls.length, 1, JSON.stringify(calls))
  const held = await readMailbox(stateRoot, 'flow', 'alice')
  assert.equal(held[0].deliveredAt, undefined)
  fresh = await readTeam(stateRoot, 'flow')
  assert.equal(fresh.supervision.members.alice.paused, true)

  // Resume through the real core re-admits the member; scheduler then delivers the held mail,
  // and a later kick assigns her still-pending task with the first real attempt.
  const resumed = await resumeMember(stateRoot, 'flow', { expectedRevision: (await getSupervisionSnapshot(stateRoot, 'flow')).revision, requestId: 'resume-alice', memberName: 'alice' }, { actor: 'human:test', now })
  assert.equal(resumed.changed, true); assert.equal(resumed.shouldWake, true); assert.deepEqual(resumed.wakeMembers, ['alice'])
  await scheduler.kickMember(workspace, 'flow', 'alice', captain)
  assert.deepEqual(calls.map(call => [call.memberName, call.mode]), [['bob', 'queue'], ['alice', 'steer']])
  await scheduler.kickMember(workspace, 'flow', 'alice', captain)
  assert.deepEqual(calls.map(call => [call.memberName, call.mode]), [['bob', 'queue'], ['alice', 'steer'], ['alice', 'queue']])
  fresh = await readTeam(stateRoot, 'flow')
  assert.equal(fresh.tasks.find(task => task.id === 't1').attempt, 1)
  assert.equal((await readMailbox(stateRoot, 'flow', 'alice'))[0].deliveredAt !== undefined, true)
})


test('installed runtime gates downstream work on explicit review, archives overridden output and messages a paused member without waking it', async t => {
  const h = await installed(t, 'actions')
  await createTeamDir(h.stateRoot, makeTeam('acme'))
  let r = await h.hit('GET', PREFIX + '/state?sessionId=cap-t9&teamId=acme')
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.runtimeControl.status, 'running')
  assert.equal(r.json.readiness.t2.ready, false)

  // A completed result awaiting human review does not release its dependent.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'accept_task', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 0, requestId: 'accept-1', taskId: 't1', note: 'Checked the delivered behaviour' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.action, 'accept_task')
  assert.equal(r.json.changed, true)
  assert.equal(r.json.revision, 1)
  assert.equal(r.json.task.humanReview.state, 'accepted')
  assert.equal(r.json.task.humanReview.reviewer, 'owner-route')
  assert.equal(r.json.task.humanReview.reviewNote, 'Checked the delivered behaviour')
  assert.deepEqual(r.json.wakeMembers, ['bob'])
  assert.ok(r.json.task.output === 'Completed widget', 'acceptance keeps the delivered output intact')
  let snapshot = await h.hit('GET', PREFIX + '/state?sessionId=cap-t9&teamId=acme')
  assert.equal(snapshot.json.revision, 1)
  assert.equal(snapshot.json.readiness.t2.ready, true, 'acceptance releases the dependent as ready for scheduling')
  assert.deepEqual(snapshot.json.readiness.t2.unsatisfiedDependencies, [])

  // Exact retry returns the stored outcome without another mutation.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'accept_task', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 0, requestId: 'accept-1', taskId: 't1', note: 'Checked the delivered behaviour' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.replayed, true)
  snapshot = await h.hit('GET', PREFIX + '/state?sessionId=cap-t9&teamId=acme')
  assert.equal(snapshot.json.revision, 1)

  // Editing a completed result is audited and invalidates the prior acceptance.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'edit_task_result', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 1, requestId: 'edit-result-1', taskId: 't1', output: 'Delivered corrected widget', note: 'Clarify delivered scope' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.action, 'edit_task_result')
  assert.equal(r.json.changed, true)
  assert.equal(r.json.revision, 2)
  assert.equal(r.json.task.output, 'Delivered corrected widget')
  assert.equal(r.json.task.humanReview.state, 'pending')
  assert.equal(r.json.task.humanReview.editedBy, 'owner-route')
  assert.equal(r.json.task.humanReview.lastEditNote, 'Clarify delivered scope')
  assert.equal(r.json.task.humanReview.edits.length, 1)
  assert.equal(r.json.task.humanReview.edits[0].previousOutput, 'Completed widget')
  assert.match(r.json.task.humanReview.edits[0].previousOutputHash, /^[a-f0-9]{64}$/)
  assert.equal(r.json.task.humanReview.edits[0].previousVerdict, undefined)
  assert.equal(r.json.task.attemptId, 'att-1', 'editing text does not erase the original attempt capability')

  // A fresh acceptance is required after editing, and the archive survives it.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'accept_task', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 2, requestId: 'accept-2', taskId: 't1' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.revision, 3)
  assert.equal(r.json.task.output, 'Delivered corrected widget')
  assert.equal(r.json.task.humanReview.state, 'accepted')
  assert.equal(r.json.task.humanReview.revision, 3)
  assert.equal(r.json.task.humanReview.edits[0].previousOutput, 'Completed widget')
  assert.deepEqual(r.json.wakeMembers, ['bob'])

  // Paused member receives durable guidance but is neither steered nor woken.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'pause_member', sessionId: 'cap-t9', teamId: 'acme', expectedRevision: 3, requestId: 'pause-for-message', memberName: 'alice', reason: 'Owner is inspecting the result' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.revision, 4)
  assert.equal(r.json.quiescence, 'quiescent')
  assert.equal((await readTeam(h.stateRoot, 'acme')).runtimeControl.status, 'running', 'single-member pause leaves team runtime running')
  const cancelsBeforeMessage = h.cancelCalls.length
  r = await h.hit('POST', PREFIX + '/actions', { action: 'message_member', sessionId: 'cap-t9', teamId: 'acme', requestId: 'guidance-1', memberName: 'alice', content: 'Keep the corrected delivery wording when you continue.' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.action, 'message_member')
  assert.equal(r.json.memberName, 'alice')
  assert.equal(r.json.delivered, false)
  assert.equal(r.json.deliveryState, 'queued')
  assert.equal(r.json.selectiveWake, false)
  assert.equal(r.json.changed, true)
  assert.equal(r.json.revision, 4, 'message audit does not fabricate a supervision revision')
  assert.equal(typeof r.json.messageId, 'string')
  assert.equal(h.cancelCalls.length, cancelsBeforeMessage, 'message does not cancel or steer a paused member')
  const mailbox = await readMailbox(h.stateRoot, 'acme', 'alice')
  const queued = mailbox.find(message => message.id === r.json.messageId)
  assert.ok(queued, 'guidance persisted in the durable mailbox')
  assert.equal(queued.from, 'user')
  assert.equal(queued.to, 'alice')
  assert.match(queued.content, /Keep the corrected delivery wording/)
  assert.equal(queued.deliveredAt, undefined)
  const raw = (await readTeam(h.stateRoot, 'acme')).supervision
  assert.equal(raw.members.alice.paused, true)
  assert.equal(raw.members.alice.reason, 'Owner is inspecting the result')
  assert.equal(raw.audit.filter(entry => entry.action === 'accept_task').length, 2)
  assert.equal(raw.audit.filter(entry => entry.action === 'edit_task_result').length, 1)
  assert.equal(raw.audit.filter(entry => entry.action === 'message_member').length, 1)
  assert.equal(JSON.stringify(raw.audit).includes('Keep the corrected delivery wording'), false, 'audit carries message metadata, not its content')
  assert.equal(raw.audit.some(entry => 'output' in entry), false, 'audit never stores task result text')

  // Exact replay of the message returns the original id and stays deduplicated.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'message_member', sessionId: 'cap-t9', teamId: 'acme', requestId: 'guidance-1', memberName: 'alice', content: 'Keep the corrected delivery wording when you continue.' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.replayed, true)
  assert.equal(r.json.changed, false)
  assert.equal((await readMailbox(h.stateRoot, 'acme', 'alice')).filter(message => message.requestId === 'guidance-1').length, 1)
})

test('installed runtime drains and reassigns a live assignee once, rejects replays of other edits, and revokes with a recorded reason', async t => {
  const h = await installed(t, 'handoff')
  const stuck = makeTeam('flow', { taskSeq: 1, tasks: [
    { id: 't1', subject: 'Stuck migration', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 2, attemptId: 'att-live', createdAt: 1000, updatedAt: 1500, output: 'Partial progress: schema draft ready' },
  ] })
  await createTeamDir(h.stateRoot, stuck)

  let r = await h.hit('POST', PREFIX + '/actions', { action: 'reassign_task', sessionId: 'cap-t9', teamId: 'acme'.replace('acme', 'flow'), expectedRevision: 0, requestId: 'handoff-1', taskId: 't1', assignee: 'bob', reason: 'Move the stuck work to the reviewer' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.action, 'reassign_task')
  assert.equal(r.json.changed, true)
  assert.equal(r.json.quiescence, 'quiescent')
  assert.equal(r.json.revision, 1)
  assert.equal(r.json.target, 'bob')
  assert.equal(r.json.previousAssignee, 'alice')
  assert.equal(r.json.task.assignee, 'bob')
  assert.equal(r.json.task.status, 'pending')
  assert.notEqual(r.json.task.reassigning, true)
  assert.equal(r.json.task.attemptId, undefined)
  assert.equal(r.json.task.attempt, 2)
  assert.equal(r.json.task.handoffProgress.from, 'alice')
  assert.equal(r.json.task.handoffProgress.to, 'bob')
  assert.match(r.json.task.handoffProgress.text, /Partial progress: schema draft ready/)
  assert.equal(r.json.task.output, 'Reassigned: Move the stuck work to the reviewer')
  assert.equal(h.cancelCalls.length, 1, 'the live assignee was cancelled exactly once')
  assert.deepEqual(h.cancelCalls[0], { reason: { kind: 'user' }, options: { keepInbox: true } })
  let raw = await readTeam(h.stateRoot, 'flow')
  assert.equal(raw.members.find(member => member.name === 'alice').stopping, undefined)
  assert.equal(raw.members.find(member => member.name === 'bob').stopping, undefined)
  assert.equal(raw.tasks[0].handoffFromMemberId, undefined)
  const handoffAudit = raw.supervision.audit.filter(entry => entry.action === 'reassign_task')
  assert.equal(handoffAudit.length, 2, 'intent and completion are separately audited')
  assert.equal(handoffAudit[0].details.fromLiveAttempt, true)
  assert.deepEqual(handoffAudit[0].fields, ['assignee', 'status', 'attemptId'])
  assert.equal(handoffAudit[1].details.resolved, true)
  assert.deepEqual(handoffAudit[1].fields, ['handoffCompleted'])

  // Replaying the committed handoff never repeats cancellation or issues a second handoff.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'reassign_task', sessionId: 'cap-t9', teamId: 'flow', expectedRevision: 0, requestId: 'handoff-1', taskId: 't1', assignee: 'bob', reason: 'Move the stuck work to the reviewer' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.replayed, true)
  assert.equal(r.json.quiescence, 'quiescent')
  assert.equal(r.json.task.assignee, 'bob')
  assert.equal(h.cancelCalls.length, 1)
  assert.equal((await readTeam(h.stateRoot, 'flow')).supervision.audit.filter(entry => entry.action === 'reassign_task').length, 2)

  // Reusing an idempotency key for a different handoff fails closed.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'reassign_task', sessionId: 'cap-t9', teamId: 'flow', expectedRevision: 0, requestId: 'handoff-1', taskId: 't1', assignee: 'alice', reason: 'A different request' })
  assert.equal(r.status, 409, r.text)
  assert.equal(r.json.code, 'idempotency_conflict')
  assert.equal(h.cancelCalls.length, 1)

  // Revoking clears the stuck assignment, retains the attempt watermark, and records why.
  r = await h.hit('POST', PREFIX + '/actions', { action: 'revoke_task', sessionId: 'cap-t9', teamId: 'flow', expectedRevision: 1, requestId: 'revoke-1', taskId: 't1', reason: 'Superseded by the simplified approach' })
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.action, 'revoke_task')
  assert.equal(r.json.changed, true)
  assert.equal(r.json.revision, 2)
  assert.equal(r.json.target, '')
  assert.equal(r.json.task.assignee, undefined)
  assert.equal(r.json.task.status, 'pending')
  assert.equal(r.json.task.attempt, 3, 'the real scheduler started bob after handoff, advancing the durable attempt watermark from 2 to 3')
  assert.equal(r.json.task.attemptId, undefined)
  assert.equal(r.json.task.output, 'Revoked: Superseded by the simplified approach')
  assert.equal(h.cancelCalls.length, 1, 'the fake host exposes no live bob activation to cancel')
  raw = await readTeam(h.stateRoot, 'flow')
  assert.equal(raw.supervision.revision, 2)
  const revokeAudit = raw.supervision.audit.filter(entry => entry.action === 'revoke_task')
  assert.equal(revokeAudit.length, 2, 'revocation intent and completion are separately audited')
  assert.deepEqual(revokeAudit.map(entry => entry.assignee), [undefined, undefined])
  assert.deepEqual(revokeAudit[0].fields, ['assignee', 'status'], 'revocation leaves no successor capability to invalidate')
  assert.equal(revokeAudit[0].details.fromLiveAttempt, true, 'the scheduler handed the task to bob before the owner revoked it')
  assert.deepEqual(revokeAudit[1].fields, ['handoffCompleted'])
  assert.equal(revokeAudit[1].details.resolved, true)
  const finalState = await h.hit('GET', PREFIX + '/state?sessionId=cap-t9&teamId=flow')
  assert.equal(finalState.status, 200, finalState.text)
  assert.equal(finalState.json.revision, 2)
  const revokedTask = finalState.json.tasks.find(task => task.id === 't1')
  assert.equal(revokedTask.assignee, undefined)
  assert.equal(revokedTask.status, 'pending')
});

test('message_member steers a running assigned member without pausing the team or rotating its attempt', async t => {
  const h = await installed(t, 'steer')
  const team = makeTeam('live-steer', {
    runtimeControl: { ...initialRunningRuntimeControl(1000), revision: 0 },
    members: [
      { id: 'mem-alice', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'working' },
      { id: 'mem-bob', name: 'bob', role: 'reviewer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
    ],
    tasks: [
      { id: 't1', subject: 'Running report', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 2, attemptId: 'att-live-running', claimedAt: 1500, startedAt: 1600, createdAt: 1000, updatedAt: 1600 },
      { id: 't2', subject: 'Untouched follow-up', status: 'pending', assignee: 'bob', dependencies: ['t1'], attempt: 0, createdAt: 1000, updatedAt: 1000 },
    ],
  })
  await createTeamDir(h.stateRoot, team)
  const content = 'Include the edge case in the report you are already writing.'
  const body = { action: 'message_member', sessionId: 'cap-t9', teamId: 'live-steer', requestId: 'steer-live', memberName: 'alice', content }
  let r = await h.hit('POST', PREFIX + '/actions', body)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.action, 'message_member')
  assert.equal(r.json.delivered, true, 'the live member received a steer delivery')
  assert.equal(r.json.deliveryState, 'delivered')
  assert.equal(r.json.selectiveWake, false, 'a running team needs no selective wake')
  assert.equal(r.json.changed, true)
  assert.equal(r.json.messageId.length > 0, true)
  assert.equal(h.cancelCalls.length, 0, 'messaging a running member does not cancel it')
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.deliveries[0].childId, 'mem-alice')
  assert.equal(h.deliveries[0].delivery, 'steer')
  assert.match(h.deliveries[0].text, /Include the edge case in the report you are already writing\./)
  const raw = await readTeam(h.stateRoot, 'live-steer')
  assert.equal(raw.runtimeControl.status, 'running')
  assert.equal(raw.runtimeControl.revision, 0, 'a mid-run message does not pause or bump runtime control')
  assert.equal(raw.supervision.members.alice?.paused, undefined)
  const task = raw.tasks.find(candidate => candidate.id === 't1')
  assert.equal(task.status, 'in_progress')
  assert.equal(task.assignee, 'alice')
  assert.equal(task.attempt, 2)
  assert.equal(task.attemptId, 'att-live-running', 'the running attempt keeps its capability and identity')
  const mail = await readMailbox(h.stateRoot, 'live-steer', 'alice')
  assert.equal(mail.length, 1)
  assert.equal(mail[0].to, 'alice')
  assert.equal(mail[0].from, 'user')
  assert.equal(mail[0].content, content)
  assert.equal(mail[0].requestId, 'steer-live')
  assert.equal(typeof mail[0].deliveredAt, 'number')
  const steerAudits = raw.supervision.audit.filter(event => event.action === 'message_member')
  assert.equal(steerAudits.length, 1)
  assert.equal(Object.hasOwn(steerAudits[0], 'content'), false)
  assert.equal(JSON.stringify(raw.supervision.audit).includes('Include the edge case'), false)

  // An idempotent retry neither adds another inbox item nor steers the running agent again.
  r = await h.hit('POST', PREFIX + '/actions', body)
  assert.equal(r.status, 200, r.text)
  assert.equal(r.json.replayed, true)
  assert.equal(r.json.changed, false)
  assert.equal(r.json.deliveryState, 'delivered')
  assert.equal(h.deliveries.length, 1)
  assert.equal(h.cancelCalls.length, 0)
  const after = await readTeam(h.stateRoot, 'live-steer')
  assert.equal(after.supervision.audit.filter(event => event.action === 'message_member').length, 1)
  const mailAfter = await readMailbox(h.stateRoot, 'live-steer', 'alice')
  assert.equal(mailAfter.length, 1)
  assert.equal(after.tasks.find(candidate => candidate.id === 't1').attemptId, 'att-live-running')
});
