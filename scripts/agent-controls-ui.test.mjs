import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'

const reactUrl = import.meta.resolve('react')
const primitives = [
  `import React from ${JSON.stringify(reactUrl)}`,
  'export const Modal = (props) => {',
  '  if (props.open === false) return null',
  '  return React.createElement("div", { role: "dialog", "aria-modal": "true", "aria-label": props.title, "data-test-modal": "true" },',
  '    React.createElement("h2", null, props.title),',
  '    props.description ? React.createElement("p", { "data-test-dialog-description": "true" }, props.description) : null,',
  '    props.closeLabel ? React.createElement("button", { type: "button", "aria-label": props.closeLabel, onClick: props.onClose }, "x") : null,',
  '    props.children, props.footer ?? null)',
  '}',
  'export const Menu = () => null',
].join('\n')
const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = primitives
    return source === undefined ? next(specifier, context) : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})
const ac = await import('../lib/client/agent-controls.js')
const { AgentControls, AgentStopConfirm } = await import('../lib/client/AgentControls.js')
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
const { requestActivityRefresh, subscribeActivityRefresh } = await import('../lib/client/activity-monitor.js')
hook.deregister()

const translate = (dict) => (key, values = {}) => {
  assert.ok(Object.hasOwn(dict, key), `missing locale key ${key}`)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en)
const tz = translate(zh)
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

const memberControl = (memberName, overrides = {}) => ({
  memberName, memberId: 'id-' + memberName, role: 'engineer', status: 'idle', stopping: false, liveStatus: 'idle',
  stop: { eligible: false, disabledReasons: [{ code: 'no_unfinished_work', message: 'secret host prose' }] },
  retry: { eligible: false, disabledReasons: [{ code: 'no_retryable_tasks', message: 'secret host prose' }], eligibleTaskIds: [] },
  ...overrides,
})
const snapshot = (overrides = {}) => ({
  ok: true, teamId: 'alpha', teamName: 'Alpha', phase: 'running',
  runtime: { status: 'running', revision: 4, epoch: 2, halted: false, ownerRestarted: false, activeMemberNames: ['alice'] },
  members: [
    memberControl('alice', {
      status: 'working', liveStatus: 'running', currentTaskId: 'a-pending',
      stop: { eligible: true, disabledReasons: [] },
      retry: { eligible: true, disabledReasons: [], eligibleTaskIds: ['a-failed'] },
    }),
    memberControl('bob', { status: 'idle', liveStatus: 'idle', stop: { eligible: false, disabledReasons: [{ code: 'no_unfinished_work' }] } }),
  ],
  tasks: [
    { taskId: 'a-pending', subject: 'Pending task', status: 'pending', assignee: 'alice', dependencies: [], eligible: false, disabledReasons: [{ code: 'task_pending' }] },
    { taskId: 'a-claimed', subject: 'Claimed task', status: 'claimed', assignee: 'alice', dependencies: [] },
    { taskId: 'a-progress', subject: 'Active task', status: 'in_progress', assignee: 'alice', dependencies: ['a-pending'] },
    { taskId: 'a-complete', subject: 'Completed task', status: 'completed', assignee: 'alice', dependencies: [] },
    { taskId: 'a-failed', subject: 'Failed task', status: 'failed', assignee: 'alice', dependencies: [], eligible: true, disabledReasons: [] },
    { taskId: 'a-cancelled', subject: 'Cancelled task', status: 'cancelled', assignee: 'alice', dependencies: [] },
    { taskId: 'b-pending', subject: 'Bob pending', status: 'pending', assignee: 'bob', dependencies: [] },
    { taskId: 'done-owned-by-alice', subject: 'Completed other', status: 'completed', assignee: 'alice', dependencies: [] },
  ],
  messages: [{ id: 'm1', from: 'captain', to: 'alice', content: 'Focus on tests', ts: 123, requestId: 'req-secret', taskId: 'a-failed', attemptId: 'attempt-secret', deliveryState: 'queued' }],
  totalMessages: 1, truncatedMessages: false, receipts: [{ requestId: 'secret-receipt', payload: 'Bearer top-secret' }],
  ...overrides,
})
const team = (overrides = {}) => ({
  workspace: 'demo', teamId: 'alpha', name: 'Alpha', captainSessionId: 'cap-1', phase: 'running',
  members: [{ id: 'mem-a', name: 'alice', role: 'engineer', status: 'working', activity: 'working', progress: 1, done: 0, total: 1, currentTask: 'Active task', unread: 0 }],
  tasks: [], messageCount: 1, captainInbox: [], messages: [], runtimeControl: { status: 'running', revision: 4, epoch: 2 }, ...overrides,
})
const controller = (overrides = {}) => ({
  snapshot: ac.parseAgentControlSnapshot(snapshot()), loadError: undefined, pending: null, error: undefined, feedback: undefined, stopOpen: false,
  text: '', setDraft() {}, refresh: async () => {}, sendMessage: async () => {}, openStop() {}, cancelStop() {}, confirmStopAction: async () => {}, retryMember: async () => {},
  deliveryFor: () => undefined, ...overrides,
})
const renderAgent = (ctrl = controller(), props = {}) => renderToStaticMarkup(React.createElement(AgentControls, { team: team(), memberName: 'alice', controller: ctrl, t, ...props }))
const renderInspector = (dict = en, currentTeam = team(), props = {}) => renderToStaticMarkup(React.createElement(MemberInspector, { team: currentTeam, member: currentTeam.members[0], onClose() {}, onNavigate() {}, t: translate(dict), ...props }))

