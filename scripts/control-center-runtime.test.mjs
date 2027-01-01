/** t7 control-center: durable threads, staged instructions, notifications and ordered fallback. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { ControlCenter, ControlCenterError, redactControlText, CONTROL_CENTER_STORE_FILE } from '../lib/control-center.js'
import { createControlCenterRoutes, CONTROL_CENTER_ROUTE_PATHS } from '../lib/control-center-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir, readTeam, writeTeam, initialRunningRuntimeControl, PROCESS_RUNTIME_OWNER_ID, readMailbox, appendMailbox, withTeamLock } from '../lib/state.js'
import { resumeTeamWork } from '../lib/runtime-control.js'
import { installTeamScheduler } from '../lib/scheduler.js'
import { effectiveMemberRoute, installMemberSelectionRuntime, normalizeMemberFallbackChain, resolveMemberFallbackChain, selectOrderedFallbackRoute, MAX_FALLBACK_CHAIN } from '../lib/members.js'
import { TEAM_TOOL_NAMES, MEMBER_TOOL_NAMES, CAPTAIN_TOOL_NAMES } from '../lib/tool-names.js'
import { BUILTIN_DENY_TOOLS, resolveMemberToolFilter } from '../lib/tool-policies.js'

function teamFixture(now = 1_700_000_000_000) {
  const control = initialRunningRuntimeControl(now)
  return {
    id: 'alpha', name: 'Alpha', captainSessionId: 'captain-1', createdAt: now, phase: 'running', taskSeq: 2,
    runtimeControl: control,
    members: [
      { id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', executionPrompt: 'Original member instruction', joinedAt: now, status: 'working' },
      { id: 'child-b', name: 'bob', role: 'review', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: 'idle' },
    ],
    tasks: [
      { id: 't1', subject: 'API', description: 'Original task instruction', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: now, updatedAt: now },
      { id: 't2', subject: 'Docs', description: 'Write docs', status: 'pending', assignee: 'bob', dependencies: [], attempt: 0, createdAt: now, updatedAt: now },
    ],
  }
}

async function workspace(t, label, mutate) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-control-center-' + label + '-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const stateRoot = join(dir, '.agent-teams')
  const ws = { workspace: dir, stateRoot, now: 1_700_000_000_000 }
  const team = teamFixture(ws.now)
  if (mutate !== undefined) await mutate(team, ws)
  await createTeamDir(stateRoot, team)
  return ws
}

async function pauseTeam(ws) {
  const team = await readTeam(ws.stateRoot, 'alpha')
  const previous = team.runtimeControl ?? initialRunningRuntimeControl(ws.now)
  team.runtimeControl = { status: 'paused', revision: previous.revision + 1, epoch: previous.epoch, ownerId: PROCESS_RUNTIME_OWNER_ID, updatedAt: ws.now, pausedAt: ws.now }
  await writeTeam(ws.stateRoot, team)
  return team
}

function openCenter(ws, deps = {}) {
  const wakes = []
  const audits = []
  const cc = new ControlCenter(ws.stateRoot, 'alpha', {
    now: () => ws.now,
    ...(deps.noDeliver === true ? {} : { deliverMailbox: async input => { wakes.push(input); return deps.wake ?? true } }),
    isMemberLive: () => deps.live ?? false,
    onAudit: event => { audits.push(event); if (deps.audit !== undefined) deps.audit(event) },
    ...(deps.stalledAfterMs === undefined ? {} : { stalledAfterMs: deps.stalledAfterMs }),
  })
  return { cc, wakes, audits }
}

function secretThreadContent() {
  return 'Deploy token Authorization: Bearer abcdefghijklmnop1234 and api_key=supersecretvalue plus sk-1234567890abcdefghijklmnop and ghp_1234567890abcdefghijklmnop'
}

function assertRedacted(value) {
  for (const secret of ['abcdefghijklmnop1234', 'supersecretvalue', 'sk-1234567890abcdefghijklmnop', 'ghp_1234567890abcdefghijklmnop']) {
    assert.equal(value.includes(secret), false, 'secret leaked: ' + secret)
  }
  assert.match(value, /\[REDACTED\]/)
}

test('control-center tool metadata classifies it captain-only across capability and policy derivations', () => {
  const name = 'agent_teams_control_center'
  assert.ok(TEAM_TOOL_NAMES.includes(name), 'registered team metadata includes the control-center tool')
  assert.ok(!MEMBER_TOOL_NAMES.includes(name), 'members never receive the control-center tool')
  assert.ok(CAPTAIN_TOOL_NAMES.includes(name), 'captain-only derivation includes the control-center tool')
  assert.ok(BUILTIN_DENY_TOOLS.includes(name), 'member deny list includes the control-center tool')
  const builtin = resolveMemberToolFilter(undefined)
  assert.equal(builtin.allow, undefined, 'the built-in filter uses a deny list rather than admitting captain tools')
  assert.ok(builtin.deny.includes(name))
  for (const denied of CAPTAIN_TOOL_NAMES) assert.ok(builtin.deny.includes(denied), denied + ' is denied to members')
  const ownerAllow = resolveMemberToolFilter({ allow: ['read', ...CAPTAIN_TOOL_NAMES] })
  assert.deepEqual(ownerAllow.allow, ['read', ...MEMBER_TOOL_NAMES])
  assert.ok(ownerAllow.deny.includes(name), 'an owner allow-list cannot expose it to ordinary member scopes')
  assert.deepEqual(TEAM_TOOL_NAMES.filter(name => !MEMBER_TOOL_NAMES.includes(name)), [...CAPTAIN_TOOL_NAMES])
})

test('threads: ordered replies, per-recipient mailbox delivery, acknowledgements and restart', async t => {
  const ws = await workspace(t, 'threads')
  const first = openCenter(ws, { noDeliver: true })
  ws.now += 10
  const created = await first.cc.createThread({ actor: 'user', participants: ['captain', 'alice', 'bob'], title: 'Release 0.4', content: secretThreadContent(), requestId: 'req-create-1' })
  assert.equal(created.ok, true)
  const threadId = created.thread.id
  assert.deepEqual(created.thread.participants, ['user', 'captain', 'alice', 'bob'])
  assert.equal(created.thread.messages[0].sequence, 1)
  assert.deepEqual(created.thread.messages[0].deliveries.map(d => d.recipient).sort(), ['alice', 'bob', 'captain'])
  assert.equal(created.thread.messages[0].deliveries.every(d => d.state === 'queued'), true)
  assertRedacted(created.thread.messages[0].content)
  assert.equal(first.wakes.length, 0, 'wake=false returns durable queued delivery without claiming a live turn')
  for (const recipient of ['captain', 'alice', 'bob']) {
    const inbox = await readMailbox(ws.stateRoot, 'alpha', recipient)
    assert.equal(inbox.length, 1, recipient + ' receives one durable mailbox row')
    assert.equal(inbox[0].from, 'user')
    assert.equal(inbox[0].threadId, threadId)
    assert.equal(inbox[0].threadRootId, created.thread.rootId)
    assert.equal(inbox[0].threadMessageId, created.thread.messages[0].id)
    assertRedacted(inbox[0].content)
  }
  // Replaying the same create is idempotent, including after a restart.
  const reopened = openCenter(ws, { wake: false }).cc
  const replay = await reopened.createThread({ actor: 'user', participants: ['captain', 'alice', 'bob'], title: 'Release 0.4', content: secretThreadContent(), requestId: 'req-create-1' })
  assert.equal(replay.thread.id, threadId)
  assert.equal(replay.replayed, true)
  assert.equal((await reopened.listThreads()).threads.length, 1)
  await assert.rejects(() => reopened.createThread({ actor: 'user', participants: ['alice'], title: 'Different payload', content: 'other', requestId: 'req-create-1' }), e => e.code === 'idempotency_conflict' && e.status === 409)
  // Concurrent participant replies serialize into one total order.
  const authors = ['user', 'alice', 'bob', 'captain', 'user', 'alice', 'bob', 'captain']
  const replies = await Promise.all(authors.map((actor, index) => reopened.replyToThread({ threadId, actor, content: 'reply-' + String(index + 1), requestId: 'reply-req-' + String(index + 1) })))
  assert.equal(replies.every(r => r.ok === true && r.replayed === undefined), true)
  for (const reply of replies) {
    assert.equal(reply.thread.messages.at(-1).rootId, created.thread.rootId)
    assert.equal(reply.thread.messages.at(-1).replyTo, created.thread.rootId)
  }
  const listed = await reopened.listThreads({ participant: 'user', id: threadId })
  const thread = listed.thread
  assert.deepEqual(thread.messages.map(m => m.sequence), [1,2,3,4,5,6,7,8,9])
  assert.equal(thread.messages[0].replyTo, null)
  assert.equal(thread.messages.slice(1).every(m => m.replyTo === thread.rootId && m.threadId === threadId && m.rootId === thread.rootId), true)
  assert.deepEqual(thread.messages.slice(1).map(m => m.content).sort(), authors.map((_, i) => 'reply-' + String(i + 1)).sort())
  // Explicit reply-to is validated against this thread only.
  const rootId = thread.messages[0].id
  const threaded = await reopened.replyToThread({ threadId, actor: 'alice', content: 'answers root', replyTo: rootId, requestId: 'reply-thread-target' })
  assert.equal(threaded.thread.messages.at(-1).sequence, 10)
  assert.equal(threaded.thread.messages.at(-1).replyTo, rootId)
  const replayReply = await reopened.replyToThread({ threadId, actor: 'alice', content: 'answers root', replyTo: rootId, requestId: 'reply-thread-target' })
  assert.equal(replayReply.replayed, true)
  assert.equal(replayReply.thread.messages.length, 10, 'replayed reply never appends another message')
  await assert.rejects(() => reopened.replyToThread({ threadId, actor: 'alice', content: 'bad target', replyTo: 'msg_unknown' }), e => e.status === 400 && e.code === 'invalid_request')
  await assert.rejects(() => reopened.replyToThread({ threadId, actor: 'mallory', content: 'intruder' }), e => e.status === 403)
  // Retrying the flush and concurrent flushes never duplicates a mailbox row.
  await reopened.flushDeliveries()
  await Promise.all([reopened.flushDeliveries(), reopened.flushDeliveries(), reopened.flushDeliveries()])
  const finalThread = (await reopened.listThreads({ participant: 'user', id: threadId })).thread
  assert.equal(finalThread.messages.length, 10)
  for (const recipient of ['captain', 'alice', 'bob']) {
    const inbox = await readMailbox(ws.stateRoot, 'alpha', recipient)
    const expected = finalThread.messages.filter(m => m.from !== recipient).map(m => m.sequence)
    assert.equal(inbox.length, expected.length, recipient + ' has exactly one mailbox row per message not authored by them')
    assert.deepEqual(inbox.map(m => finalThread.messages.find(row => row.id === m.threadMessageId)?.sequence), expected, recipient + ' receives messages in thread sequence order')
    assert.equal(new Set(inbox.map(m => m.id)).size, inbox.length)
    for (const m of inbox) assert.equal(m.to, recipient)
  }
  // Read state is per participant, advances only, and computes unread excluding own messages.
  const beforeRead = await reopened.listThreads({ participant: 'bob', id: threadId })
  const bobCursor = Math.max(...finalThread.messages.filter(m => m.from === 'bob').map(m => m.sequence))
  assert.equal(beforeRead.thread.reads['bob'].lastReadSequence, bobCursor, 'each reply advances its author read cursor')
  const unreadAfter = seq => finalThread.messages.filter(m => m.sequence > seq && m.from !== 'bob').length
  assert.equal(beforeRead.thread.unread['bob'], unreadAfter(bobCursor))
  assert.ok(beforeRead.thread.unread['bob'] > 0)
  const partialTarget = Math.min(9, bobCursor + 2)
  const bobPartial = await reopened.markThreadRead({ threadId, reader: 'bob', upToSequence: partialTarget })
  assert.equal(bobPartial.thread.reads['bob'].lastReadSequence, partialTarget)
  assert.equal(bobPartial.thread.unread['bob'], unreadAfter(partialTarget))
  const bobRegress = await reopened.markThreadRead({ threadId, reader: 'bob', upToSequence: 2 })
  assert.equal(bobRegress.thread.reads['bob'].lastReadSequence, partialTarget, 'read watermark never moves backward')
  const bobHead = await reopened.markThreadRead({ threadId, reader: 'bob', upToSequence: 999 })
  assert.equal(bobHead.thread.reads['bob'].lastReadSequence, 10, 'watermark clamps to thread head')
  assert.equal(bobHead.thread.unread['bob'], 0)
  assert.equal((await reopened.listThreads({ participant: 'captain', id: threadId })).thread.unread['captain'] > 0, true)
  await assert.rejects(() => reopened.markThreadRead({ threadId, reader: 'mallory' }), e => e.status === 403)
  // Restart: a new instance sees the same ordered history and cursor.
  const restarted = openCenter(ws).cc
  const afterRestart = await restarted.listThreads({ participant: 'user', id: threadId })
  assert.deepEqual(afterRestart.thread.messages.map(m => m.sequence), [1,2,3,4,5,6,7,8,9,10])
  assert.equal(afterRestart.thread.reads['bob'].lastReadSequence, 10)
  assert.equal(afterRestart.thread.messages.find(m => m.sequence === 1).content, created.thread.messages[0].content)
  const raw = readFileSync(join(ws.stateRoot, 'alpha', CONTROL_CENTER_STORE_FILE), 'utf8')
  assertRedacted(raw)
  assert.equal(raw.includes('abcdefghijklmnop1234'), false)
})

function routeHarness(ws, getCenter, getGate, warnings) {
  const routes = []
  const server = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, getGate)
  for (const route of createControlCenterRoutes({
    resolveTeamTarget: (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: ws.workspace, stateRoot: ws.stateRoot } : undefined,
    controlCenter: () => getCenter(),
    warn: message => warnings.push(message),
  })) server.register({ kind: 'exact', path: route.path, handler: route.handler })
  async function call(method, path, body, peer) {
    const pathname = path.split('?')[0]
    const route = routes.find(item => item.path === pathname)
    if (route === undefined) return { status: 404, text: '', json: undefined, headers: {} }
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
    req.method = method; req.url = path; req.headers = {}
    const chunks = []; let status = 0; let headers = {}
    const res = { writeHead(code, extra = {}) { status = code; headers = { ...headers, ...extra }; return res }, end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) } }
    await route.handler(req, res, peer)
    const text = Buffer.concat(chunks).toString('utf8')
    let json; try { json = JSON.parse(text) } catch {}
    return { status, headers, text, json }
  }
  return { routes, call }
}

test('routes: authenticated owner access, validation, HTTP semantics and redaction', async t => {
  const ws = await workspace(t, 'routes')
  await pauseTeam(ws)
  const center = openCenter(ws)
  const gate = { current: undefined }
  const warnings = []
  const h = routeHarness(ws, () => center.cc, () => gate.current, warnings)
  assert.equal(h.routes.length, 7)
  assert.equal(h.routes.every(route => route.auth === 'required' && route.kind === 'exact'), true, 'every route is wrapped as required-auth exact')
  const base = '/plugins/dsh-agent-teams/control-center'
  const query = '?sessionId=captain-1&teamId=alpha'
  // Missing or rejecting host authentication fails closed before touching state.
  let r = await h.call('GET', base + query)
  assert.equal(r.status, 503); assert.deepEqual(r.json, { error: 'authentication unavailable' }); assert.equal(r.headers['cache-control'], 'no-store')
  gate.current = { requestRejection: () => 401 }
  for (const [method, path, body] of [['GET', base + query, undefined], ['POST', base + '/threads', { sessionId: 'captain-1', teamId: 'alpha', participants: ['alice'], content: 'must not persist' }]]) {
    r = await h.call(method, path, body)
    assert.equal(r.status, 401); assert.deepEqual(r.json, { error: 'unauthorized' }); assert.equal(r.headers['cache-control'], 'no-store')
  }
  gate.current = { requestRejection: () => 403 }
  r = await h.call('GET', base + query)
  assert.equal(r.status, 403); assert.deepEqual(r.json, { error: 'forbidden' })
  assert.equal((await center.cc.listThreads()).threads.length, 0, 'unauthenticated requests never mutate state')
  // Harness 0.2.3+: owner peer admitted, guest/aborted peer rejected by wrapper.
  r = await h.call('GET', base + query, undefined, { principal: { kind: 'guest' }, signal: new AbortController().signal })
  assert.equal(r.status, 403); assert.equal(r.json.error, 'forbidden')
  const aborted = new AbortController(); aborted.abort()
  r = await h.call('GET', base + query, undefined, { principal: { kind: 'owner' }, signal: aborted.signal })
  assert.equal(r.status, 401)
  const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  gate.current = { requestRejection: () => undefined }
  r = await h.call('GET', base + query, undefined, ownerPeer)
  assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.revision, 0); assert.equal(r.headers['cache-control'], 'no-store')
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
  // Request validation and method semantics.
  for (const [method, path, body, status, allow] of [
    ['GET', base + '?teamId=alpha', undefined, 400],
    ['GET', base + '?sessionId=other&teamId=alpha', undefined, 404],
    ['GET', base + '?sessionId=captain-1&teamId=other', undefined, 404],
    ['POST', base, { sessionId: 'captain-1', teamId: 'alpha' }, 405, 'GET'],
    ['DELETE', base, undefined, 405, 'GET'],
    ['GET', base + '/threads/reply' + query, undefined, 405, 'POST'],
    ['POST', base + '/threads', { sessionId: 'captain-1', teamId: 'alpha', content: 'missing participants' }, 400],
    ['POST', base + '/threads', { sessionId: 'captain-1', teamId: 'alpha', participants: ['alice'], title: 7, content: 'x' }, 400],
    ['POST', base + '/threads/reply', { sessionId: 'captain-1', teamId: 'alpha', threadId: 'missing', content: 'x' }, 404],
    ['POST', base + '/threads/read', { sessionId: 'captain-1', teamId: 'alpha', threadId: 'missing', upToSequence: -1 }, 400],
    ['GET', base + '/instructions' + query + '&targetKind=member', undefined, 400],
    ['GET', base + '/instructions' + query + '&targetKind=alien&targetId=alice', undefined, 400],
    ['POST', base + '/instructions', { sessionId: 'captain-1', teamId: 'alpha', target: { kind: 'member', id: 'alice' }, instruction: 'x', reason: 'y', expectedTeamRevision: 'one' }, 400],
    ['GET', base + '/notifications' + query + '&type=unknown', undefined, 400],
    ['GET', base + '/notifications' + query + '&stalledAfterMs=99999999', undefined, 400],
    ['POST', base + '/notifications/read', { sessionId: 'captain-1', teamId: 'alpha', ids: 'not-array' }, 400],
  ]) {
    r = await h.call(method, path, body, ownerPeer)
    assert.equal(r.status, status, method + ' ' + path + ' -> ' + r.text)
    if (allow !== undefined) assert.equal(r.headers.allow, allow)
    assert.equal(r.headers['cache-control'], 'no-store')
    if (status >= 400 && r.text !== '') { assert.equal(typeof r.json.error, 'string'); assert.equal(typeof r.json.code, 'string') }
  }
  for (const raw of ['{bad json', '', '"string"']) {
    r = await h.call('POST', base + '/threads', raw, ownerPeer)
    assert.equal(r.status, 400, 'malformed body ' + JSON.stringify(raw)); assert.equal(r.json.code, 'invalid_request')
  }
  // Real route writes use actor=user and never trust a caller-supplied actor/editedBy.
  const created = await h.call('POST', base + '/threads', { sessionId: 'captain-1', teamId: 'alpha', participants: ['captain', 'alice'], content: secretThreadContent(), actor: 'captain', requestId: 'route-thread-1' }, ownerPeer)
  assert.equal(created.status, 200, created.text); assert.equal(created.json.ok, true)
  const threadId = created.json.thread.id
  assert.equal(created.json.thread.messages[0].from, 'user')
  assertRedacted(created.text)
  const reply = await h.call('POST', base + '/threads/reply', { sessionId: 'captain-1', teamId: 'alpha', threadId, content: 'owner reply via route', from: 'captain' }, ownerPeer)
  assert.equal(reply.status, 200, reply.text); assert.equal(reply.json.thread.messages.at(-1).from, 'user')
  const read = await h.call('POST', base + '/threads/read', { sessionId: 'captain-1', teamId: 'alpha', threadId, upToSequence: 1, reader: 'captain' }, ownerPeer)
  assert.equal(read.status, 200, read.text); assert.equal(read.json.thread.reads['user'].lastReadSequence, 2); assert.equal(read.json.thread.reads['captain'], undefined)
  const snapshot = await h.call('GET', base + query, undefined, ownerPeer)
  assert.equal(snapshot.status, 200); assert.equal(snapshot.json.threads.length, 1); assertRedacted(snapshot.text)
  const listed = await h.call('GET', base + '/threads' + query + '&threadId=' + threadId, undefined, ownerPeer)
  assert.equal(listed.status, 200); assert.equal(listed.json.thread.id, threadId)
  const staged = await h.call('POST', base + '/instructions', { sessionId: 'captain-1', teamId: 'alpha', target: { kind: 'task', id: 't1' }, instruction: 'Route edited instruction', reason: 'clarify scope', requestId: 'route-edit-1', editedBy: 'captain' }, ownerPeer)
  assert.equal(staged.status, 200, staged.text); assert.equal(staged.json.applied, false); assert.equal(staged.json.revision.revision, 1); assert.equal(staged.json.revision.status, 'pending'); assert.equal(Number.isInteger(staged.json.teamRuntimeRevision), true)
  const instructions = await h.call('GET', base + '/instructions' + query + '&targetKind=task&targetId=t1', undefined, ownerPeer)
  assert.equal(instructions.status, 200); assert.equal(instructions.json.revisions[0].next, 'Route edited instruction'); assert.equal(instructions.json.revisions[0].editedBy, 'user'); assert.equal(instructions.json.revisions[0].status, 'pending'); assert.deepEqual(instructions.json.target, { kind: 'task', id: 't1' })
  const notifications = await h.call('GET', base + '/notifications' + query + '&unreadOnly=true&type=approval_required', undefined, ownerPeer)
  assert.equal(notifications.status, 200); assert.equal(Array.isArray(notifications.json.notifications), true)
  const marked = await h.call('POST', base + '/notifications/read', { sessionId: 'captain-1', teamId: 'alpha', all: true }, ownerPeer)
  assert.equal(marked.status, 200); assert.equal(marked.json.ok, true)
  assert.equal(warnings.length, 0)
})

function resumeHarness(ws) {
  const warnings = []
  const steers = []
  const events = []
  const captain = { id: 'captain-1', status: 'idle', session: { header: { cwd: ws.workspace }, events: [], append(type, data) { events.push({ type, data }) } }, steer(message) { steers.push(message) } }
  const ctx = { logger: { debug() {}, info() {}, warn(message) { warnings.push(message) } }, agents: { get: id => id === captain.id ? captain : undefined, list: () => [captain] } }
  const dispatches = []
  const kicks = []
  const scheduler = { clearParkedAttempt() {}, parkAttempt() {}, kickTeam: async (_workspace, teamId) => { kicks.push(teamId) } }
  const dispatchMember = async (...args) => { dispatches.push(args); return true }
  return { ctx, captain, dispatchMember, dispatches, kicks, warnings, steers, events, scheduler, inFlightResumes: new Map() }
}

test('instructions: pause gate, CAS, append-only revision history and ownership checks', async t => {
  const ws = await workspace(t, 'instructions-gate')
  const center = openCenter(ws)
  const original = await readTeam(ws.stateRoot, 'alpha')
  // Running attempts are never rewritten: staging is refused until an explicit pause.
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'while running', reason: 'test', editedBy: 'user' }), e => e.status === 409 && e.code === 'team_not_paused' && e.details.status === 'running')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'while running', reason: 'test', editedBy: 'captain' }), e => e.status === 409 && e.code === 'team_not_paused')
  assert.equal(center.audits.length, 0, 'refused edits emit no success audit')
  await pauseTeam(ws)
  const paused = await readTeam(ws.stateRoot, 'alpha')
  const rev = paused.runtimeControl.revision
  assert.deepEqual(await center.cc.listInstructions(), { ok: true, instructions: [] })
  ws.now += 100
  const first = await center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'First member amendment', reason: 'initial clarification', editedBy: 'user', requestId: 'edit-member-1', expectedTeamRevision: rev })
  assert.equal(first.ok, true); assert.equal(first.applied, false); assert.equal(first.teamRuntimeRevision, rev)
  assert.deepEqual(first.revision, { revision: 1, target: { kind: 'member', id: 'alice' }, previous: 'Original member instruction', next: 'First member amendment', reason: 'initial clarification', editedBy: 'user', editedAt: ws.now, status: 'pending', requestId: 'edit-member-1' })
  // The staging write does not touch the team instruction or runtime control.
  assert.deepEqual((await readTeam(ws.stateRoot, 'alpha')).members.find(m => m.name === 'alice'), original.members.find(m => m.name === 'alice'))
  const replayed = await center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'First member amendment', reason: 'initial clarification', editedBy: 'user', requestId: 'edit-member-1', expectedTeamRevision: rev })
  assert.deepEqual(replayed, first, 'request replay returns the recorded receipt even without CAS input')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'Forged replay payload', reason: 'initial clarification', editedBy: 'user', requestId: 'edit-member-1' }), e => e.status === 409 && e.code === 'idempotency_conflict')
  ws.now += 100
  const second = await center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'Combined final member instruction', reason: 'fold both clarifications', editedBy: 'captain', requestId: 'edit-member-2', expectedTeamRevision: rev })
  assert.equal(second.revision.revision, 2); assert.equal(second.revision.previous, 'First member amendment'); assert.equal(second.revision.editedBy, 'captain')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'stale write', reason: 'stale', editedBy: 'user', expectedTeamRevision: rev - 1 }), e => e.status === 409 && e.code === 'revision_conflict' && e.details.currentRevision === rev && e.details.expectedRevision === rev - 1)
  ws.now += 100
  const taskEdit = await center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'New task order', reason: 'scope correction', editedBy: 'user', requestId: 'edit-task-1', expectedTeamRevision: rev })
  assert.equal(taskEdit.revision.previous, 'Original task instruction'); assert.equal(taskEdit.revision.status, 'pending')
  const all = await center.cc.listInstructions()
  assert.equal(all.instructions.length, 2)
  assert.deepEqual(all.instructions.find(row => row.target.kind === 'member').revisions.map(r => r.next), ['First member amendment', 'Combined final member instruction'])
  const one = await center.cc.listInstructions({ target: { kind: 'task', id: 't1' } })
  assert.equal(one.revisions.length, 1); assert.deepEqual(one.revisions[0], taskEdit.revision)
  // Forged authors and unknown/blank targets are refused without storage changes.
  for (const editedBy of ['alice', 'mallory', 'Captain', '']) await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'forged', reason: 'forged', editedBy }), e => e.status === 403 || (editedBy === '' && e.status === 400))
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'member', id: 'nobody' }, instruction: 'x', reason: 'y', editedBy: 'user' }), e => e.status === 404 && e.code === 'target_not_found')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't999' }, instruction: 'x', reason: 'y', editedBy: 'captain' }), e => e.status === 404 && e.code === 'target_not_found')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: '   ', reason: 'y', editedBy: 'user' }), e => e.status === 400 && e.code === 'invalid_request')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'other', id: 't1' }, instruction: 'x', reason: 'y', editedBy: 'user' }), e => e.status === 400 && e.code === 'invalid_request')
  // Completed results can never be rewritten.
  const withCompleted = await readTeam(ws.stateRoot, 'alpha')
  withCompleted.tasks.find(task => task.id === 't2').status = 'completed'
  withCompleted.tasks.find(task => task.id === 't2').output = 'final immutable docs result'
  await writeTeam(ws.stateRoot, withCompleted)
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't2' }, instruction: 'rewrite history', reason: 'never', editedBy: 'user' }), e => e.status === 409 && e.code === 'task_terminal')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't2' }, instruction: 'rewrite history', reason: 'never', editedBy: 'captain' }), e => e.status === 409 && e.code === 'task_terminal')
  // Partial mode protects only explicitly active members and their in-flight tasks.
  const partial = await readTeam(ws.stateRoot, 'alpha')
  partial.runtimeControl = { ...partial.runtimeControl, status: 'partial', activeMemberNames: ['alice'] }
  await writeTeam(ws.stateRoot, partial)
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'while active', reason: 'test', editedBy: 'user' }), e => e.status === 409 && e.code === 'member_still_running')
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'while active', reason: 'test', editedBy: 'user' }), e => e.status === 409 && e.code === 'task_still_running')
  const bobEdit = await center.cc.editInstruction({ target: { kind: 'member', id: 'bob' }, instruction: 'Bob may proceed', reason: 'inactive member', editedBy: 'user' })
  assert.equal(bobEdit.revision.status, 'pending')
  // Pausing/halting/staged transitions are rejected explicitly.
  const pausing = await readTeam(ws.stateRoot, 'alpha'); pausing.runtimeControl = { ...pausing.runtimeControl, status: 'pausing' }; await writeTeam(ws.stateRoot, pausing)
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'member', id: 'bob' }, instruction: 'while pausing', reason: 'test', editedBy: 'user' }), e => e.status === 409 && e.code === 'team_transitioning')
  const halted = await readTeam(ws.stateRoot, 'alpha'); halted.halted = true; halted.runtimeControl = { ...halted.runtimeControl, status: 'paused' }; await writeTeam(ws.stateRoot, halted)
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'while halted', reason: 'test', editedBy: 'user' }), e => e.status === 409 && e.code === 'team_not_paused')
  const durable = await readTeam(ws.stateRoot, 'alpha')
  assert.equal(durable.members.find(m => m.name === 'alice').executionPrompt, 'Original member instruction')
  assert.equal(durable.tasks.find(task => task.id === 't1').description, 'Original task instruction')
  assert.equal(durable.tasks.find(task => task.id === 't2').output, 'final immutable docs result')
  assert.equal(durable.members.find(m => m.name === 'alice').executionPrompt.includes('Combined'), false)
  // Audit carries identifiers only, never raw instruction bodies.
  assert.equal(center.audits.some(event => event.action === 'control-instruction-edited'), true)
  assert.equal(JSON.stringify(center.audits).includes('Combined final member instruction'), false)
})

test('resume applies staged instructions once to revived attempts and never rewrites completed results', async t => {
  const ws = await workspace(t, 'instructions-resume')
  await pauseTeam(ws)
  const center = openCenter(ws)
  const paused = await readTeam(ws.stateRoot, 'alpha')
  const rev = paused.runtimeControl.revision
  // Stage valid edits, then let a concurrent pre-resume completion change one target.
  await center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'First member amendment', reason: 'clarify', editedBy: 'user', expectedTeamRevision: rev })
  await center.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'Combined final member instruction', reason: 'combine', editedBy: 'captain', expectedTeamRevision: rev, requestId: 'edit-member-2' })
  await center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'New task order', reason: 'scope', editedBy: 'user', expectedTeamRevision: rev, requestId: 'edit-task-1' })
  const totalBefore = (await readTeam(ws.stateRoot, 'alpha'))
  assert.equal(totalBefore.tasks[0].status, 'in_progress')
  const h = resumeHarness(ws)
  const resumeInput = { ctx: h.ctx, scheduler: h.scheduler, dispatchMember: h.dispatchMember, stateRoot: ws.stateRoot, teamId: 'alpha', captain: h.captain, expectedRevision: rev, requestId: 'resume-apply-1', inFlightResumes: h.inFlightResumes,
    beforeResumeCommit: async ({ team, epoch }) => { await center.cc.applyPendingInstructions(team, { epoch, by: 'user' }) },
    afterResumeCommit: async ({ epoch }) => { await center.cc.finalizePendingInstructions({ epoch, by: 'user' }) } }
  const resumed = await resumeTeamWork(resumeInput)
  assert.equal(resumed.ok, true, JSON.stringify({ resumed, warnings: h.warnings, steers: h.steers, events: h.events, dispatches: h.dispatches })); assert.equal(resumed.status, 'running'); assert.deepEqual(resumed.resumedMembers, ['alice'])
  assert.equal(h.dispatches.length, 1)
  const dispatch = h.dispatches[0]
  assert.equal(dispatch[1], 'alpha'); assert.equal(dispatch[2], 'alice'); assert.equal(dispatch[4] instanceof AbortSignal, true); assert.equal(dispatch[5], 'queue'); assert.equal(dispatch[6], 'att-a1')
  const prompt = dispatch[3]
  assert.match(prompt, /New task order/); assert.match(prompt, /Combined final member instruction/); assert.match(prompt, /fencing_token=/); assert.match(prompt, /attempt_id att-a1/)
  assert.equal(prompt.includes('First member amendment'), false, 'only the latest folded instruction is delivered')
  assert.equal(prompt.includes('Original task instruction'), false)
  const team = await readTeam(ws.stateRoot, 'alpha')
  assert.equal(team.members.find(m => m.name === 'alice').executionPrompt, 'Combined final member instruction')
  const task = team.tasks.find(task => task.id === 't1')
  assert.equal(task.description, 'New task order'); assert.equal(task.attemptId, 'att-a1'); assert.equal(task.attempt, 1); assert.equal(task.status, 'in_progress')
  assert.equal(task.revisions.length, 1)
  assert.equal(task.revisions[0].by, 'user'); assert.equal(task.revisions[0].fields[0], 'description'); assert.equal(task.revisions[0].previous.description, 'Original task instruction'); assert.match(task.revisions[0].reason, /scope/)
  assert.equal(task.revisions[0].next, undefined, 'task revision snapshots never drop the new instruction into mutable history')
  assert.equal(team.runtimeControl.status, 'running'); assert.equal(team.runtimeControl.epoch, resumed.epoch)
  const stored = await center.cc.listInstructions()
  for (const record of stored.instructions) for (const revision of record.revisions) { assert.equal(revision.status, 'applied'); assert.equal(revision.appliedEpoch, resumed.epoch); assert.equal(revision.appliedBy, 'user') }
  const memberRecord = stored.instructions.find(row => row.target.kind === 'member')
  assert.deepEqual(memberRecord.revisions.map(r => r.status), ['applied', 'applied'], 'superseded first edit is retained as applied history, not dropped')
  const receipt = await center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'New task order', reason: 'scope', editedBy: 'user', requestId: 'edit-task-1', expectedTeamRevision: rev })
  assert.equal(receipt.applied, true); assert.equal(receipt.revision.status, 'applied'); assert.equal(receipt.revision.appliedEpoch, resumed.epoch); assert.equal(receipt.replayed, undefined); assert.equal(receipt.revision.appliedBy, 'user')
  assert.equal(h.warnings.length, 0, h.warnings.join('; '))
  // Exact and new resume replays already-running teams without waking or rewriting anyone.
  // Idempotent receipt replay is allowed before the live revision fence; a fresh request with a stale fence is not.
  const replay = await resumeTeamWork(resumeInput)
  await assert.rejects(() => resumeTeamWork({ ...resumeInput, requestId: 'resume-stale-after-running' }), e => e.status === 409, 'a fresh request carrying the stale expectedRevision is fenced')
  assert.equal(h.dispatches.length, 1)
  assert.equal(replay.status, 'already_running'); assert.equal(h.dispatches.length, 1)
  const generic = await resumeTeamWork({ ...resumeInput, expectedRevision: undefined, requestId: 'resume-after-running' })
  assert.equal(generic.status, 'already_running'); assert.equal(h.dispatches.length, 1)
  const after = await readTeam(ws.stateRoot, 'alpha')
  assert.deepEqual(after.tasks[0].revisions, task.revisions); assert.equal(after.tasks[0].description, 'New task order')
  // Once running, further edits are refused rather than silently rewriting this attempt.
  await assert.rejects(() => center.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'late second thoughts', reason: 'late', editedBy: 'user' }), e => e.status === 409 && e.code === 'team_not_paused')
  assert.equal((await readTeam(ws.stateRoot, 'alpha')).tasks[0].description, 'New task order')
})

test('resume crash windows: applying intent before team commit replays once; post-commit finalization reconciles without a second wake', async t => {
  // Window A: sidecar recorded applying, then the process died before the team snapshot committed.
  const wsA = await workspace(t, 'instructions-crash-before-commit')
  await pauseTeam(wsA)
  const centerA = openCenter(wsA)
  const pausedA = await readTeam(wsA.stateRoot, 'alpha')
  const revA = pausedA.runtimeControl.revision
  await centerA.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'Crash-safe member instructions', reason: 'clarify', editedBy: 'user', expectedTeamRevision: revA })
  await centerA.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'Crash-safe task order', reason: 'clarify', editedBy: 'captain', expectedTeamRevision: revA })
  const hA = resumeHarness(wsA)
  const inputA = { ctx: hA.ctx, scheduler: hA.scheduler, dispatchMember: hA.dispatchMember, stateRoot: wsA.stateRoot, teamId: 'alpha', captain: hA.captain, expectedRevision: revA, requestId: 'resume-crash-before-commit', inFlightResumes: hA.inFlightResumes }
  await assert.rejects(() => resumeTeamWork({ ...inputA, beforeResumeCommit: async ({ team, epoch }) => { await centerA.cc.applyPendingInstructions(team, { epoch, by: 'user' }); throw new Error('simulated crash before team snapshot commit') } }), /simulated crash before team snapshot commit/)
  const interruptedTeam = await readTeam(wsA.stateRoot, 'alpha')
  assert.equal(interruptedTeam.runtimeControl.status, 'paused'); assert.equal(interruptedTeam.runtimeControl.epoch, pausedA.runtimeControl.epoch)
  assert.equal(interruptedTeam.members.find(m => m.name === 'alice').executionPrompt, 'Original member instruction')
  assert.equal(interruptedTeam.tasks[0].description, 'Original task instruction')
  assert.equal(hA.dispatches.length, 0)
  // A fresh process reads the durable applying intent; nothing was committed yet.
  const restartedA = openCenter(wsA)
  const intentA = await restartedA.cc.listInstructions()
  assert.equal(intentA.instructions.length, 2)
  for (const row of intentA.instructions) { assert.equal(row.revisions[0].status, 'applying'); assert.equal(row.revisions[0].appliedEpoch, pausedA.runtimeControl.epoch + 1); assert.equal(row.revisions[0].appliedAt > 0, true) }
  assert.equal(hA.warnings.length, 0); assert.equal(hA.steers.length, 0)
  const hA2 = resumeHarness(wsA)
  const resumedA = await resumeTeamWork({ ...inputA, ctx: hA2.ctx, scheduler: hA2.scheduler, dispatchMember: hA2.dispatchMember, captain: hA2.captain, inFlightResumes: hA2.inFlightResumes, requestId: 'resume-after-crash-before-commit',
    beforeResumeCommit: async ({ team, epoch }) => { await restartedA.cc.applyPendingInstructions(team, { epoch, by: 'user' }) },
    afterResumeCommit: async ({ epoch }) => { await restartedA.cc.finalizePendingInstructions({ epoch, by: 'user' }) } })
  assert.equal(resumedA.ok, true); assert.equal(resumedA.status, 'running'); assert.equal(resumedA.epoch, pausedA.runtimeControl.epoch + 1)
  assert.deepEqual(resumedA.resumedMembers, ['alice']); assert.equal(hA2.dispatches.length, 1)
  const finalA = await readTeam(wsA.stateRoot, 'alpha')
  assert.equal(finalA.members.find(m => m.name === 'alice').executionPrompt, 'Crash-safe member instructions')
  assert.equal(finalA.tasks[0].description, 'Crash-safe task order'); assert.equal(finalA.tasks[0].revisions.length, 1, 'replayed intent appends history exactly once')
  assert.match(hA2.dispatches[0][3], /Crash-safe member instructions/); assert.match(hA2.dispatches[0][3], /Crash-safe task order/)
  const auditedA = await restartedA.cc.listInstructions()
  for (const row of auditedA.instructions) assert.equal(row.revisions[0].status, 'applied')
  assert.equal(hA2.warnings.length, 0, hA2.warnings.join('; '))

  // Window B: the team snapshot committed, but the finalization sidecar failed before recording applied receipts.
  const wsB = await workspace(t, 'instructions-crash-after-commit')
  await pauseTeam(wsB)
  const centerB = openCenter(wsB)
  const pausedB = await readTeam(wsB.stateRoot, 'alpha')
  const revB = pausedB.runtimeControl.revision
  await centerB.cc.editInstruction({ target: { kind: 'member', id: 'alice' }, instruction: 'Post-commit member instructions', reason: 'clarify', editedBy: 'captain', expectedTeamRevision: revB, requestId: 'commit-member-edit' })
  await centerB.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'Post-commit task order', reason: 'clarify', editedBy: 'user', expectedTeamRevision: revB, requestId: 'commit-task-edit' })
  const hB = resumeHarness(wsB)
  const resumedB = await resumeTeamWork({ ctx: hB.ctx, scheduler: hB.scheduler, dispatchMember: hB.dispatchMember, stateRoot: wsB.stateRoot, teamId: 'alpha', captain: hB.captain, expectedRevision: revB, requestId: 'resume-crash-after-commit', inFlightResumes: hB.inFlightResumes, beforeResumeCommit: async ({ team, epoch }) => { await centerB.cc.applyPendingInstructions(team, { epoch, by: 'user' }) }, afterResumeCommit: async () => { throw new Error('simulated receipt finalization outage') } })
  assert.equal(resumedB.ok, true); assert.equal(resumedB.status, 'running'); assert.equal(hB.dispatches.length, 1)
  assert.match(hB.warnings.join('; '), /after-resume commit observer failed.*simulated receipt finalization outage/)
  const committedB = await readTeam(wsB.stateRoot, 'alpha')
  assert.equal(committedB.tasks[0].description, 'Post-commit task order'); assert.equal(committedB.tasks[0].revisions.length, 1)
  const restartedB = openCenter(wsB)
  const pendingReceiptsB = await restartedB.cc.listInstructions()
  for (const row of pendingReceiptsB.instructions) { assert.equal(row.revisions[0].status, 'applying'); assert.equal(row.revisions[0].appliedEpoch, resumedB.epoch) }
  // Next explicit resume reaches already_running. The reconciliation hook finalizes only; no dispatch or team rewrite happens.
  const hB2 = resumeHarness(wsB)
  const reconciledB = await resumeTeamWork({ ctx: hB2.ctx, scheduler: hB2.scheduler, dispatchMember: hB2.dispatchMember, stateRoot: wsB.stateRoot, teamId: 'alpha', captain: hB2.captain, requestId: 'resume-reconcile-receipts', inFlightResumes: hB2.inFlightResumes, afterAlreadyRunning: async ({ epoch }) => { await restartedB.cc.finalizePendingInstructions({ epoch, by: 'user' }) } })
  assert.equal(reconciledB.ok, true); assert.equal(reconciledB.status, 'already_running'); assert.equal(reconciledB.epoch, resumedB.epoch); assert.equal(hB2.dispatches.length, 0); assert.equal(hB2.warnings.length, 0, hB2.warnings.join('; ')); assert.equal(hB2.steers.length, 0)
  const appliedB = await restartedB.cc.listInstructions()
  for (const row of appliedB.instructions) { assert.equal(row.revisions[0].status, 'applied'); assert.equal(row.revisions[0].appliedEpoch, resumedB.epoch); assert.equal(row.revisions[0].appliedBy, 'user') }
  const receiptB = await restartedB.cc.editInstruction({ target: { kind: 'task', id: 't1' }, instruction: 'Post-commit task order', reason: 'clarify', editedBy: 'user', requestId: 'commit-task-edit', expectedTeamRevision: revB })
  assert.equal(receiptB.revision.status, 'applied'); assert.equal(receiptB.revision.appliedEpoch, resumedB.epoch); assert.equal(receiptB.applied, true)
  const afterB = await readTeam(wsB.stateRoot, 'alpha')
  assert.deepEqual(afterB.tasks[0].revisions, committedB.tasks[0].revisions, 'reconciliation does not rewrite or duplicate task history')
  assert.equal(afterB.members.find(m => m.name === 'alice').executionPrompt, 'Post-commit member instructions')
  // Repeating reconciliation is inert and reports nothing left to finalize.
  assert.deepEqual(await restartedB.cc.finalizePendingInstructions({ epoch: resumedB.epoch, by: 'user' }), [])
  const twiceB = await resumeTeamWork({ ctx: hB2.ctx, scheduler: hB2.scheduler, dispatchMember: hB2.dispatchMember, stateRoot: wsB.stateRoot, teamId: 'alpha', captain: hB2.captain, requestId: 'resume-reconcile-again', inFlightResumes: hB2.inFlightResumes, afterAlreadyRunning: async ({ epoch }) => { await restartedB.cc.finalizePendingInstructions({ epoch, by: 'user' }) } })
  assert.equal(twiceB.status, 'already_running'); assert.equal(hB2.dispatches.length, 0); assert.equal(hB2.warnings.length, 0)
})

test('instructions staged for targets that disappear before resume are rejected, never applied to removed members or closed tasks', async t => {
  const ws = await workspace(t, 'instructions-reject-on-resume')
  await pauseTeam(ws)
  const center = openCenter(ws)
  const paused = await readTeam(ws.stateRoot, 'alpha')
  const rev = paused.runtimeControl.revision
  const originalDocsDescription = paused.tasks.find(task => task.id === 't2').description
  await center.cc.editInstruction({ target: { kind: 'member', id: 'bob' }, instruction: 'Never applies to a removed member', reason: 'obsolete', editedBy: 'user', requestId: 'removed-bob-edit', expectedTeamRevision: rev })
  await center.cc.editInstruction({ target: { kind: 'task', id: 't2' }, instruction: 'Never rewrites the completed docs', reason: 'obsolete', editedBy: 'captain', requestId: 'completed-docs-edit', expectedTeamRevision: rev })
  // These transitions happen after staging while the team is still paused.
  const changed = await readTeam(ws.stateRoot, 'alpha')
  changed.members.find(m => m.name === 'bob').status = 'removed'
  const docs = changed.tasks.find(task => task.id === 't2')
  docs.status = 'completed'; docs.output = 'final immutable docs result'; docs.completedAt = 123456
  await writeTeam(ws.stateRoot, changed)
  const h = resumeHarness(ws)
  const resumed = await resumeTeamWork({ ctx: h.ctx, scheduler: h.scheduler, dispatchMember: h.dispatchMember, stateRoot: ws.stateRoot, teamId: 'alpha', captain: h.captain, expectedRevision: rev, requestId: 'resume-with-obsolete-edits', inFlightResumes: h.inFlightResumes, beforeResumeCommit: async ({ team, epoch }) => { await center.cc.applyPendingInstructions(team, { epoch, by: 'user' }) }, afterResumeCommit: async ({ epoch }) => { await center.cc.finalizePendingInstructions({ epoch, by: 'user' }) } })
  assert.equal(resumed.ok, true); assert.equal(resumed.status, 'running'); assert.equal(resumed.resumedMembers.length, 1)
  assert.equal(h.dispatches.length, 1); assert.equal(h.warnings.length, 0, h.warnings.join('; '))
  assert.equal(h.dispatches.some(args => args[2] === 'bob'), false, 'a removed member is never re-dispatched')
  const final = await readTeam(ws.stateRoot, 'alpha')
  assert.equal(final.members.find(m => m.name === 'bob').status, 'removed'); assert.equal(final.members.find(m => m.name === 'bob').executionPrompt, undefined, 'resume strips the removed member and never attaches the pending instruction')
  const closed = final.tasks.find(task => task.id === 't2')
  assert.equal(closed.status, 'completed'); assert.equal(closed.description, originalDocsDescription); assert.equal(closed.output, 'final immutable docs result'); assert.equal(closed.completedAt, 123456); assert.equal(closed.revisions, undefined, 'no revision entry is added to a rejected terminal task')
  const view = await center.cc.listInstructions()
  const bob = view.instructions.find(row => row.target.id === 'bob').revisions[0]
  const task = view.instructions.find(row => row.target.id === 't2').revisions[0]
  assert.equal(bob.status, 'rejected'); assert.equal(bob.rejectionReason, 'member_not_available'); assert.equal(bob.appliedEpoch, resumed.epoch)
  assert.equal(task.status, 'rejected'); assert.equal(task.rejectionReason, 'task_terminal'); assert.equal(task.appliedEpoch, resumed.epoch)
  const bobReceipt = await center.cc.editInstruction({ target: { kind: 'member', id: 'bob' }, instruction: 'Never applies to a removed member', reason: 'obsolete', editedBy: 'user', requestId: 'removed-bob-edit' })
  const taskReceipt = await center.cc.editInstruction({ target: { kind: 'task', id: 't2' }, instruction: 'Never rewrites the completed docs', reason: 'obsolete', editedBy: 'captain', requestId: 'completed-docs-edit' })
  assert.equal(bobReceipt.applied, false); assert.equal(bobReceipt.ok, true); assert.equal(bobReceipt.revision.status, 'rejected'); assert.equal(bobReceipt.revision.rejectionReason, 'member_not_available')
  assert.equal(taskReceipt.applied, false); assert.equal(taskReceipt.ok, true); assert.equal(taskReceipt.revision.status, 'rejected'); assert.equal(taskReceipt.revision.rejectionReason, 'task_terminal')
  const rejectedAudit = center.audits.filter(event => event.action === 'control-instruction-rejected')
  assert.equal(rejectedAudit.length, 2)
  assert.equal(JSON.stringify(center.audits).includes('Never applies to a removed member'), false); assert.equal(JSON.stringify(center.audits).includes('final immutable docs result'), false)
})

test('notifications: completed, stalled and approval alerts deduplicate under concurrency, persist read state, and never copy raw errors or outputs', async t => {
  const ws = await workspace(t, 'notifications', team => {
    const main = team.tasks[0]
    main.subject = 'Deploy ghp_notificationSecretTOKEN123'; main.lastError = 'Bearer taskErrorIsNotAlertInput123456'; main.updatedAt = wsNow(team) - 10_000
    team.members.find(m => m.name === 'alice').lastError = 'Bearer rawMemberError1234567890 should never be surfaced'
    const docs = team.tasks[1]
    docs.subject = 'Docs sk-notificationSubject123456'; docs.status = 'completed'; docs.attempt = 1; docs.attemptId = 'att-docs-1'; docs.assignee = 'bob'; docs.output = 'sk-notificationOutputShouldNotBeCopied123'; docs.completedAt = wsNow(team)
    team.members.find(m => m.name === 'bob').status = 'working'
    team.tasks.push({ id: 't3', subject: 'Retry AIzaSyNotificationRetryKey123456', description: 'Retry description', status: 'claimed', assignee: 'bob', dependencies: [], attempt: 1, attemptId: 'att-r1', retryAfter: wsNow(team) + 30_000, retryCount: 2, retryCode: 'rate_limit ghp_notificationRetryCodeSecret123', createdAt: wsNow(team), updatedAt: wsNow(team) })
    team.tasks.push({ id: 't4', subject: 'Still progressing', description: 'Not old enough', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a2', createdAt: wsNow(team), updatedAt: wsNow(team) - 100 })
    team.taskSeq = 4
  })
  const secrets = ['ghp_notificationSecretTOKEN123', 'rawMemberError1234567890', 'sk-notificationSubject123456', 'sk-notificationOutputShouldNotBeCopied123', 'AIzaSyNotificationRetryKey123456', 'ghp_notificationRetryCodeSecret123']
  const { cc, audits } = openCenter(ws, { stalledAfterMs: 5000 })
  ws.now += 250
  const first = await cc.syncNotifications()
  assert.equal(first.ok, true, JSON.stringify(first)); assert.equal(first.unread, 3, JSON.stringify(first)); assert.equal(first.notifications.length, 3, JSON.stringify(first))
  const byEntity = Object.fromEntries(first.notifications.map(item => [item.entityId, item]))
  assert.deepEqual(first.notifications.map(item => item.type), ['member_stalled', 'task_completed', 'member_stalled'])
  assert.equal(byEntity.t1.title, 'Task stalled: t1'); assert.match(byEntity.t1.summary, /alice reported a failure on/); assert.match(byEntity.t1.summary, /\[REDACTED\]/)
  assert.equal(byEntity.t2.title, 'Task completed: t2'); assert.match(byEntity.t2.summary, /Docs \[REDACTED\]/); assert.match(byEntity.t2.summary, /^Docs /)
  assert.equal(byEntity.t3.title, 'Task waiting to retry: t3'); assert.match(byEntity.t3.summary, /waiting for a scheduled retry after rate_limit \[REDACTED\]\./)
  assert.equal(first.notifications.some(item => item.entityId === 't4'), false, 'a progressing task below the stall threshold is not alerted')
  for (const item of first.notifications) { assert.equal(item.createdAt, ws.now); assert.equal(item.readAt, undefined); assert.equal(item.id.startsWith('ntf_'), true); assert.equal('dedupKey' in item, true) }
  const firstJson = JSON.stringify(first)
  for (const secret of secrets) assert.equal(firstJson.includes(secret), false, 'notification leaked: ' + secret)
  assert.equal(firstJson.includes('should never be surfaced'), false, 'raw member lastError is never copied into notifications'); assert.equal(firstJson.includes('Retry description'), false)
  const rawStore = readFileSync(join(ws.stateRoot, 'alpha', CONTROL_CENTER_STORE_FILE), 'utf8')
  for (const secret of secrets) assert.equal(rawStore.includes(secret), false, 'durable notification store leaked: ' + secret)
  assert.equal(rawStore.includes('should never be surfaced'), false)
  const auditJson = JSON.stringify(audits)
  for (const secret of secrets) assert.equal(auditJson.includes(secret), false)
  // Re-sync is inert; concurrent sync calls serialize and create only one notification per event.
  const revisionAfterFirst = first.revision
  const again = await cc.syncNotifications(); assert.equal(again.notifications.length, 3); assert.equal(again.revision, revisionAfterFirst)
  const burst = await Promise.all(Array.from({ length: 8 }, () => cc.syncNotifications({ stalledAfterMs: 1000 })))
  assert.equal(burst.every(result => result.ok === true && result.notifications.length === 3 && result.unread === 3), true)
  // Restart preserves alerts and their unread state without regenerating them.
  const restarted = openCenter(ws, { stalledAfterMs: 5000 }).cc
  const afterRestart = await restarted.listNotifications()
  assert.equal(afterRestart.notifications.length, 3); assert.equal(afterRestart.unread, 3)
  assert.deepEqual(afterRestart.notifications.map(item => item.id), [...first.notifications].reverse().map(item => item.id), 'newest alert is listed first')
  // A captured historical alert stays readable; a new approval alert arrives alongside it.
  const changed = await readTeam(ws.stateRoot, 'alpha')
  changed.phase = 'staged'; changed.planReviewState = 'awaiting_review'
  await writeTeam(ws.stateRoot, changed)
  ws.now += 1000
  const withApproval = await restarted.syncNotifications()
  assert.equal(withApproval.notifications.length, 4); assert.equal(withApproval.unread, 4)
  const approval = withApproval.notifications.find(item => item.type === 'approval_required')
  assert.equal(approval.entityId, 'alpha'); assert.equal(approval.title, 'Plan awaiting approval'); assert.match(approval.summary, /Review the staged plan for team "Alpha" before work starts\./)
  assert.equal((await restarted.syncNotifications()).notifications.length, 4, 'approval alert is not duplicated')
  // Read state is durable, idempotent, selective and never clears other alerts.
  ws.now += 500
  const selective = await restarted.markNotificationsRead({ ids: [approval.id, byEntity.t2.id, 'ntf_not-a-real-id'] })
  assert.deepEqual(selective, { ok: true, marked: 2, unread: 2 })
  const readBack = await restarted.listNotifications()
  assert.equal(readBack.unread, 2)
  assert.equal(readBack.notifications.find(item => item.id === approval.id).readAt, ws.now)
  assert.equal(readBack.notifications.find(item => item.id === byEntity.t2.id).readAt, ws.now)
  assert.equal(readBack.notifications.find(item => item.id === byEntity.t1.id).readAt, undefined)
  const onlyUnread = await restarted.listNotifications({ unreadOnly: true })
  assert.deepEqual(onlyUnread.notifications.map(item => item.entityId).sort(), ['t1', 't3']); assert.equal(onlyUnread.unread, 2)
  const completedOnly = await restarted.listNotifications({ type: 'task_completed' }); assert.equal(completedOnly.notifications.length, 1); assert.equal(completedOnly.notifications[0].readAt, ws.now); assert.equal(completedOnly.unread, 2, 'unread count is global across filters')
  assert.equal((await restarted.listNotifications({ type: 'task_completed', unreadOnly: true })).notifications.length, 0)
  assert.equal((await restarted.listNotifications({ type: 'approval_required', unreadOnly: true })).notifications.length, 0)
  const unchanged = await restarted.markNotificationsRead({ ids: [approval.id] }); assert.deepEqual(unchanged, { ok: true, marked: 0, unread: 2 })
  await assert.rejects(() => restarted.markNotificationsRead({}), e => e.status === 400 && e.code === 'invalid_request')
  await assert.rejects(() => restarted.markNotificationsRead({ ids: [] }), e => e.status === 400 && e.code === 'invalid_request')
  const thirdProcess = openCenter(ws).cc
  const persisted = await thirdProcess.listNotifications({ unreadOnly: true })
  assert.deepEqual(persisted.notifications.map(item => item.entityId).sort(), ['t1', 't3']); assert.equal(persisted.unread, 2)
  assert.equal((await thirdProcess.syncNotifications()).notifications.length, 4, 'read state survives restart and sync does not recreate read alerts')
  ws.now += 500
  const allRead = await thirdProcess.markNotificationsRead({ all: true }); assert.deepEqual(allRead, { ok: true, marked: 2, unread: 0 })
  const none = await thirdProcess.markNotificationsRead({ all: true }); assert.deepEqual(none, { ok: true, marked: 0, unread: 0 })
  assert.equal((await thirdProcess.listNotifications({ unreadOnly: true })).notifications.length, 0)
  const finalRaw = readFileSync(join(ws.stateRoot, 'alpha', CONTROL_CENTER_STORE_FILE), 'utf8')
  for (const secret of secrets) assert.equal(finalRaw.includes(secret), false)
  assert.equal(JSON.stringify(await thirdProcess.listNotifications()).includes('should never be surfaced'), false)
})

function wsNow(team) { return team.createdAt }

test('notifications: awaiting feedback is not an approval prompt, live members are not stalled, and pausing suppresses stalls until running', async t => {
  const feedbackWs = await workspace(t, 'notifications-feedback', team => { team.phase = 'staged'; team.planReviewState = 'awaiting_feedback'; team.tasks[0].status = 'pending'; team.members[0].status = 'idle'; team.members[0].lastError = 'Bearer oldMemberError12345678'; team.tasks[0].updatedAt = wsNow(team) - 60_000 })
  const feedback = openCenter(feedbackWs, { stalledAfterMs: 10 })
  const none = await feedback.cc.syncNotifications(); assert.equal(none.notifications.length, 0); assert.equal(none.unread, 0)
  // A staged plan that is awaiting feedback never emits approval_required.
  assert.equal(feedback.audits.length, 0)

  const ws = await workspace(t, 'notifications-live-paused', team => { team.members[0].lastError = 'Bearer oldMemberError12345678'; team.tasks[0].updatedAt = wsNow(team) - 60_000 })
  const live = openCenter(ws, { live: true, stalledAfterMs: 10 })
  assert.equal((await live.cc.syncNotifications()).notifications.length, 0, 'a live member is not stalled even with a stale lastError')
  await pauseTeam(ws)
  const offline = openCenter(ws, { live: false, stalledAfterMs: 10 })
  assert.equal((await offline.cc.syncNotifications()).notifications.length, 0, 'an explicitly paused team does not raise stall alerts')
  const resumed = await readTeam(ws.stateRoot, 'alpha')
  resumed.runtimeControl = { ...resumed.runtimeControl, status: 'running' }; resumed.members[0].lastError = 'Bearer currentMemberError87654321'; resumed.tasks[0].updatedAt = 1_700_000_000_000
  await writeTeam(ws.stateRoot, resumed)
  ws.now = 1_700_000_060_000
  const alerts = await offline.cc.syncNotifications({ stalledAfterMs: 10_000 })
  assert.equal(alerts.notifications.length, 1, JSON.stringify({ alerts, wsNow: ws.now, task: resumed.tasks[0], members: resumed.members, control: resumed.runtimeControl })); assert.equal(alerts.notifications[0].type, 'member_stalled'); assert.equal(alerts.notifications[0].entityId, 't1')
  assert.equal(JSON.stringify(alerts).includes('currentMemberError87654321'), false); assert.equal(JSON.stringify(alerts).includes('oldMemberError12345678'), false)
  assert.equal((await offline.cc.listNotifications({ unreadOnly: true })).notifications.length, 1)
})

test('ordered fallback configuration: strict normalization, ordered selection, capability resolution and cancellation', async () => {
  assert.deepEqual(normalizeMemberFallbackChain(undefined), [])
  assert.deepEqual(normalizeMemberFallbackChain([{ provider: ' backup ', model: ' b1 ' }]), [{ provider: 'backup', model: 'b1' }])
  const maximum = Array.from({ length: MAX_FALLBACK_CHAIN }, (_, index) => ({ provider: 'backup', model: 'm' + index }))
  assert.equal(normalizeMemberFallbackChain(maximum).length, 8)
  for (const invalid of [null, 'backup', 5, {}]) assert.throws(() => normalizeMemberFallbackChain(invalid), /must be an array of provider\/model routes/)
  assert.throws(() => normalizeMemberFallbackChain([...maximum, { provider: 'backup', model: 'extra' }]), /supports at most 8 routes/)
  assert.throws(() => normalizeMemberFallbackChain([null]), /must be a provider\/model route/)
  assert.throws(() => normalizeMemberFallbackChain([[]]), /must be a provider\/model route/)
  assert.throws(() => normalizeMemberFallbackChain([{ provider: 'backup', model: 'b1', secret: 'raw' }]), /has unknown field "secret"/)
  assert.throws(() => normalizeMemberFallbackChain([{ provider: ' ', model: 'b1' }]), /requires non-empty provider and model/)
  assert.throws(() => normalizeMemberFallbackChain([{ provider: 'backup' }]), /requires non-empty provider and model/)
  assert.throws(() => normalizeMemberFallbackChain([{ provider: 'backup', model: 'b1' }, { provider: ' backup', model: 'b1 ' }]), /contains duplicate route backup\/b1/)
  const primary = { provider: 'primary', model: 'p0' }
  const backupOne = { provider: 'backup', model: 'b1' }
  const backupTwo = { provider: 'backup', model: 'b2' }
  const chain = [backupOne, backupTwo]
  assert.deepEqual(selectOrderedFallbackRoute(primary, chain, 'RATE_LIMIT'), { retry: true, switched: true, selection: backupOne, candidateIndex: 0 })
  assert.deepEqual(selectOrderedFallbackRoute(backupOne, chain, 'QUOTA'), { retry: true, switched: true, selection: backupTwo, candidateIndex: 1 })
  assert.deepEqual(selectOrderedFallbackRoute(backupTwo, chain, 'AUTH'), { retry: false, switched: true, selection: backupTwo })
  assert.deepEqual(selectOrderedFallbackRoute(backupOne, chain, 'AUTH', ['backup\u0000b2']), { retry: false, switched: true, selection: backupOne }, 'an attempted candidate is never retried')
  assert.deepEqual(selectOrderedFallbackRoute(backupTwo, chain, 'AUTH', ['backup\u0000b1']), { retry: false, switched: true, selection: backupTwo }, 'never moves backwards')
  assert.deepEqual(selectOrderedFallbackRoute(primary, chain, 'INVALID_ARGS'), { retry: false, switched: false, selection: primary }, 'non-retryable failures never switch')
  assert.deepEqual(selectOrderedFallbackRoute(primary, [], 'RATE_LIMIT'), { retry: false, switched: false, selection: primary })
  assert.deepEqual(selectOrderedFallbackRoute({ provider: 'manual', model: 'selected' }, chain, 'RATE_LIMIT'), { retry: true, switched: true, selection: backupOne, candidateIndex: 0 })
  const calls = []
  const resolver = {
    llm: { async resolveCallConfig(input, signal) {
      calls.push({ provider: input.provider, model: input.model, signal })
      if (input.provider === 'missing') throw new Error('no adapter registered')
      if (input.provider === 'alias-primary') return { provider: 'primary', model: 'p0' }
      if (input.provider === 'alias-backup') return { provider: 'backup', model: 'b1' }
      return { provider: input.provider === 'aliasA' ? 'canonical' : input.provider, model: input.model === 'alias1' ? 'm2' : input.model }
    } },
  }
  const resolved = await resolveMemberFallbackChain(resolver, [{ provider: ' aliasA ', model: ' alias1 ' }, { provider: 'backup', model: 'b2' }], primary)
  assert.deepEqual(resolved, [{ provider: 'canonical', model: 'm2' }, { provider: 'backup', model: 'b2' }], 'preserves configured order after host resolution')
  assert.deepEqual(calls.map(call => [call.provider, call.model]), [['aliasA', 'alias1'], ['backup', 'b2']])
  await assert.rejects(() => resolveMemberFallbackChain(resolver, [{ provider: 'alias-primary', model: 'alias' }], primary), /duplicates the primary or an earlier fallback/)
  await assert.rejects(() => resolveMemberFallbackChain(resolver, [{ provider: 'backup', model: 'b1' }, { provider: 'alias-backup', model: 'alias' }], primary), /duplicates the primary or an earlier fallback/)
  await assert.rejects(() => resolveMemberFallbackChain(resolver, [{ provider: 'missing', model: 'm' }, { provider: 'backup', model: 'b2' }], primary), /^Error: fallback .*missing.*no adapter registered/)
  const beforeCancellation = calls.length
  const controller = new AbortController()
  controller.abort(new Error('member fallback validation was cancelled'))
  await assert.rejects(() => resolveMemberFallbackChain(resolver, [{ provider: 'backup', model: 'b1' }], primary, controller.signal), /member fallback validation was cancelled/)
  assert.equal(calls.length, beforeCancellation, 'an aborted resolution makes no provider calls')
})

async function fallbackHarness(t, { chain, native = true, authorize, record }) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-ordered-fallback-')))
  const stateRoot = join(dir, '.agent-teams')
  const recovery = []
  const warnings = []
  const listeners = new Map()
  const disposers = []
  const captain = { id: 'captain', status: 'idle', session: { append() {} }, steer() {} }
  const child = {
    id: 'worker-session', status: 'running',
    session: { header: { cwd: dir, parentSession: captain.id, seedLength: 0 }, events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:team:worker', agentProvider: 'primary', agentModel: 'p0' } }], append() {} },
  }
  if (native) {
    child.model = { select(selection) { recovery.push({ selection }) } }
    child.cancel = (cause, options) => recovery.push({ cause, options })
    child.followup = message => recovery.push({ continuation: message })
  }
  await createTeamDir(stateRoot, {
    id: 'team', name: 'Team', captainSessionId: captain.id, createdAt: 1, taskSeq: 1, phase: 'running',
    members: [{ id: child.id, name: 'worker', status: 'working', joinedAt: 1, provider: 'primary', model: 'p0', fallbackChain: chain }],
    tasks: [{ id: 't1', subject: 'work', assignee: 'worker', status: 'in_progress', dependencies: [], attempt: 1, attemptId: 'a1', createdAt: 1, updatedAt: 1 }],
  })
  let setup
  const ctx = {
    logger: { debug() {}, warn(message) { warnings.push(message) } },
    agents: { list: () => [], get(id) { return id === child.id ? child : id === captain.id ? captain : undefined } },
    on() { return () => {} },
    effect(callback) { const dispose = callback(); disposers.push(dispose); return dispose },
    subagents: { registerContinuableSetup(fn) { setup = fn }, async followup() { return 'accepted' } },
  }
  const scheduler = installTeamScheduler(ctx, { stateDir: '.agent-teams' })
  const runtime = installMemberSelectionRuntime(ctx, '.agent-teams', (workspace, teamId) => scheduler.kickTeam(workspace, teamId), undefined, { authorize, record })
  const dispose = await runtime.withPending(captain.id, 'agent-teams:team:worker', { provider: 'primary', model: 'p0', fallbackChain: chain }, () => setup({
    agent: child,
    effect(callback) { const cleanup = callback(); disposers.push(cleanup); return cleanup },
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
  }))
  t.after(async () => { try { await dispose() } finally { rmSync(dir, { recursive: true, force: true }) } })
  const state = () => readTeam(stateRoot, 'team')
  const route = async () => effectiveMemberRoute((await state()).members[0])
  const finish = (turn, code, signal = new AbortController().signal, next = async () => 'delegated', agent = child) => listeners.get('agent/request-finish')({
    agent, turn, step: 0, provider: 'primary',
    reason: code === null ? { kind: 'complete' } : { kind: 'error', failure: { code, message: 'provider request failed' } }, signal,
  }, next)
  const requestError = (turn, code, signal = new AbortController().signal, next = async () => 'delegated') => listeners.get('agent/request-error')({
    agent: child, turn, step: 0, provider: 'primary', failure: { code, message: 'provider request failed' }, signal,
  }, next)
  return { stateRoot, warnings, recovery, state, route, finish, requestError, child }
}

test('native ordered fallback walks each configured route once, persists the effective model, and reports exhaustion without duplicate reports', async t => {
  const chain = [{ provider: 'backup', model: 'b1' }, { provider: 'backup', model: 'b2' }]
  const authorizations = []; const records = []
  const h = await fallbackHarness(t, { chain, authorize: async input => { authorizations.push(input); return { allowed: true } }, record: input => records.push(input) })
  assert.deepEqual(h.recovery, [{ selection: { provider: 'primary', model: 'p0' } }], 'primary is selected before any failure')
  assert.deepEqual(await h.route(), { provider: 'primary', model: 'p0' })
  // Non-failures, other agents and already-aborted requests never consume a fallback.
  assert.equal(await h.finish(0, null), 'delegated')
  assert.equal(await h.finish(1, 'RATE_LIMIT', new AbortController().signal, async () => 'other', { id: 'another-member' }), 'other')
  assert.equal(records.length, 0)
  const aborted = new AbortController(); aborted.abort()
  assert.equal(await h.finish(1, 'RATE_LIMIT', aborted.signal), 'delegated')
  assert.equal(records.length, 0); assert.equal(authorizations.length, 0)
  assert.equal(h.recovery.length, 1)
  // First eligible failure: primary -> backup/b1; one new turn continues the same task.
  const first = await h.finish(1, 'RATE_LIMIT', undefined, async () => { throw new Error('native continuation must not delegate the terminal failure') })
  assert.equal(first, undefined)
  assert.deepEqual(h.recovery.slice(1), [
    { selection: { provider: 'backup', model: 'b1' } },
    { cause: { kind: 'hook', reason: 'agent-teams/model-fallback' }, options: { keepInbox: true } },
    { continuation: h.recovery[3].continuation },
  ])
  assert.match(h.recovery[3].continuation.content[0].text, /Continue the current work from the conversation history and recorded task state/)
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b1' })
  let member = (await h.state()).members[0]
  assert.equal(member.routeSource, 'fallback'); assert.equal(member.fallbackActive, true); assert.equal(member.activeProvider, 'backup'); assert.equal(member.activeModel, 'b1')
  assert.equal((await h.state()).tasks[0].status, 'in_progress')
  assert.equal(authorizations.length, 1); assert.equal(authorizations[0].teamId, 'team'); assert.equal(authorizations[0].memberName, 'worker'); assert.equal(authorizations[0].memberId, 'worker-session'); assert.equal(authorizations[0].turn, 1); assert.deepEqual(authorizations[0].from, { provider: 'primary', model: 'p0' }); assert.deepEqual(authorizations[0].to, { provider: 'backup', model: 'b1' }); assert.equal(authorizations[0].failureCode, 'RATE_LIMIT')
  assert.equal(records.length, 1); assert.equal(records[0].outcome, 'switched'); assert.equal(records[0].failureCode, 'RATE_LIMIT'); assert.deepEqual(records[0].from, { provider: 'primary', model: 'p0' }); assert.deepEqual(records[0].to, { provider: 'backup', model: 'b1' }); assert.match(records[0].detail, /effective route backup\/b1/)
  assert.equal(h.warnings.some(line => /switching to fallback backup\/b1 after RATE_LIMIT/.test(line)), true)
  // Repeated host notification of the same failed turn changes nothing and reports nothing.
  const recoveryAfterFirst = h.recovery.length
  assert.equal(await h.finish(1, 'RATE_LIMIT'), 'delegated')
  assert.equal(await h.finish(1, 'AUTH'), 'delegated')
  assert.equal(h.recovery.length, recoveryAfterFirst); assert.equal(records.length, 1); assert.equal(authorizations.length, 1); assert.deepEqual(await h.route(), { provider: 'backup', model: 'b1' })
  // The new turn on backup/b1 can advance only to the next route, backup/b2.
  assert.equal(await h.finish(2, 'QUOTA'), undefined)
  assert.deepEqual(h.recovery.slice(4).filter(entry => entry.selection), [{ selection: { provider: 'backup', model: 'b2' } }])
  assert.equal(h.recovery.slice(4).filter(entry => entry.cancel !== undefined || entry.cause !== undefined).length, 1)
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' })
  assert.equal(records.length, 2); assert.equal(records[1].outcome, 'switched'); assert.deepEqual(records[1].from, { provider: 'backup', model: 'b1' }); assert.deepEqual(records[1].to, { provider: 'backup', model: 'b2' })
  assert.equal(authorizations.length, 2); assert.deepEqual(authorizations[1].from, { provider: 'backup', model: 'b1' }); assert.deepEqual(authorizations[1].to, { provider: 'backup', model: 'b2' }); assert.equal(authorizations[1].turn, 2)
  // The last route fails: delegate the terminal failure and report exhaustion exactly once for that turn.
  const recoveryBeforeExhaustion = h.recovery.length
  assert.equal(await h.finish(3, 'AUTH'), 'delegated')
  assert.equal(h.recovery.length, recoveryBeforeExhaustion, 'no native switch after the final configured route')
  assert.equal(records.length, 3); assert.equal(records[2].outcome, 'exhausted'); assert.equal(records[2].failureCode, 'AUTH'); assert.deepEqual(records[2].from, { provider: 'backup', model: 'b2' }); assert.equal(records[2].to, undefined); assert.match(records[2].detail, /all configured fallback routes failed/)
  assert.equal(authorizations.length, 2, 'an exhausted chain asks for no authorization')
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' }); assert.equal((await h.state()).tasks[0].status, 'in_progress')
  assert.equal(await h.finish(3, 'AUTH'), 'delegated'); assert.equal(await h.finish(3, 'QUOTA'), 'delegated')
  assert.equal(records.length, 3); assert.equal(h.recovery.length, recoveryBeforeExhaustion)
  // Failures outside the retryable allow-list never switch or report, even on a different turn.
  assert.equal(await h.finish(4, 'INVALID_ARGS'), 'delegated')
  assert.equal(records.length, 3); assert.equal(h.recovery.length, recoveryBeforeExhaustion); assert.equal(authorizations.length, 2); assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' })
})

test('fallback respects authorization denial and unavailable policy without changing the effective route', async t => {
  const chain = [{ provider: 'backup', model: 'b1' }, { provider: 'backup', model: 'b2' }]
  const records = []
  let allowed = false
  const h = await fallbackHarness(t, { chain, authorize: async () => allowed ? { allowed: true } : { allowed: false, state: 'exhausted', reason: 'usage budget exhausted for project:default' }, record: input => records.push(input) })
  assert.equal(await h.finish(1, 'RATE_LIMIT'), 'delegated', 'a denied fallback delegates the terminal failure')
  assert.deepEqual(await h.route(), { provider: 'primary', model: 'p0' }); assert.equal((await h.state()).members[0].fallbackActive, undefined); assert.equal(h.recovery.length, 1)
  assert.equal(records.length, 1); assert.equal(records[0].outcome, 'blocked'); assert.equal(records[0].failureCode, 'RATE_LIMIT'); assert.deepEqual(records[0].to, { provider: 'backup', model: 'b1' }); assert.match(records[0].detail, /usage budget exhausted for project:default/)
  assert.equal(h.warnings.some(line => /fallback to backup\/b1 blocked after RATE_LIMIT: usage budget exhausted/.test(line)), true)
  assert.equal(h.recovery.length, 1)
  // A denial consumes no candidate: a later authorized attempt may select the first route.
  allowed = true
  assert.equal(await h.finish(2, 'RATE_LIMIT'), undefined)
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b1' })
  assert.equal(records.length, 2); assert.equal(records[1].outcome, 'switched'); assert.deepEqual(records[1].to, { provider: 'backup', model: 'b1' })
  assert.deepEqual(h.recovery.filter(entry => entry.selection), [{ selection: { provider: 'primary', model: 'p0' } }, { selection: { provider: 'backup', model: 'b1' } }])
  // An authorization hook failure is deny-by-default and records blocked instead of switching.
  const failingRecords = []
  const unavailable = await fallbackHarness(t, { chain, authorize: async () => { throw new Error('budget ledger unavailable') }, record: input => failingRecords.push(input) })
  assert.equal(await unavailable.finish(1, 'AUTH'), 'delegated')
  assert.deepEqual(await unavailable.route(), { provider: 'primary', model: 'p0' }); assert.equal(unavailable.recovery.length, 1)
  assert.equal(failingRecords.length, 1); assert.equal(failingRecords[0].outcome, 'blocked'); assert.match(failingRecords[0].detail, /budget ledger unavailable/)
  assert.equal(unavailable.warnings.some(line => /blocked after AUTH: budget ledger unavailable \(state unavailable\)/.test(line)), true)
})

test('legacy request-error fallback remains single-hop and repeated failures are not double-reported; audit failures do not undo a committed switch', async t => {
  const chain = [{ provider: 'backup', model: 'b1' }, { provider: 'backup', model: 'b2' }]
  const records = []
  const h = await fallbackHarness(t, { chain, native: false, record: input => { records.push(input); throw new Error('audit sink offline') } })
  assert.equal(h.recovery.length, 0)
  assert.deepEqual(await h.requestError(1, 'RATE_LIMIT'), { kind: 'retry' })
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b1' })
  assert.equal((await h.state()).members[0].routeSource, 'fallback')
  assert.equal(records.length, 1); assert.equal(records[0].outcome, 'switched'); assert.deepEqual(records[0].to, { provider: 'backup', model: 'b1' })
  assert.equal(h.warnings.some(line => /fallback audit observer failed: audit sink offline/.test(line)), true)
  assert.equal(h.warnings.some(line => /switching to fallback backup\/b1/.test(line)), true)
  // Legacy recovery rebuilds the same turn. The host guard admits one switch per turn, so it never skips ahead or spams exhaustion.
  assert.equal(await h.requestError(1, 'RATE_LIMIT'), 'delegated')
  assert.equal(await h.requestError(1, 'AUTH'), 'delegated')
  assert.equal(records.length, 1); assert.deepEqual(await h.route(), { provider: 'backup', model: 'b1' })
  // The next turn can advance to backup/b2; exhausting it reports once and delegates.
  assert.deepEqual(await h.requestError(2, 'QUOTA'), { kind: 'retry' })
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' }); assert.equal(records.length, 2); assert.equal(records[1].outcome, 'switched'); assert.deepEqual(records[1].to, { provider: 'backup', model: 'b2' })
  assert.equal(await h.requestError(3, 'AUTH'), 'delegated')
  assert.equal(records.length, 3); assert.equal(records[2].outcome, 'exhausted'); assert.deepEqual(records[2].from, { provider: 'backup', model: 'b2' })
  assert.equal(await h.requestError(3, 'AUTH'), 'delegated'); assert.equal(records.length, 3)
})

test('legacy request-error fallback without a finite turn still switches and reports exhaustion without undefined latch keys', async t => {
  const chain = [{ provider: 'backup', model: 'b1' }, { provider: 'backup', model: 'b2' }]
  const records = []; const authorizations = []
  const h = await fallbackHarness(t, { chain, native: false, authorize: async input => { authorizations.push(input); return { allowed: true } }, record: input => records.push(input) })
  // Cold legacy hosts omit the turn. The first failure must still retry on the first fallback.
  assert.deepEqual(await h.requestError(undefined, 'RATE_LIMIT'), { kind: 'retry' })
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b1' })
  assert.equal((await h.state()).members[0].routeSource, 'fallback')
  assert.equal(records.length, 1); assert.equal(records[0].outcome, 'switched'); assert.deepEqual(records[0].from, { provider: 'primary', model: 'p0' }); assert.deepEqual(records[0].to, { provider: 'backup', model: 'b1' })
  assert.equal(authorizations.length, 1); assert.equal(authorizations[0].turn, undefined)
  // An untagged legacy failure has no per-turn identity: a non-finite value never consumes the finite-turn latch or attempted map.
  assert.deepEqual(await h.requestError(NaN, 'AUTH'), { kind: 'retry' })
  assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' })
  assert.equal(records.length, 2); assert.equal(records[1].outcome, 'switched'); assert.deepEqual(records[1].from, { provider: 'backup', model: 'b1' }); assert.deepEqual(records[1].to, { provider: 'backup', model: 'b2' })
  assert.equal(authorizations.length, 2); assert.ok(Number.isNaN(authorizations[1].turn))
  // Exhaustion on the last route is reported once for the untagged stream.
  assert.equal(await h.requestError(Infinity, 'AUTH'), 'delegated')
  assert.equal(records.length, 3); assert.equal(records[2].outcome, 'exhausted'); assert.deepEqual(records[2].from, { provider: 'backup', model: 'b2' })
  assert.equal(await h.requestError(undefined, 'AUTH'), 'delegated')
  assert.equal(await h.requestError(null, 'QUOTA'), 'delegated')
  assert.equal(records.length, 3); assert.equal(authorizations.length, 2); assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' })
  // A real finite turn is a distinct identity and keeps its own switched/exhausted semantics.
  assert.equal(await h.requestError(4, 'AUTH'), 'delegated')
  assert.equal(records.length, 4); assert.equal(records[3].outcome, 'exhausted')
  assert.equal(await h.requestError(4, 'QUOTA'), 'delegated')
  assert.equal(records.length, 4); assert.deepEqual(await h.route(), { provider: 'backup', model: 'b2' })
})
