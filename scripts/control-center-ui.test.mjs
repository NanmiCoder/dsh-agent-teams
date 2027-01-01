/**
 * Task graph + control center unit/SSR tests.
 * Boundary: pure contracts and synthetic HTTP payloads only. Interactive behavior
 * (pause/edit/resume, threads, modal, polling, 390px) is covered by the browser harness.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { url: new URL('./fixtures/host-modal-stub.mjs', import.meta.url).href, shortCircuit: true }
    if (specifier.endsWith('.module.css')) return { url: 'data:text/javascript,' + encodeURIComponent('export default new Proxy({}, { get: (_, key) => key })'), shortCircuit: true }
    return next(specifier, context)
  },
})
const graph = await import('../lib/client/team-graph.js')
const view = await import('../lib/client/control-center-view.js')
const { ControlCenterPanel } = await import('../lib/client/ControlCenter.js')
const { TaskGraphInsights } = await import('../lib/client/TaskGraphInsights.js')
hook.deregister()

const translate = (dict) => (key, values = {}) => {
  assert.ok(Object.hasOwn(dict, key), 'missing locale key ' + key)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en), tz = translate(zh)
const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const scope = { sessionId: 'sess-demo', teamId: 'team-demo' }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const task = (id, state, dependencies = [], assignee = '') => ({ id, subject: 'Task ' + id, state, assignee, dependencies })

// ── task graph model ─────────────────────────────────────────────────────────
test('task graph derives blockers, root causes and unblocks from a diamond', () => {
  const a = graph.analyzeTaskGraph([task('a','completed'), task('b','blocked',['a'],'engineer'), task('c','running',['b'],'reviewer'), task('d','open',['b','c']), task('z','open',['a']), task('q','completed')])
  assert.equal(a.nodes.length, 6)
  assert.deepEqual(a.byId['b'].blockers, [])
  assert.deepEqual(a.byId['c'].rootBlockers, ['b'], 'an unfinished direct blocker is the root when its own prerequisites are done')
  assert.deepEqual(a.byId['d'].blockers, ['b', 'c'], 'blockers are sorted by stable id')
  assert.deepEqual(a.byId['d'].unblocks, [])
  assert.deepEqual(a.byId['b'].unblocks, ['c', 'd'])
  assert.deepEqual(a.byId['c'].unblocks, ['d'])
  assert.ok(a.byId['q'].unblocks.length === 0)
  assert.deepEqual(a.criticalPath, ['b', 'c', 'd'])
  assert.equal(a.criticalEdges.length, 2)
  assert.deepEqual(a.missingDependencies, [])
  assert.deepEqual(a.cycleIds, [])
  assert.equal(a.byId['a'].onCriticalPath, false)
})

test('failed and cancelled prerequisites still block dependents and remain root causes', () => {
  const a = graph.analyzeTaskGraph([task('done','completed'), task('fail','failed',['done']), task('cancel','cancelled'), task('child','open',['fail','cancel']), task('done-child','completed',['fail'])])
  assert.deepEqual(a.byId['child'].blockers, ['cancel', 'fail'])
  assert.deepEqual(a.byId['child'].rootBlockers, ['cancel', 'fail'])
  assert.deepEqual(a.byId['done-child'].rootBlockers, [])
  assert.deepEqual(a.byId['fail'].unblocks, ['child', 'done-child'])
  assert.deepEqual(a.criticalPath, ['child'])
  assert.equal(a.byId['fail'].criticalOrder, null)
})

test('transitive root causes point through intermediate blockers to the original task', () => {
  const a = graph.analyzeTaskGraph([task('root1','open'), task('root2','failed'), task('mid','blocked',['root1','root2']), task('leaf','open',['mid']), task('free','open')])
  assert.deepEqual(a.byId['mid'].rootBlockers, ['root1', 'root2'])
  assert.deepEqual(a.byId['leaf'].rootBlockers, ['root1', 'root2'])
  assert.deepEqual(a.byId['leaf'].blockers, ['mid'])
  assert.deepEqual(a.byId['root1'].unblocks, ['mid'], 'unblocks lists direct dependents only')
  assert.deepEqual(a.byId['mid'].unblocks, ['leaf'])
  assert.deepEqual(a.criticalPath, ['root1', 'mid', 'leaf'])
})

test('cycles terminate, are flagged deterministically and never produce an infinite critical path', () => {
  const a = graph.analyzeTaskGraph([task('x','open',['y']), task('y','open',['z']), task('z','open',['x']), task('tail','open',['y'])])
  assert.deepEqual(a.cycleIds, ['x', 'y', 'z'])
  assert.equal(a.byId['x'].inCycle, true)
  assert.equal(a.byId['tail'].inCycle, false)
  assert.deepEqual(a.byId['tail'].rootBlockers, ['y'])
  for (const id of ['x', 'y', 'z']) assert.ok(a.byId[id].rootBlockers.length > 0)
  for (const row of a.nodes) if (row.inCycle) assert.equal(row.criticalOrder, null); else assert.ok(Number.isInteger(row.criticalOrder))
  const b = graph.analyzeTaskGraph([task('z','open',['x']), task('y','open',['z']), task('x','open',['y']), task('tail','open',['y'])])
  assert.deepEqual(a, b)
})

test('missing dependencies are reported instead of invented as tasks', () => {
  const a = graph.analyzeTaskGraph([task('a','open',['ghost']), task('b','open',['a'])])
  assert.deepEqual(a.missingDependencies, ['ghost'])
  assert.equal(Boolean(a.byId['ghost']), false)
  assert.deepEqual(a.byId['a'].blockers, ['ghost'])
  assert.deepEqual(a.byId['a'].rootBlockers, ['ghost'])
  assert.deepEqual(a.criticalPath, ['a', 'b'])
})

test('empty graph and terminal states produce empty, safe summaries', () => {
  const empty = graph.analyzeTaskGraph([])
  assert.deepEqual(empty.nodes, [])
  assert.deepEqual(empty.criticalPath, [])
  assert.deepEqual(empty.missingDependencies, [])
  assert.deepEqual(empty.cycleIds, [])
  const done = graph.analyzeTaskGraph([task('a','completed'), task('b','cancelled'), task('c','failed')])
  assert.deepEqual(done.criticalPath, [])
  assert.ok(done.nodes.every(n => n.blockers.length === 0))
  assert.equal(graph.criticalPathLabel(done), '')
  assert.equal(graph.criticalPathLabel(graph.analyzeTaskGraph([task('b','open'), task('a','open')])), 'Task a')
  assert.equal(graph.criticalPathLabel(graph.analyzeTaskGraph([task('a','open'), task('b','open',['a'])])), 'Task a → Task b')
  for (const state of ['completed','failed','cancelled']) assert.equal(graph.isTerminalTaskState(state), true)
  for (const state of ['open','blocked','claimed','running']) assert.equal(graph.isTerminalTaskState(state), false)
  assert.equal(graph.criticalPathLabel(graph.analyzeTaskGraph([empty])), '')
})

test('critical path uses the longest remaining dependency chain and preserves input rows', () => {
  const input = [task('short','open'), task('longA','blocked'), task('longB','open',['longA']), task('longC','claimed',['longB'])]
  const a = graph.analyzeTaskGraph(input)
  assert.deepEqual(a.criticalPath, ['longA', 'longB', 'longC'])
  assert.deepEqual(a.nodes.map(n => n.id), ['longA', 'longB', 'longC', 'short'])
  assert.deepEqual(a.criticalEdges.map(e => [e.from, e.to]), [['longA','longB'], ['longB','longC']])
  assert.equal(a.byId['longB'].criticalOrder, 1)
  assert.equal(a.byId['short'].criticalOrder, null)
  const rows = graph.taskGraphTableRows(a)
  assert.equal(rows.length, 4)
  assert.equal(rows.find(r => r.id === 'longB').criticalOrder, 1)
  assert.equal(rows.find(r => r.id === 'longB').rootBlockers, 'Task longA')
})

// ── locale dictionary ────────────────────────────────────────────────────────
test('graph and control dictionaries are complete in EN and ZH with matching placeholders', () => {
  const keys = Object.keys(en).filter(k => k.startsWith('graph.') || k.startsWith('control.'))
  assert.ok(keys.length >= 150, 'expected graph + control dictionaries, got ' + keys.length)
  assert.deepEqual(Object.keys(zh).filter(k => k.startsWith('graph.') || k.startsWith('control.')).sort(), [...keys].sort())
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort()
  for (const key of keys) {
    for (const dict of [en, zh]) { assert.equal(typeof dict[key], 'string', key); assert.ok(dict[key].trim().length > 0, 'empty copy ' + key) }
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), 'placeholder mismatch: ' + key)
    if (!/[\p{L}]/u.test(en[key])) { assert.equal(en[key], zh[key], 'punctuation-only copy differs: ' + key); continue }
    assert.notEqual(en[key], zh[key], 'untranslated copy: ' + key)
  }
})

test('every literal control.* and graph.* key used by the new UI exists and is used by the component', () => {
  for (const file of ['ControlCenter.tsx', 'TaskGraphInsights.tsx']) {
    const source = readFileSync(new URL('../src/client/' + file, import.meta.url), 'utf8')
    const used = new Set([...source.matchAll(/['"]((?:control|graph)\.[A-Za-z0-9_.]+)['"]/g)].map(m => m[1]).filter(key => !key.endsWith('.') && !key.endsWith('_')))
    assert.ok(used.size >= 25, file + ' uses too few locale keys: ' + used.size)
    for (const key of used) { assert.ok(Object.hasOwn(en, key), file + ' missing EN ' + key); assert.ok(Object.hasOwn(zh, key), file + ' missing ZH ' + key) }
  }
})

// ── validators, ids and stable intents ───────────────────────────────────────
test('draft validators enforce required fields and exact documented limits', () => {
  assert.equal(view.validateThreadDraft({ participants: ['captain'], content: 'hello' }), null)
  assert.equal(view.validateThreadDraft({ participants: [], content: 'hello' }), 'participants_required')
  assert.equal(view.validateThreadDraft({ participants: ['captain'], content: '   \n' }), 'content_required')
  assert.equal(view.validateThreadDraft({ participants: ['captain'], content: 'x'.repeat(16000) }), null)
  assert.equal(view.validateThreadDraft({ participants: ['captain'], content: 'x'.repeat(16001) }), 'content_too_long')
  assert.equal(view.validateThreadDraft({ participants: ['captain'], content: 'ok', title: 'x'.repeat(160) }), null)
  assert.equal(view.validateThreadDraft({ participants: ['captain'], content: 'ok', title: 'x'.repeat(161) }), 'title_too_long')
  assert.equal(view.validateThreadDraft({ participants: Array.from({length: 32}, (_,i) => 'm' + i), content: 'ok' }), null)
  assert.equal(view.validateThreadDraft({ participants: Array.from({length: 33}, (_,i) => 'm' + i), content: 'ok' }), 'too_many_participants')
  assert.equal(view.validateReplyDraft('  '), 'content_required')
  assert.equal(view.validateReplyDraft('x'.repeat(16000)), null)
  assert.equal(view.validateReplyDraft('x'.repeat(16001)), 'content_too_long')
  assert.equal(view.validateInstructionDraft({ instruction: 'do', reason: 'because' }), null)
  assert.equal(view.validateInstructionDraft({ instruction: ' ', reason: 'because' }), 'instruction_required')
  assert.equal(view.validateInstructionDraft({ instruction: 'x'.repeat(20000), reason: 'r' }), null)
  assert.equal(view.validateInstructionDraft({ instruction: 'x'.repeat(20001), reason: 'r' }), 'instruction_too_long')
  assert.equal(view.validateInstructionDraft({ instruction: 'do', reason: ' ' }), 'reason_required')
  assert.equal(view.validateInstructionDraft({ instruction: 'do', reason: 'x'.repeat(500) }), null)
  assert.equal(view.validateInstructionDraft({ instruction: 'do', reason: 'x'.repeat(501) }), 'reason_too_long')
  assert.deepEqual(view.normalizeParticipants([' captain ', 'user', 'captain', '', 'x'.repeat(129), 'alice']), ['captain', 'user', 'alice'])
})

test('request ids satisfy the wire regex and prefix sanitization', () => {
  for (const prefix of ['ui', 'control-center', 'bad prefix !!', '', 'x'.repeat(80)]) {
    const id = view.makeRequestId(prefix)
    assert.ok(view.isValidRequestId(id), id)
    assert.ok(id.length <= 128)
  }
  assert.equal(view.isValidRequestId('a'), true)
  assert.equal(view.isValidRequestId('a' + 'b'.repeat(127)), true)
  assert.equal(view.isValidRequestId('a' + 'b'.repeat(128)), false)
  assert.equal(view.isValidRequestId('-leading'), false)
  assert.equal(view.isValidRequestId('has space'), false)
  assert.equal(view.isValidRequestId(''), false)
})

test('intent tracker keeps one id for an identical retry and rotates when payload changes', () => {
  let n = 0; const tracker = view.createIntentTracker(() => 'id-' + (++n))
  const first = tracker.for('reply:t1', 'payload-A')
  assert.equal(first, 'id-1')
  assert.equal(tracker.for('reply:t1', 'payload-A'), first, 'identical retry reuses id')
  assert.equal(n, 1)
  assert.equal(tracker.peek('reply:t1'), first)
  assert.equal(tracker.for('reply:t1', 'payload-B'), 'id-2', 'edited payload is a new intent')
  assert.equal(tracker.for('instruction', 'payload-X'), 'id-3', 'other actions stay independent')
  assert.equal(tracker.for('reply:t1', 'payload-B'), 'id-2')
  tracker.settle('reply:t1')
  assert.equal(tracker.peek('reply:t1'), null)
  assert.equal(tracker.for('reply:t1', 'payload-B'), 'id-4', 'settled intent gets a fresh id')
})

// ── parsers ──────────────────────────────────────────────────────────────────
const message = (overrides = {}) => ({ id: 'msg-1', threadId: 'thr-1', rootId: 'msg-1', replyTo: null, sequence: 1, from: 'user', content: 'Please resume when ready.', createdAt: 1000, deliveries: [{ recipient: 'captain', mailboxMessageId: 'mb-1', state: 'queued', queuedAt: 1000 }], ...overrides })
const thread = (overrides = {}) => ({ id: 'thr-1', rootId: 'msg-1', title: 'Release plan', createdBy: 'user', participants: ['user', 'captain'], createdAt: 1000, updatedAt: 1000, revision: 1, nextSequence: 2, messages: [message()], reads: {}, unread: { captain: 1 }, ...overrides })
const revision = (overrides = {}) => ({ revision: 1, target: { kind: 'member', id: 'reviewer' }, previous: 'old', next: 'Review the diff carefully.', reason: 'Clarify scope', editedBy: 'user', editedAt: 1000, status: 'pending', ...overrides })
const notification = (overrides = {}) => ({ id: 'ntf-1', type: 'task_completed', entityId: 't1', title: 'Task completed', summary: 'Task t1 finished', createdAt: 1000, dedupKey: 'task:t1:completed', ...overrides })
const snapshot = () => ({ ok: true, revision: 4, threads: [thread()], unreadByParticipant: { 'thr-1': { captain: 1 } }, instructions: [{ target: { kind: 'member', id: 'reviewer' }, revisions: [revision()] }], notifications: [notification()], unreadNotifications: 1 })
const rejectsInvalid = (fn) => assert.throws(fn, error => error instanceof view.ControlCenterRequestError && error.code === 'invalid_response')

test('snapshot parser keeps oldest-first threads, reply targets and delivery states intact', () => {
  const raw = snapshot()
  const parsed = view.parseControlSnapshot(raw)
  assert.equal(parsed.revision, 4)
  assert.equal(parsed.unreadNotifications, 1)
  assert.equal(parsed.threads[0].messages[0].deliveries[0].state, 'queued')
  assert.equal(parsed.threads[0].messages[0].replyTo, null)
  assert.equal(parsed.instructions[0].revisions[0].status, 'pending')
  assert.equal(parsed.notifications[0].readAt, undefined)
  const noNotifications = { ...raw }; delete noNotifications.notifications; noNotifications.instructions = []
  assert.deepEqual(view.parseControlSnapshot(noNotifications).notifications, [])
  rejectsInvalid(() => view.parseControlSnapshot(null))
  rejectsInvalid(() => view.parseControlSnapshot({ ...raw, ok: false }))
  rejectsInvalid(() => view.parseControlSnapshot({ ...raw, revision: -1 }))
  rejectsInvalid(() => view.parseControlSnapshot({ ...raw, unreadNotifications: '1' }))
  rejectsInvalid(() => view.parseControlSnapshot({ ...raw, threads: {} }))
  rejectsInvalid(() => view.parseControlSnapshot({ ...raw, unreadByParticipant: { t: { a: -2 } } }))
})

test('thread parser validates reply linkage, delivery states and unread counters', () => {
  const parsed = view.parseControlThread(thread({ messages: [message(), message({ id: 'msg-2', sequence: 2, replyTo: 'msg-1', from: 'captain', deliveries: [{ recipient: 'user', mailboxMessageId: 'mb-2', state: 'delivered', queuedAt: 1000, deliveredAt: 1100 }] })] }))
  assert.equal(parsed.messages[1].replyTo, 'msg-1')
  assert.equal(parsed.messages[1].deliveries[0].state, 'delivered')
  assert.equal(parsed.messages[1].deliveries[0].deliveredAt, 1100)
  assert.deepEqual(parsed.unread, { captain: 1 })
  rejectsInvalid(() => view.parseControlThread(thread({ messages: [message({ replyTo: 7 })] })))
  rejectsInvalid(() => view.parseControlThread(thread({ messages: [message({ deliveries: [{ recipient: 'captain', mailboxMessageId: 'm', state: 'read', queuedAt: 1 }] })] })))
  rejectsInvalid(() => view.parseControlThread(thread({ unread: { captain: 'one' } })))
  rejectsInvalid(() => view.parseControlThread(thread({ id: 2 })))
})

test('instruction parser accepts every server lifecycle status and rejects unknown ones', () => {
  for (const status of ['pending','applying','applied','rejected']) {
    const parsed = view.parseInstructionRevision(revision({ status, appliedAt: 2000, appliedEpoch: 3, appliedBy: 'runtime', rejectionReason: 'stale target', requestId: 'ui-1' }))
    assert.equal(parsed.status, status)
    assert.equal(parsed.appliedEpoch, 3)
    assert.equal(parsed.rejectionReason, 'stale target')
  }
  rejectsInvalid(() => view.parseInstructionRevision(revision({ status: 'rolled_back' })))
  rejectsInvalid(() => view.parseInstructionRevision(revision({ previous: 5 })))
  rejectsInvalid(() => view.parseInstructionRevision(revision({ target: { kind: 'team', id: 'x' } })))
  rejectsInvalid(() => view.parseInstructionRevision(revision({ appliedEpoch: 1.5 })))
})

test('notification types are restricted to the documented set', () => {
  for (const type of ['task_completed','member_stalled','approval_required']) assert.equal(view.parseControlSnapshot({ ...snapshot(), notifications: [notification({ type, readAt: 2000 })] }).notifications[0].type, type)
  rejectsInvalid(() => view.parseControlSnapshot({ ...snapshot(), notifications: [notification({ type: 'custom' })] }))
  rejectsInvalid(() => view.parseControlSnapshot({ ...snapshot(), notifications: [notification({ createdAt: 'now' })] }))
})

// ── HTTP adapter (synthetic fetch; real contracts) ───────────────────────────
test('snapshot and live load use the real control-center and state routes', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init })
    if (String(url).startsWith(view.CONTROL_CENTER_BASE)) return json(snapshot())
    if (String(url).startsWith(view.CONTROL_RUNTIME_BASE + '/state')) return json({ teams: [{ teamId: 'team-demo', members: [], tasks: [], runtimeControl: { status: 'paused', revision: 4, epoch: 2 } }, { teamId: 'other' }] })
    throw new Error('unexpected ' + url)
  }
  const live = await view.fetchControlLive(scope, fetchImpl)
  assert.equal(live.center.revision, 4)
  assert.equal(live.team.teamId, 'team-demo')
  assert.equal(live.team.runtimeControl.status, 'paused')
  assert.equal(seen.length, 2)
  assert.equal(seen[0].url, '/plugins/dsh-agent-teams/control-center?sessionId=sess-demo&teamId=team-demo')
  assert.equal(seen[1].url, '/plugins/dsh-agent-teams/state?session=sess-demo')
  assert.equal(seen[0].init.method, 'GET')
  assert.equal(seen[0].init.cache, 'no-store')
  await assert.rejects(() => view.fetchTeamState(scope, async () => json({ teams: [{ teamId: 'other', members: [], tasks: [] }] })), e => e.code === 'team_not_found' && e.status === 404)
})

test('create/reply send JSON bodies and never claim delivery the server did not confirm', async () => {
  const calls = []
  const fake = (body) => async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body), method: init.method, headers: init.headers }); return json(body) }
  const created = await view.createThread(scope, { participants: [' captain ', 'user', 'captain'], content: 'Hello', title: '', requestId: 'ui-intent-1' }, fake({ ok: true, thread: thread(), delivered: false, replayed: false, requestId: 'ui-intent-1' }))
  assert.deepEqual(calls[0].body, { sessionId: 'sess-demo', teamId: 'team-demo', participants: ['captain', 'user'], content: 'Hello', requestId: 'ui-intent-1' })
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/control-center/threads')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers['content-type'], 'application/json')
  assert.equal(created.delivered, false)
  assert.equal(created.replayed, false)
  assert.equal(created.requestId, 'ui-intent-1')
  const absent = await view.createThread(scope, { participants: ['captain'], content: 'Hi' }, fake({ ok: true, thread: thread() }))
  assert.equal(absent.delivered, false, 'missing delivered must be treated as not confirmed')
  const reply = await view.replyToThread(scope, { threadId: 'thr-1', content: 'Reply body', replyTo: 'msg-2', requestId: 'ui-intent-2' }, fake({ ok: true, thread: thread(), delivered: true, replayed: true, requestId: 'ui-intent-2' }))
  assert.deepEqual(calls[2].body, { sessionId: 'sess-demo', teamId: 'team-demo', threadId: 'thr-1', content: 'Reply body', replyTo: 'msg-2', requestId: 'ui-intent-2' })
  assert.equal(calls[2].url, '/plugins/dsh-agent-teams/control-center/threads/reply')
  assert.equal(reply.delivered, true)
  assert.equal(reply.replayed, true)
  const defaultRoot = await view.replyToThread(scope, { threadId: 'thr-1', content: 'Root reply' }, fake({ ok: true, thread: thread(), delivered: false }))
  assert.equal('replyTo' in calls[3].body, false, 'default root reply omits replyTo')
  assert.equal(defaultRoot.replayed, false)
  const read = await view.markThreadRead(scope, 'thr-1', 2, fake({ ok: true, thread: thread({ unread: { captain: 0 } }) }))
  assert.deepEqual(calls[4].body, { sessionId: 'sess-demo', teamId: 'team-demo', threadId: 'thr-1', upToSequence: 2 })
  assert.equal(read.unread.captain, 0)
})

test('instruction edit carries CAS revision and remains unapplied until the server says otherwise', async () => {
  const calls = []
  const fake = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return json({ ok: true, target: { kind: 'member', id: 'reviewer' }, revision: revision({ requestId: 'ui-intent-3' }), teamRuntimeRevision: 9, applied: false, requestId: 'ui-intent-3' }) }
  const receipt = await view.editInstruction(scope, { target: { kind: 'member', id: 'reviewer' }, instruction: 'Review the diff carefully.', reason: 'Clarify scope', expectedTeamRevision: 7, requestId: 'ui-intent-3' }, fake)
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/control-center/instructions')
  assert.deepEqual(calls[0].body, { sessionId: 'sess-demo', teamId: 'team-demo', target: { kind: 'member', id: 'reviewer' }, instruction: 'Review the diff carefully.', reason: 'Clarify scope', expectedTeamRevision: 7, requestId: 'ui-intent-3' })
  assert.equal(receipt.applied, false)
  assert.equal(receipt.revision.status, 'pending')
  assert.equal(receipt.teamRuntimeRevision, 9)
  assert.equal(receipt.replayed, undefined)
  const replay = await view.editInstruction(scope, { target: { kind: 'member', id: 'reviewer' }, instruction: 'Review the diff carefully.', reason: 'Clarify scope' }, async () => json({ ok: true, target: { kind: 'member', id: 'reviewer' }, revision: revision({ status: 'applied' }), teamRuntimeRevision: 9, applied: true, replayed: true }))
  assert.equal(replay.applied, true)
  assert.equal(replay.replayed, true)
  assert.equal('expectedTeamRevision' in calls[0].body, true)
})

test('pause and resume call existing runtime routes with revision, reason and stable request id', async () => {
  const calls = []
  const fake = async (url, init) => { calls.push({ url: String(url), init, body: JSON.parse(init.body) }); return json({ ok: true, status: 'paused', revision: 5, epoch: 2 }) }
  const paused = await view.pauseTeam(scope, 4, fake)
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/pause')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(calls[0].body, { sessionId: 'sess-demo', teamId: 'team-demo', expectedRevision: 4 })
  assert.equal(paused.status, 'paused')
  assert.equal(paused.raw.revision, 5)
  const resumed = await view.resumeTeam(scope, 5, 'ui-resume-1', 'ui-control-center', fake)
  assert.equal(calls[1].url, '/plugins/dsh-agent-teams/resume')
  assert.deepEqual(calls[1].body, { sessionId: 'sess-demo', teamId: 'team-demo', expectedRevision: 5, requestId: 'ui-resume-1', reason: 'ui-control-center' })
  assert.equal(resumed.status, 'paused', 'adapter reports actual raw response, caller must re-read state')
})

test('notification read supports one/all and unknown ids are harmless server-side', async () => {
  const calls = []
  const fake = (body) => async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return json(body) }
  const one = await view.markNotificationsRead(scope, { ids: ['ntf-1', 'ntf-missing'] }, fake({ ok: true, marked: 1, unread: 2 }))
  assert.deepEqual(calls[0].body, { sessionId: 'sess-demo', teamId: 'team-demo', ids: ['ntf-1', 'ntf-missing'] })
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/control-center/notifications/read')
  assert.deepEqual(one, { marked: 1, unread: 2 })
  const all = await view.markNotificationsRead(scope, { all: true }, fake({ ok: true, marked: 2, unread: 0 }))
  assert.deepEqual(calls[1].body, { sessionId: 'sess-demo', teamId: 'team-demo', all: true })
  assert.equal(all.unread, 0)
})

test('HTTP errors preserve backend code, status, revision and details; transport failures normalize', async () => {
  let err
  await view.pauseTeam(scope, 4, async () => json({ ok: false, error: 'Revision conflict', code: 'revision_conflict', details: { expectedRevision: 4, currentRevision: 6 }, revision: 6 }, 409)).catch(e => { err = e })
  assert.ok(err instanceof view.ControlCenterRequestError)
  assert.equal(err.code, 'revision_conflict')
  assert.equal(err.status, 409)
  assert.equal(err.revision, 6)
  assert.equal(view.conflictRevision(err), 6)
  assert.equal(view.controlErrorKey(err), 'revision_conflict')
  assert.equal(view.errorDetailsLabel(err), 'currentRevision: 6 · expectedRevision: 4')
  await view.editInstruction(scope, { target: { kind: 'member', id: 'x' }, instruction: 'x', reason: 'r' }, async () => json({ error: 'not paused', code: 'team_not_paused' }, 409)).catch(e => { err = e })
  assert.equal(err.code, 'team_not_paused')
  assert.equal(err.revision, null)
  assert.equal(view.conflictRevision(err), null)
  await view.pauseTeam(scope, 4, async () => json({ error: 'Unprocessable' }, 422)).catch(e => { err = e })
  assert.equal(err.code, 'request_failed')
  assert.equal(view.controlErrorKey(err), 'request_failed')
  await view.pauseTeam(scope, 4, async () => json({ code: 'BAD CODE' }, 400)).catch(e => { err = e })
  assert.equal(err.code, 'invalid_request')
  await view.pauseTeam(scope, 4, async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json') } })).catch(e => { err = e })
  assert.equal(err.code, 'invalid_response')
  await view.pauseTeam(scope, 4, async () => json({ ok: false, code: 'already_running' })).catch(e => { err = e })
  assert.equal(err.code, 'already_running')
  await view.pauseTeam(scope, 4, async () => { throw new TypeError('fetch failed') }).catch(e => { err = e })
  assert.equal(err.code, 'network_error')
  assert.equal(view.controlErrorKey(err), 'network_error')
  await view.pauseTeam(scope, 4, async () => { const e = new Error('cancelled'); e.name = 'AbortError'; throw e }).catch(e => { err = e })
  assert.equal(err.code, 'aborted')
  assert.equal(view.controlErrorKey(new Error('plain')), 'request_failed')
  assert.equal(view.controlErrorKey(new view.ControlCenterRequestError('some_new_server_code')), 'request_failed')
  assert.equal(view.conflictRevision(new view.ControlCenterRequestError('revision_conflict', { details: { currentEpoch: 3 } })), 3)
  assert.equal(view.errorDetailsLabel(new view.ControlCenterRequestError('x')), null)
})

// ── SSR rendering ────────────────────────────────────────────────────────────
test('task graph renders EN and ZH sections with root causes, warnings and scrollable table semantics', () => {
  const tasks = [task('a','failed'), task('b','blocked',['a'],'engineer'), task('c','open',['b','ghost']), task('loop','open',['loop'])]
  for (const [dict, label, lang] of [[en, t, 'en'], [zh, tz, 'zh']]) {
    for (const list of [tasks, []]) {
      const html = renderToStaticMarkup(React.createElement(TaskGraphInsights, { tasks: list, t: label }))
      if (list.length === 0) { assert.equal(html, '', 'empty graph renders nothing rather than an empty card'); continue }
      assert.match(html, /data-task-graph="true"/)
      assert.ok(html.includes(escapeHtml(dict['graph.title'])))
      assert.match(html, /role="region"[^>]*data-graph-table-scroll="true"/)
      assert.match(html, /<table[^>]*><caption[^>]*>/ )
      assert.match(html, /<th scope="col">/)
      assert.ok(!/(?:graph|control)\.[a-z]/i.test(html), 'raw locale key leaked in ' + lang)
      assert.ok(!/\{\w+\}/.test(html), 'unresolved placeholder in ' + lang)
      const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]))
      for (const m of html.matchAll(/\baria-(?:labelledby|describedby)="([^"]+)"/g)) for (const id of m[1].split(/\s+/)) assert.ok(ids.has(id), 'dangling aria ref ' + id)
      if (list.length === 0) assert.match(html, /data-graph-critical-empty="true"/)
    }
    const html = renderToStaticMarkup(React.createElement(TaskGraphInsights, { tasks, t: label }))
    assert.ok(html.includes('data-graph-cycle-warning="true"'))
    assert.ok(html.includes('data-graph-missing-warning="true"'))
    assert.ok(html.includes('data-graph-in-cycle="true"'))
    assert.match(html, /data-graph-row="b"[^>]*data-graph-state="blocked"/)
    assert.match(html, /data-graph-row="a"[^>]*data-graph-on-critical="false"/)
    assert.ok(html.includes('data-graph-root-for="b"'))
    assert.ok(html.includes('data-graph-critical-step="b"'))
    assert.ok(html.includes(dict['graph.state.blocked']))
    assert.ok(html.includes(dict['graph.assignee.unassigned']))
  }
})

test('control center stays hidden when inactive or identity is missing and never fetches', () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw new Error('must not fetch hidden control center') }
  for (const props of [{ active: false }, { teamId: '' }, { sessionId: '' }]) {
    assert.equal(renderToStaticMarkup(React.createElement(ControlCenterPanel, { teamId: scope.teamId, sessionId: scope.sessionId, active: true, t, fetchImpl, ...props })), '')
  }
  assert.equal(calls, 0)
})

test('control center initial SSR is an accessible localized loading state; mutations disabled until confirmed data', () => {
  for (const [dict, label, lang] of [[en, t, 'en'], [zh, tz, 'zh']]) {
    const html = renderToStaticMarkup(React.createElement(ControlCenterPanel, { ...scope, active: true, t: label, fetchImpl: async () => { throw new Error('effects do not run in SSR') } }))
    assert.match(html, /data-control-center="true" data-control-status="loading"/)
    assert.match(html, /aria-busy="true"/)
    assert.ok(html.includes(escapeHtml(dict['control.title'])))
    assert.ok(html.includes(dict['control.loading']))
    assert.ok(html.includes('role="status"'))
    assert.ok(html.includes('type="button"'))
    assert.ok(!/(?:graph|control)\.[a-z]/i.test(html), 'raw locale key leaked in ' + lang)
    assert.ok(!/\{\w+\}/.test(html), 'unresolved placeholder in ' + lang)
    assert.equal(html.includes('data-control-action='), false, 'no mutations rendered before confirmed state')
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]))
    for (const m of html.matchAll(/\baria-(?:labelledby|describedby)="([^"]+)"/g)) for (const id of m[1].split(/\s+/)) assert.ok(ids.has(id), 'dangling aria ref ' + id)
  }
})