test('snapshot parser keeps only sanitized read-only facts and rejects malformed envelopes', () => {
  const parsed = ac.parseAgentControlSnapshot(snapshot())
  assert.equal(parsed.teamId, 'alpha')
  assert.equal(parsed.phase, 'running')
  assert.deepEqual(parsed.runtime, { status: 'running', revision: 4, epoch: 2, halted: false, ownerRestarted: false })
  assert.equal(parsed.members[0].stop.eligible, true)
  assert.deepEqual(parsed.members[0].retry.eligibleTaskIds, ['a-failed'])
  assert.deepEqual(parsed.members[0].stop.disabledReasons, [])
  assert.equal(parsed.members[1].stop.disabledReasons[0].code, 'no_unfinished_work')
  assert.equal(parsed.messages[0].deliveryState, 'queued')
  assert.equal(parsed.totalMessages, 1)
  const serialized = JSON.stringify(parsed)
  for (const secret of ['req-secret', 'attempt-secret', 'secret-receipt', 'top-secret', 'host prose', 'activeMemberNames', 'deliveryClaimedAt']) assert.ok(!serialized.includes(secret), `parser retained ${secret}`)
  for (const key of ['requestId', 'attemptId', 'taskId', 'deliveryClaimedAt', 'readAt']) assert.ok(!(key in parsed.messages[0]), `message retained ${key}`)
  assert.ok(!('readAt' in parsed.messages[0]))
  assert.ok(!('currentTaskId' in parsed.members[1]))
  const bases = [snapshot({ ok: false }), snapshot({ teamId: '' }), snapshot({ phase: 'paused' }), snapshot({ runtime: { ...snapshot().runtime, status: 'stopping' } }), snapshot({ runtime: { ...snapshot().runtime, halted: 'no' } }), snapshot({ members: 'none' }), snapshot({ tasks: [null] }), snapshot({ messages: [{ ...snapshot().messages[0], deliveryState: 'fake' }] }), snapshot({ messages: [{ ...snapshot().messages[0], ts: 'soon' }] }), snapshot({ totalMessages: undefined }), snapshot({ truncatedMessages: 'no' })]
  for (const raw of bases) assert.equal(ac.parseAgentControlSnapshot(raw), undefined)
  const rawMember = snapshot().members[0]
  for (const bad of [{ ...rawMember, stopping: 'false' }, { ...rawMember, liveStatus: 'busy' }, { ...rawMember, status: 'sleeping' }, { ...rawMember, stop: { eligible: true } }, { ...rawMember, retry: { eligible: true, disabledReasons: [], eligibleTaskIds: [1] } }, { ...rawMember, retry: { eligible: true, disabledReasons: [{ message: 'no code' }], eligibleTaskIds: [] } }]) {
    assert.equal(ac.parseAgentControlSnapshot(snapshot({ members: [bad] })), undefined)
  }
})

test('read wrappers and mutations use only the documented routes and exact payloads', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.startsWith(ac.AGENT_CONTROLS_GET_URL)) return response(snapshot())
    if (url === ac.AGENT_MESSAGE_URL) return response({ ok: true, messageId: 'm9', delivered: false, selectiveWake: true, requestId: 'ui-ignored', deliveryState: 'queued', replayed: false })
    if (url === ac.AGENT_STOP_MEMBER_URL) return response({ ok: true, teamId: 'alpha', memberName: 'alice', requestId: 'ignored', replayed: false, cancelledTasks: [{ taskId: 'a-pending', subject: 'Pending task', previousStatus: 'pending', previousAttempt: 0, previousAttemptId: 'secret' }], cancelledCount: 1, discardedMessageIds: ['m1'], interrupted: true, notified: true, runtime: { status: 'running', revision: 9, epoch: 2 } })
    if (url === ac.AGENT_RETRY_MEMBER_URL) return response({ ok: true, teamId: 'alpha', memberName: 'alice', requestId: 'ignored', replayed: false, retried: [{ taskId: 'a-failed', subject: 'Failed task', previousStatus: 'failed', previousAttempt: 1, previousAttemptId: 'secret', status: 'in_progress', assignee: 'alice', attempt: 2, attemptId: 'secret2', started: true }], skipped: [{ taskId: 'x', code: 'task_pending', message: 'secret' }], startedCount: 1 })
    throw new Error('unexpected route ' + url)
  }
  const read = await ac.fetchAgentControlSnapshot({ sessionId: 'cap 1', teamId: 'alpha', memberName: 'alice', fetchImpl })
  assert.equal(read.teamId, 'alpha')
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/agent-controls?sessionId=cap+1&teamId=alpha&messageLimit=100')
  assert.deepEqual(calls[0].init, { method: 'GET', cache: 'no-store', headers: { accept: 'application/json' } })
  assert.ok(!('body' in calls[0].init))
  assert.equal(calls.length, 1, 'read-only call issues exactly one GET')
  const message = await ac.postAgentMessage({ sessionId: 'cap-1', teamId: 'alpha', memberName: 'alice', content: 'Focus on tests', requestId: 'ui-message-1', fetchImpl })
  assert.deepEqual(message, { messageId: 'm9', delivered: false, selectiveWake: true, deliveryState: 'queued', replayed: false })
  assert.deepEqual(JSON.parse(calls[1].init.body), { sessionId: 'cap-1', teamId: 'alpha', to: 'alice', content: 'Focus on tests', requestId: 'ui-message-1' })
  assert.equal(calls[1].url, '/plugins/dsh-agent-teams/message')
  assert.equal(calls[1].init.method, 'POST')
  const stop = await ac.postAgentStop({ sessionId: 'cap-1', teamId: 'alpha', memberName: 'alice', requestId: 'ui-stop-1', fetchImpl })
  assert.deepEqual(JSON.parse(calls[2].init.body), { sessionId: 'cap-1', teamId: 'alpha', memberName: 'alice', requestId: 'ui-stop-1' })
  assert.equal(stop.cancelledCount, 1)
  assert.equal(stop.discardedCount, 1)
  assert.deepEqual(stop.cancelledTasks, [{ taskId: 'a-pending', subject: 'Pending task', previousStatus: 'pending' }])
  assert.equal(JSON.stringify(stop).includes('secret'), false)
  assert.deepEqual(stop.runtime, { status: 'running', revision: 9, epoch: 2 })
  const retry = await ac.postAgentRetry({ sessionId: 'cap-1', teamId: 'alpha', memberName: 'alice', requestId: 'ui-retry-1', fetchImpl })
  assert.deepEqual(JSON.parse(calls[3].init.body), { sessionId: 'cap-1', teamId: 'alpha', memberName: 'alice', requestId: 'ui-retry-1' })
  assert.equal(calls[3].url, '/plugins/dsh-agent-teams/retry-member')
  assert.equal(retry.retried.length, 1)
  assert.equal(retry.startedCount, 1)
  assert.equal(retry.retried[0].started, true)
  assert.equal(retry.skipped, 1)
  assert.ok(!JSON.stringify(retry).includes('secret'))
  assert.ok(!calls.some(call => /instantiate|create|approve|spawn|retry-task/.test(call.url)))
  for (const init of calls.slice(1).map(call => call.init)) { assert.equal(init.cache, 'no-store'); assert.equal(init.headers['content-type'], 'application/json') }
})

test('request IDs are unique, route-safe and independent per user intent', () => {
  const ids = new Set()
  for (const action of ['message', 'stop', 'retry']) {
    for (let i = 0; i < 20; i++) {
      const id = ac.newAgentControlRequestId(action)
      assert.match(id, /^ui-(message|stop|retry)-[A-Za-z0-9_.:-]+$/)
      assert.ok(id.length <= 128 && id.startsWith('ui-' + action + '-'))
      assert.ok(!ids.has(id)); ids.add(id)
    }
  }
})

test('result parsers reject contradictory delivery, mismatched ids and partial envelopes', async () => {
  for (const bad of [
    { ok: true, messageId: 'm', delivered: true, selectiveWake: false, deliveryState: 'queued' },
    { ok: true, messageId: 'm', delivered: false, selectiveWake: false, deliveryState: 'delivered' },
    { ok: true, messageId: 'm', selectiveWake: false, deliveryState: 'delivered' },
    { ok: true, messageId: '', delivered: true, selectiveWake: false, deliveryState: 'delivered' },
  ]) {
    await assert.rejects(ac.postAgentMessage({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', content: 'x', requestId: 'r', fetchImpl: async () => response(bad) }), e => e.code === 'invalid_response')
  }
  const goodMsg = { ok: true, messageId: 'm', delivered: true, selectiveWake: false, deliveryState: 'delivered' }
  await assert.rejects(ac.postAgentMessage({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', content: 'x', requestId: 'r', fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('secret html') } }) }), e => e.code === 'invalid_response' && !e.message.includes('secret'))
  const goodStop = { ok: true, teamId: 'alpha', memberName: 'alice', replayed: false, cancelledTasks: [], cancelledCount: 0, discardedMessageIds: [], interrupted: false, notified: false, runtime: { status: 'running', revision: 1, epoch: 1 } }
  const stopBad = [
    { ...goodStop, teamId: 'beta' }, { ...goodStop, memberName: 'bob' }, { ...goodStop, cancelledCount: 1 },
    { ...goodStop, cancelledTasks: [{ taskId: 'x', subject: 'X', previousStatus: 'pending' }] }, { ...goodStop, runtime: null }, { ...goodStop, replayed: undefined },
  ]
  for (const bad of stopBad) await assert.rejects(ac.postAgentStop({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', requestId: 'r', fetchImpl: async () => response(bad) }), e => e.code === 'invalid_response')
  const task = { taskId: 't', subject: 'T', previousStatus: 'failed', status: 'in_progress', assignee: 'alice', previousAttempt: 1, attempt: 2, started: true }
  const goodRetry = { ok: true, teamId: 'alpha', memberName: 'alice', replayed: false, retried: [task], skipped: [], startedCount: 1 }
  const retryBad = [{ ...goodRetry, teamId: 'beta' }, { ...goodRetry, memberName: 'bob' }, { ...goodRetry, startedCount: 0 }, { ...goodRetry, startedCount: 2 }, { ...goodRetry, retried: [{ ...task, started: 'yes' }] }, { ...goodRetry, retried: 'none' }]
  for (const bad of retryBad) await assert.rejects(ac.postAgentRetry({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', requestId: 'r', fetchImpl: async () => response(bad) }), e => e.code === 'invalid_response')
  await assert.rejects(ac.fetchAgentControlSnapshot({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', fetchImpl: async () => response(snapshot({ teamId: 'beta' })) }), e => e.code === 'invalid_response')
})

test('structured and legacy failures map to safe codes without exposing host prose or secrets', async () => {
  const secret = 'Bearer sk-supersecret-value-123456789 password=hunter2'
  assert.equal(ac.agentControlErrorFromResponse(409, { error: secret, code: 'idempotency_conflict' }).code, 'idempotency_conflict')
  assert.equal(ac.agentControlErrorFromResponse(409, { error: secret, code: 'idempotency_conflict' }).message, 'idempotency_conflict')
  const interrupted = ac.agentControlErrorFromResponse(409, { error: secret, code: 'interrupt_failed', details: { teamId: 'alpha', memberName: 'alice', cancelledTasks: [{ taskId: 'a' }, { taskId: 'b' }] } })
  assert.equal(interrupted.code, 'interrupt_failed')
  assert.equal(interrupted.status, 409)
  assert.equal(interrupted.cancelledCount, 2)
  assert.ok(!interrupted.message.includes('sk-supersecret'))
  const legacy = [
    ['cannot message members while team is still staged', 409, 'team_staged'],
    ['team is halted; resume it before messaging', 409, 'team_halted'],
    ['Active member "ghost" not found', 404, 'member_not_found'],
    ['Team "other" not found', 404, 'team_not_found'],
    ['team is staged; resume it first', 409, 'team_staged'],
    ['team is halted; restart it', 409, 'team_halted'],
    ['team is paused; resume it before retrying', 409, 'team_not_running'],
    ['idempotency fingerprint differs for this request', 409, 'idempotency_conflict'],
    ['receipt is corrupt', 409, 'receipt_corrupt'],
    ['requestId must be non-empty', 400, 'invalid_request_id'],
    ['unexpected private detail ' + secret, 400, 'http_error'],
    ['unexpected private detail ' + secret, 503, 'internal_error'],
  ]
  for (const [error, status, expected] of legacy) assert.equal(ac.agentControlErrorFromResponse(status, { error }).code, expected)
  assert.equal(ac.agentControlErrorFromResponse(500, undefined).code, 'internal_error')
  assert.equal(ac.agentControlErrorFromResponse(403, { error: secret }).code, 'http_error')
  assert.equal(ac.agentControlErrorFromResponse(409, { error: secret, code: 'not_a_real_code' }).code, 'http_error')
  await assert.rejects(ac.postAgentMessage({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', content: 'x', requestId: 'r', fetchImpl: async () => { throw new TypeError('socket ' + secret) } }), e => e.code === 'network' && e.message === 'network')
  const captured = await ac.postAgentMessage({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', content: 'x', requestId: 'r', fetchImpl: async () => response({ error: secret, code: 'receipt_corrupt' }, 409) }).catch(e => e)
  assert.equal(captured.code, 'receipt_corrupt')
  assert.ok(!captured.message.includes('hunter2'))
  await assert.rejects(ac.postAgentRetry({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', requestId: 'r', fetchImpl: async () => response({ error: secret }, 409) }), e => e.code === 'http_error' && !e.message.includes('hunter2'))
  await assert.rejects(ac.postAgentStop({ sessionId: 'c', teamId: 'alpha', memberName: 'alice', requestId: 'r', fetchImpl: async () => response({ error: secret }, 502) }), e => e.code === 'internal_error')
  const from401 = ac.agentControlErrorFromResponse(401, { error: secret })
  for (const dict of [en, zh]) {
    const text = ac.formatAgentControlError(translate(dict), from401)
    assert.ok(text.length > 0 && !text.includes('hunter2') && !text.includes('Error:') && !text.includes(secret))
  }
  assert.equal(ac.asAgentControlError(new Error(secret)).code, 'invalid_response')
})

test('stop counts include only the selected member pending, claimed and in-progress work', () => {
  const snap = ac.parseAgentControlSnapshot(snapshot())
  assert.equal(ac.countMemberUnfinishedTasks(snap, 'alice'), 3)
  assert.equal(ac.countMemberUnfinishedTasks(snap, 'bob'), 1)
  assert.equal(ac.countMemberUnfinishedTasks(snap, 'nobody'), 0)
  assert.deepEqual(ac.agentMemberState(snap, 'alice'), { working: true, present: true })
  assert.deepEqual(ac.agentMemberState(snap, 'bob'), { working: false, present: true })
  assert.deepEqual(ac.agentMemberState(snap, 'nobody'), { working: false, present: false })
  assert.deepEqual(ac.agentStopAvailability(snap, 'alice'), { available: true, reasons: [] })
  assert.deepEqual(ac.agentStopAvailability(snap, 'bob'), { available: false, reasons: ['no_unfinished_work'] })
  const removed = ac.parseAgentControlSnapshot(snapshot({ members: [{ ...snapshot().members[0], status: 'removed', liveStatus: 'absent' }, snapshot().members[1]] }))
  assert.equal(ac.agentMemberState(removed, 'alice').working, false)
  assert.equal(ac.agentStopAvailability(removed, 'alice').available, false)
  assert.equal(ac.agentRetryAvailability(removed, 'alice').available, false)
  assert.ok(ac.agentStopAvailability(removed, 'alice').reasons.includes('member_removed'))
  assert.deepEqual(ac.agentStopAvailability(snap, 'ghost'), { available: false, reasons: ['member_missing'] })
  assert.equal(ac.agentStopAvailability(undefined, 'alice').available, false)
})

test('eligibility respects team runtime state and never borrows another member eligibility', () => {
  const snap = ac.parseAgentControlSnapshot(snapshot())
  const aliceRetry = ac.agentRetryAvailability(snap, 'alice')
  assert.deepEqual(aliceRetry, { available: true, reasons: [], eligibleTaskCount: 1 })
  assert.deepEqual(ac.agentRetryAvailability(snap, 'bob'), { available: false, reasons: ['no_retryable_tasks'], eligibleTaskCount: 0 })
  const pausedRaw = snapshot({ runtime: { ...snapshot().runtime, status: 'paused' } })
  pausedRaw.members[0].retry = { eligible: false, disabledReasons: [{ code: 'team_not_running', message: 'secret' }], eligibleTaskIds: ['a-failed'] }
  pausedRaw.members[0].stop = { eligible: true, disabledReasons: [] }
  const paused = ac.parseAgentControlSnapshot(pausedRaw)
  assert.equal(ac.agentRetryAvailability(paused, 'alice').available, false)
  assert.ok(ac.agentRetryAvailability(paused, 'alice').reasons.includes('team_not_running'))
  assert.equal(ac.agentStopAvailability(paused, 'alice').available, true, 'stop remains available for a paused team when the host allows it')
  assert.deepEqual(ac.agentMessageAvailability(paused, 'alice', { phase: 'running' }), { available: true, reasons: [] }, 'paused teams still accept direct messages')
  assert.ok(!ac.formatAgentControlReasons(t, ac.agentRetryAvailability(paused, 'alice').reasons).includes('secret'))
  for (const status of ['paused', 'partial', 'resuming', 'running']) {
    assert.equal(ac.agentMessageAvailability(paused, 'alice', { phase: 'running' }).available, true, status)
  }
  const haltedRaw = snapshot({ runtime: { ...snapshot().runtime, status: 'paused', halted: true } })
  haltedRaw.members[0].retry = { eligible: true, disabledReasons: [], eligibleTaskIds: ['a-failed'] }
  const halted = ac.parseAgentControlSnapshot(haltedRaw)
  assert.ok(ac.agentMessageAvailability(halted, 'alice', { phase: 'running' }).reasons.includes('team_halted'))
  assert.equal(ac.agentRetryAvailability(halted, 'alice').available, false, 'halted overlay blocks even a contradictory host retry flag')
  assert.ok(ac.agentRetryAvailability(halted, 'alice').reasons.includes('team_halted'))
  assert.ok(ac.agentMessageAvailability(snap, 'alice', { phase: 'running', halted: true }).reasons.includes('team_halted'), 'parent halt overlay gates a stale snapshot')
  const staged = ac.parseAgentControlSnapshot(snapshot({ phase: 'staged' }))
  for (const code of ac.agentMessageAvailability(staged, 'alice', { phase: 'staged' }).reasons) assert.equal(code, 'team_staged')
  assert.equal(ac.agentMessageAvailability(undefined, 'alice', { phase: 'running' }).available, false)
  assert.ok(ac.agentMessageAvailability(snap, 'ghost', { phase: 'running' }).reasons.includes('member_missing'))
  const extras = [snapshot().members[0], snapshot().members[1]]
  extras.push({ ...snapshot().members[0], memberName: 'removed', status: 'removed' })
  extras.push({ ...snapshot().members[0], memberName: 'stopping', stopping: true, stop: { eligible: true, disabledReasons: [] }, retry: { eligible: false, disabledReasons: [{ code: 'member_stopping' }], eligibleTaskIds: [] } })
  const mixed = ac.parseAgentControlSnapshot(snapshot({ members: extras }))
  assert.ok(ac.agentMessageAvailability(mixed, 'removed', { phase: 'running' }).reasons.includes('member_removed'))
  assert.ok(ac.agentMessageAvailability(mixed, 'stopping', { phase: 'running' }).reasons.includes('member_stopping'))
  assert.equal(ac.agentStopAvailability(mixed, 'stopping').available, true, 'a stopping member can still finish its host-approved stop')
  assert.equal(ac.agentRetryAvailability(mixed, 'stopping').available, false)
  assert.ok(ac.agentRetryAvailability(mixed, 'stopping').reasons.includes('member_stopping'))
})

test('English and Chinese copy pluralizes member impact, honest delivery and retry outcomes', () => {
  assert.match(ac.formatAgentStopDescription(t, { name: 'alice', tasks: 0, working: true }), /interrupts the working turn and cancels 0 unfinished tasks\./)
  assert.match(ac.formatAgentStopDescription(t, { name: 'alice', tasks: 1, working: false }), /cancels 1 unfinished task\. Other agents and completed results are kept\./)
  assert.match(ac.formatAgentStopDescription(t, { name: 'alice', tasks: 2, working: true }), /interrupts the working turn and cancels 2 unfinished tasks\./)
  assert.ok(!ac.formatAgentStopDescription(t, { name: 'alice', tasks: 1, working: true }).includes('tasks'))
  assert.ok(!ac.formatAgentStopDescription(t, { name: 'alice', tasks: 0, working: false }).includes('interrupts'))
  const zhIdle = ac.formatAgentStopDescription(tz, { name: 'alice', tasks: 1, working: false })
  assert.match(zhIdle, /alice 当前未在运行/)
  assert.match(zhIdle, /取消 1 项未完成任务/)
  assert.ok(!zhIdle.includes('中断'))
  assert.match(ac.formatAgentStopDescription(tz, { name: 'alice', tasks: 2, working: true }), /中断其当前工作并取消 2 项未完成任务/)
  const delivered = { messageId: 'm', delivered: true, selectiveWake: false, deliveryState: 'delivered', replayed: false }
  const queued = { ...delivered, delivered: false, selectiveWake: true, deliveryState: 'queued' }
  assert.equal(ac.formatAgentMessageResult(t, delivered, 'alice'), 'Message delivered to alice.')
  assert.equal(ac.formatAgentMessageResult(t, queued, 'alice'), 'Message queued safely for alice; delivery is pending. This agent was selectively woken.')
  assert.ok(!ac.formatAgentMessageResult(t, queued, 'alice').includes('delivered'))
  assert.ok(!ac.formatAgentMessageResult(tz, queued, 'alice').includes('已送达'))
  assert.match(ac.formatAgentMessageResult(tz, queued, 'alice'), /alice 安全排队，等待投递/)
  assert.match(ac.formatAgentMessageResult(tz, queued, 'alice'), /选择性唤醒/)
  const replayedMsg = ac.formatAgentMessageResult(t, { ...queued, replayed: true }, 'alice')
  assert.match(replayedMsg, /nothing was sent twice/)
  const baseStop = { teamId: 'alpha', memberName: 'alice', replayed: false, cancelledTasks: [], cancelledCount: 0, discardedCount: 0, interrupted: false, notified: false, runtime: { status: 'running', revision: 1, epoch: 1 } }
  assert.match(ac.formatAgentStopResult(t, baseStop, 'alice'), /Stop request applied for alice; no tasks were cancelled\. No live turn was interrupted\. No stop notice was sent\./)
  const one = ac.formatAgentStopResult(t, { ...baseStop, cancelledTasks: [{ taskId: 't', subject: 'T', previousStatus: 'in_progress' }], cancelledCount: 1, discardedCount: 1, interrupted: true, notified: true, replayed: true }, 'alice')
  assert.match(one, /cancelled 1 unfinished task\. The live turn was interrupted\. A stop notice was sent\. Discarded 1 unread message\. This is a replay/)
  assert.ok(!one.includes('tasks.') && !one.includes('messages.'))
  const many = ac.formatAgentStopResult(t, { ...baseStop, cancelledTasks: [{}, {}], cancelledCount: 2, discardedCount: 2 }, 'alice')
  assert.match(many, /cancelled 2 unfinished tasks\. No live turn was interrupted\. No stop notice was sent\. Discarded 2 unread messages\./)
  const zhMany = ac.formatAgentStopResult(tz, { ...baseStop, cancelledTasks: [{}, {}], cancelledCount: 2, discardedCount: 2, interrupted: true, notified: true }, 'alice')
  assert.match(zhMany, /取消 2 项未完成任务。\s*已中断实时运行。\s*已发送停用通知。\s*已丢弃 2 条未读消息。/)
  const task = { taskId: 't', subject: 'T', previousStatus: 'failed', status: 'in_progress', assignee: 'alice', previousAttempt: 1, attempt: 2, started: true }
  const baseRetry = { teamId: 'alpha', memberName: 'alice', replayed: false, retried: [], skipped: 0, startedCount: 0 }
  const partial = ac.formatAgentRetryResult(t, { ...baseRetry, retried: [task, { ...task, taskId: 't2', started: false }], startedCount: 1, skipped: 1 }, 'alice')
  assert.equal(partial, 'Requeued 2 tasks for alice. 1 started immediately. 1 task is queued and waiting for the scheduler. 1 task was not reset.')
  const zhPartialRetry = ac.formatAgentRetryResult(tz, { ...baseRetry, retried: [task], startedCount: 1, skipped: 1, replayed: true }, 'alice')
  assert.ok(zhPartialRetry.startsWith('已为 alice \u91cd\u65b0\u6392\u961f 1 \u9879\u4efb\u52a1\u3002') && zhPartialRetry.includes('\u5df2\u7acb\u5373\u542f\u52a8') && zhPartialRetry.includes('\u672a\u91cd\u7f6e') && zhPartialRetry.includes('\u540c\u4e00\u91cd\u8bd5\u8bf7\u6c42\u7684\u56de\u653e'))
  assert.equal(ac.formatAgentRetryResult(t, { ...baseRetry, retried: [task], startedCount: 0 }, 'alice'), 'Requeued 1 task for alice. 1 task is queued and waiting for the scheduler.')
  const interrupt = new ac.AgentControlRequestError('interrupt_failed', 409, 2)
  assert.match(ac.formatAgentControlError(t, interrupt), /2 tasks were cancelled, but the live turn could not be interrupted/)
  assert.match(ac.formatAgentControlError(tz, interrupt), /已取消 2 项任务/)
  assert.match(ac.formatAgentControlError(t, new ac.AgentControlRequestError('network')), /may have taken effect/)
  const keys = Object.keys(en).filter(key => key.startsWith('agent.control.'))
  assert.equal(keys.length, 95)
  for (const key of keys) { assert.equal(typeof zh[key], 'string'); assert.ok(zh[key].length > 0) }
  const known = ['invalid_request', 'invalid_request_id', 'invalid_member', 'team_not_found', 'team_staged', 'team_halted', 'team_not_running', 'member_not_found', 'member_stopping', 'member_removed', 'no_retryable_tasks', 'idempotency_conflict', 'interrupt_failed', 'receipt_corrupt', 'internal_error', 'network', 'invalid_response', 'http_error']
  for (const code of known) {
    const error = new ac.AgentControlRequestError(code, 409)
    const text = ac.formatAgentControlError(t, error)
    assert.ok(text.length > 0 && !text.includes('agent.control.error') && !text.includes('{'))
    assert.ok(ac.formatAgentControlError(tz, error).length > 0)
  }
})

test('AgentControls SSR is honest, labelled and scoped to the selected member', () => {
  const html = renderAgent()
  assert.match(html, /data-agent-controls="true"/)
  assert.match(html, /data-agent-name="alice"/)
  assert.match(html, /data-agent-controls-state="ready"/)
  assert.match(html, /data-agent-live-state="working"/)
  assert.match(html, /data-agent-message-input="true"/)
  assert.ok(html.includes('Message alice'))
  assert.ok(html.includes('Send message'))
  assert.ok(html.includes('Stop agent…'))
  assert.ok(html.includes('Retry agent'))
  assert.ok(html.includes('1 failed or cancelled task is eligible for retry.'))
  const server = controller({ snapshot: ac.parseAgentControlSnapshot(snapshot({ members: [snapshot().members[1]], tasks: [snapshot().tasks[0]] })) })
  const bob = renderToStaticMarkup(React.createElement(AgentControls, { team: team(), memberName: 'bob', controller: server, t }))
  assert.match(bob, /data-agent-control="stop"[^>]*disabled=""/)
  assert.match(bob, /data-agent-control="retry"[^>]*disabled=""/)
  assert.ok(bob.includes('No pending, claimed or in-progress tasks'))
  assert.ok(bob.includes('No failed or cancelled tasks'))
  assert.ok(!bob.includes('data-agent-message-error'))
  const halted = renderAgent(controller({ snapshot: ac.parseAgentControlSnapshot(snapshot({ runtime: { ...snapshot().runtime, halted: true } })) }))
  assert.match(halted, /data-agent-control="send"[^>]*disabled=""/)
  assert.match(halted, /data-agent-control="stop"[^>]*disabled=""/)
  assert.match(halted, /data-agent-control="retry"[^>]*disabled=""/)
  assert.ok(halted.includes('The team is stopped. Resume it before managing this agent.'))
  const loading = renderAgent(controller({ snapshot: undefined }))
  assert.match(loading, /data-agent-controls-state="loading"/)
  assert.ok(loading.includes('Loading this agent’s latest control state.'))
  for (const id of ['send', 'stop', 'retry']) assert.match(loading, new RegExp('data-agent-control="' + id + '"[^>]*disabled=""'))
  const failedLoad = renderAgent(controller({ snapshot: undefined, loadError: new ac.AgentControlRequestError('network') }))
  assert.match(failedLoad, /data-agent-controls-state="loading"/)
  assert.match(failedLoad, /data-agent-refresh-error="network"/)
  assert.ok(failedLoad.includes('Could not load this agent’s controls.'))
  assert.ok(failedLoad.includes('data-agent-controls-retry-load="true"'))
  const stale = renderAgent(controller({ loadError: new ac.AgentControlRequestError('internal_error') }))
  assert.match(stale, /data-agent-controls-state="stale"/)
  assert.ok(stale.includes('Could not refresh the latest state.'))
})

test('AgentControls shows pending, safe errors and truthful feedback without optimistic success', () => {
  const pendingMsg = renderAgent(controller({ pending: 'message', text: 'Check the flaky test', error: undefined, feedback: undefined }))
  assert.match(pendingMsg, /data-agent-pending="message"/)
  assert.ok(pendingMsg.includes('Sending…') && !pendingMsg.includes('Send message'))
  assert.match(pendingMsg, /data-agent-message-pending="true"/)
  assert.match(pendingMsg, /data-agent-message-input="true"[^>]*disabled=""/)
  assert.ok(!pendingMsg.includes('data-agent-message-feedback'))
  assert.ok(!pendingMsg.includes('Message delivered'))
  const messageError = renderAgent(controller({ text: 'Check the flaky test', error: { action: 'message', error: new ac.AgentControlRequestError('network') } }))
  assert.match(messageError, /data-agent-message-error="network"/)
  assert.ok(messageError.includes('no confirmation from the server was received.'))
  assert.ok(messageError.includes('Sending again reuses the same request ID'))
  assert.ok(!messageError.includes('Message delivered') && !messageError.includes('data-agent-message-feedback'))
  assert.ok(messageError.includes('Check the flaky test'))
  const queuedFeedback = renderAgent(controller({ text: '', feedback: { action: 'message', result: { messageId: 'm', delivered: false, selectiveWake: true, deliveryState: 'queued', replayed: false }, name: 'alice' } }))
  assert.match(queuedFeedback, /data-agent-message-feedback="queued"/)
  assert.ok(queuedFeedback.includes('queued safely for alice; delivery is pending.'))
  assert.ok(queuedFeedback.includes('selectively woken'))
  assert.ok(!queuedFeedback.includes('Message delivered'))
  const deliveredFeedback = renderAgent(controller({ feedback: { action: 'message', result: { messageId: 'm', delivered: true, selectiveWake: false, deliveryState: 'delivered', replayed: true }, name: 'alice' } }))
  assert.match(deliveredFeedback, /data-agent-message-feedback="delivered"/)
  assert.equal(deliveredFeedback.includes('Message delivered to alice.'), true)
  assert.equal(deliveredFeedback.includes('nothing was sent twice'), true)
  const retryPending = renderAgent(controller({ pending: 'retry' }))
  assert.ok(retryPending.includes('Retrying…') && retryPending.includes('data-agent-retry-pending="true"'))
  assert.ok(!retryPending.includes('data-agent-retry-feedback'))
  assert.match(retryPending, /data-agent-control="retry"[^>]*disabled=""/)
  assert.match(retryPending, /data-agent-control="stop"[^>]*disabled=""/)
  const retryError = renderAgent(controller({ error: { action: 'retry', error: new ac.AgentControlRequestError('idempotency_conflict') } }))
  assert.match(retryError, /data-agent-retry-error="idempotency_conflict"/)
  assert.ok(retryError.includes('already used for a different action or content'))
  const task = { taskId: 't', subject: 'T', previousStatus: 'failed', status: 'pending', assignee: 'alice', previousAttempt: 1, attempt: 2, started: false }
  const retryFeedback = renderAgent(controller({ feedback: { action: 'retry', result: { teamId: 'alpha', memberName: 'alice', replayed: false, retried: [task], skipped: 0, startedCount: 0 }, name: 'alice' } }))
  assert.match(retryFeedback, /data-agent-retry-feedback="true"/)
  assert.ok(retryFeedback.includes('requeued' ) === false && retryFeedback.includes('Requeued 1 task for alice. 1 task is queued and waiting for the scheduler.'))
  assert.ok(!retryFeedback.includes('started immediately'))
  const partialInterrupt = renderAgent(controller({ stopOpen: true, error: { action: 'stop', error: new ac.AgentControlRequestError('interrupt_failed', 409, 2) } }))
  assert.match(partialInterrupt, /role="dialog"/)
  assert.match(partialInterrupt, /data-agent-stop-error="interrupt_failed"/)
  assert.ok(partialInterrupt.includes('2 tasks were cancelled, but the live turn could not be interrupted.'))
  assert.ok(partialInterrupt.includes('Confirm the same stop again to finish cleanup'))
  assert.ok(partialInterrupt.includes('Confirm again to finish the same stop request. Tasks are not cancelled twice.'))
  const rejectedStop = renderAgent(controller({ stopOpen: true, error: { action: 'stop', error: new ac.AgentControlRequestError('team_halted', 409) } }))
  assert.ok(rejectedStop.includes('The team is stopped. Resume it first.'))
  assert.ok(!rejectedStop.includes('Tasks are not cancelled twice'))
})

test('stop confirmation names only the selected agent impact and keeps completed or other members out', () => {
  const html = renderAgent(controller({ stopOpen: true }))
  assert.match(html, /role="dialog" aria-modal="true" aria-label="Stop alice\?"/)
  assert.ok(html.includes('alice is working. Stop only this agent? This interrupts the working turn and cancels 3 unfinished tasks. Other agents and completed results are kept.'))
  assert.match(html, /data-agent-stop-tasks="true"/)
  for (const id of ['a-pending', 'a-claimed', 'a-progress']) assert.ok(html.includes(id))
  for (const id of ['a-complete', 'a-failed', 'a-cancelled', 'b-pending']) assert.ok(!html.includes(id), `dialog leaked ${id}`)
  assert.ok(!html.includes('Bob pending') && !html.includes('Completed task') && !html.includes('Failed task'))
  assert.ok(html.includes('The team stays in its current state. Other agents and completed results are untouched.'))
  assert.match(html, /data-agent-stop-confirm="true"/)
  assert.match(html, /data-agent-stop-cancel="true"/)
  const idleSnap = ac.parseAgentControlSnapshot(snapshot({ members: [{ ...snapshot().members[0], liveStatus: 'idle', status: 'idle' }, snapshot().members[1]] }))
  const idle = renderToStaticMarkup(React.createElement(AgentStopConfirm, { open: true, snapshot: idleSnap, memberName: 'alice', pending: false, onCancel() {}, onConfirm() {}, t }))
  assert.ok(idle.includes('alice is not working right now. Stop only this agent? This cancels 3 unfinished tasks.'))
  assert.ok(!idle.includes('interrupts the working turn'))
  assert.match(idle, /data-agent-stop-confirm="true"/)
  const one = ac.parseAgentControlSnapshot(snapshot({ members: [{ ...snapshot().members[0], liveStatus: 'idle' }, snapshot().members[1]], tasks: [snapshot().tasks[0], snapshot().tasks[3], snapshot().tasks[6]] }))
  const single = renderToStaticMarkup(React.createElement(AgentStopConfirm, { open: true, snapshot: one, memberName: 'alice', pending: false, onCancel() {}, onConfirm() {}, t }))
  assert.ok(single.includes('cancels 1 unfinished task. Other agents and completed results are kept.'))
  const zhDialog = renderToStaticMarkup(React.createElement(AgentStopConfirm, { open: true, snapshot: ac.parseAgentControlSnapshot(snapshot()), memberName: 'alice', pending: false, onCancel() {}, onConfirm() {}, t: tz }))
  assert.ok(zhDialog.includes('aria-label="停止 alice？"'))
  assert.ok(zhDialog.includes('alice 正在工作。确认只停止这位成员吗？将中断其当前工作并取消 3 项未完成任务。其他成员与已完成的结果保持不变。'))
  const busy = renderToStaticMarkup(React.createElement(AgentStopConfirm, { open: true, snapshot: ac.parseAgentControlSnapshot(snapshot()), memberName: 'alice', pending: true, onCancel() {}, onConfirm() {}, t }))
  assert.ok(busy.includes('Stopping…'))
  assert.match(busy, /data-agent-stop-cancel="true"[^>]*disabled=""/)
  assert.match(busy, /data-agent-stop-confirm="true"[^>]*disabled=""/)
  assert.equal(renderToStaticMarkup(React.createElement(AgentStopConfirm, { open: false, snapshot: undefined, memberName: 'alice', pending: false, onCancel() {}, onConfirm() {}, t })), '')
})

test('inspector mounts agent controls without rendering a POST and hides them for read-only history', () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('SSR must not fetch') }
  let active
  let historic
  let readOnly
  try {
    active = renderInspector(en, team({ runtimeControl: { status: 'paused', revision: 5, epoch: 2 } }))
    historic = renderInspector(en, team(), { historic: true })
    readOnly = renderInspector(en, team(), { readOnly: true })
  } finally { globalThis.fetch = originalFetch }
  assert.equal(calls, 0, 'render performs neither GET nor POST')
  assert.match(active, /data-agent-controls="true"/)
  assert.match(active, /data-agent-controls-state="loading"/)
  assert.ok(active.includes('Message alice') && active.includes('Stop agent…') && active.includes('Retry agent'))
  assert.ok(!active.includes('inspector.steer') && !active.includes('steerForm'))
  assert.match(active, /data-member-controls="alpha"/)
  for (const id of ['pause', 'halt']) assert.ok(active.includes('data-member-control="' + id + '"'))
  for (const html of [historic, readOnly]) {
    assert.ok(!html.includes('data-agent-controls="true"'))
    assert.ok(html.includes('data-member-controls="alpha"'))
  }
  const message = { id: 'm1', from: 'alice', to: 'bob', content: 'Tests are green', ts: 1000 }
  const withMessage = renderInspector(en, team({ messages: [message] }))
  assert.match(withMessage, /data-dir="sent"/)
  assert.ok(withMessage.includes('Tests are green') && withMessage.includes('→ bob'))
  assert.ok(!withMessage.includes('data-msg-delivery'))
})

test('delivery badge keys cover every host delivery state in both locales', () => {
  for (const state of ['queued', 'sending', 'delivered', 'read', 'discarded', 'invalidated']) {
    const key = ac.agentDeliveryLocaleKey(state)
    assert.ok(en[key] && zh[key])
  }
  assert.equal(en[ac.agentDeliveryLocaleKey('queued')], 'Queued · pending delivery')
  assert.equal(zh[ac.agentDeliveryLocaleKey('delivered')], '已送达')
  for (const code of ['team_staged', 'team_halted', 'team_not_running', 'member_removed', 'member_missing', 'member_stopping', 'no_unfinished_work', 'no_retryable_tasks', 'snapshot_loading']) assert.ok(en[ac.agentReasonLocaleKey(code)].length > 0 && zh[ac.agentReasonLocaleKey(code)].length > 0)
})