import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh, formatTeamStopDescription } from '../lib/client/locales.js'

const reactUrl = import.meta.resolve('react')
const primitives = [
  `import React from ${JSON.stringify(reactUrl)}`,
  'export const Modal = (props) => {',
  '  if (props.open === false) return null',
  '  return React.createElement("div", { role: "dialog", "aria-modal": "true", "aria-label": props.title, className: props.className, "data-test-modal": "true" },',
  '    React.createElement("div", { className: props.contentClassName },',
  '      React.createElement("h2", null, props.title),',
  '      props.description ? React.createElement("p", null, props.description) : null,',
  '      props.closeLabel ? React.createElement("button", { type: "button", "aria-label": props.closeLabel, onClick: props.onClose }, "x") : null,',
  '      props.children),',
  '    props.footer ?? null)',
  '}',
  'export const Menu = () => null',
].join('\n')
const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = primitives
    if (context.parentURL?.endsWith('/client/ActivityPanel.js')) {
      if (specifier === './AgentTeamsCard.js') source = 'export const OPEN_PANEL_EVENT = "test-open"'
      if (specifier === './StagingPlanEditor.js') source = `import React from ${JSON.stringify(reactUrl)}; export const StagingPlanEditor = () => null`
    }
    return source === undefined ? next(specifier, context) : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})
const obs = await import('../lib/client/member-observability.js')
const controls = await import('../lib/client/member-controls.js')
const { MemberObservabilityLine } = await import('../lib/client/MemberObservability.js')
const { MemberControls, MemberHaltConfirm } = await import('../lib/client/MemberControls.js')
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
const { TeamSection } = await import('../lib/client/ActivityPanel.js')
hook.deregister()

const { memberLiveStatus, memberRuntimeTiming, memberLatestError, redactSensitiveText } = obs
const { teamControlAvailability, buildTeamControlRequest, postTeamControl, newTeamControlRequestId, countUnfinishedTasks, countWorkingMembers } = controls

const translate = (dict) => (key, values = {}) => {
  assert.ok(key in dict, `missing locale key ${key}`)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en)

const member = (overrides = {}) => ({
  id: 'mem-1', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high',
  status: 'working', activity: 'working', progress: 1, done: 0, total: 1, currentTask: 'Build API', unread: 0,
  telemetry: { stats: { turns: 2, steps: 5, llmMs: 3000, toolMs: 500 } },
  ...overrides,
})
const task = (id, status, state = status, overrides = {}) => ({ id, subject: id, status, state, assignee: 'alice', dependencies: [], depth: 0, updatedAt: 1000, ...overrides })
const team = (overrides = {}) => ({
  workspace: 'demo', teamId: 'alpha', name: 'Alpha', captainSessionId: 'cap-1', phase: 'running',
  members: [member()], tasks: [task('t1', 'in_progress', 'running')], messageCount: 1, captainInbox: [], messages: [],
  runtimeControl: { status: 'running', revision: 3, epoch: 1, resumeEligibleCount: 1 },
  ...overrides,
})
const renderInspector = (currentTeam, currentMember, dict = en, props = {}) => renderToStaticMarkup(React.createElement(MemberInspector, {
  team: currentTeam, member: currentMember, onClose() {}, onNavigate() {}, t: translate(dict), ...props,
}))

test('member live state is derived only from host facts and respects overlays', () => {
  const working = team()
  assert.deepEqual(memberLiveStatus(working, member()), { kind: 'working', tone: 'active', labelKey: 'member.live.working' })
  assert.equal(memberLiveStatus(working, member({ telemetry: { retry: { active: true, attempt: 2, reason: 'rate limited' } } })).kind, 'retrying')
  assert.equal(memberLiveStatus(team({ runtimeControl: { status: 'paused', revision: 2, epoch: 1 } }), member()).kind, 'paused')
  assert.equal(memberLiveStatus(team({ runtimeControl: { status: 'pausing', revision: 2, epoch: 1 } }), member()).kind, 'paused')
  assert.equal(memberLiveStatus(team({ halted: true }), member()).kind, 'halted')
  assert.equal(memberLiveStatus(team({ runtimeControl: { status: 'resuming', revision: 2, epoch: 1 } }), member()).kind, 'resuming')
  assert.equal(memberLiveStatus(working, member({ activity: 'idle', status: 'idle' })).kind, 'idle')
  assert.equal(memberLiveStatus(working, member({ activity: 'unknown', status: 'idle' })).kind, 'unknown')
  assert.equal(memberLiveStatus(working, member({ status: 'removed' })).kind, 'removed')
  assert.equal(memberLiveStatus(team({ phase: 'staged', halted: false, runtimeControl: undefined }), member()).kind, 'staged')
  assert.equal(memberLiveStatus(team({ phase: 'staged' }), member(), true).kind, 'discarded')
  assert.equal(memberLiveStatus(working, member(), true).kind, 'historic')
  assert.equal(memberLiveStatus(team({ halted: true }), member(), true).kind, 'historic', 'archive mode never shows a live halted overlay')
  assert.equal(memberLiveStatus(team({ runtimeControl: { status: 'partial', revision: 4, epoch: 2 } }), member()).kind, 'working')
  for (const key of ['working', 'retrying', 'resuming', 'idle', 'unknown', 'paused', 'halted', 'staged', 'removed', 'historic', 'discarded']) {
    assert.ok(`member.live.${key}` in en)
    assert.ok(`member.live.${key}` in zh)
  }
})

test('member execution timing uses reported LLM and tool milliseconds, never wall-clock uptime', () => {
  assert.deepEqual(memberRuntimeTiming(member()), { llmMs: 3000, toolMs: 500, totalMs: 3500, turns: 2 })
  assert.equal(memberRuntimeTiming({}), undefined)
  assert.equal(memberRuntimeTiming(member({ telemetry: {} })), undefined)
  assert.equal(memberRuntimeTiming(member({ telemetry: { stats: { turns: 1, llmMs: Number.NaN, toolMs: 1 } } })), undefined)
  assert.equal(memberRuntimeTiming(member({ telemetry: { stats: { turns: 1, llmMs: 1, toolMs: Number.POSITIVE_INFINITY } } })), undefined)
  assert.deepEqual(memberRuntimeTiming(member({ telemetry: { stats: { turns: Number.NaN, llmMs: -100, toolMs: 0 } } })), { llmMs: 0, toolMs: 0, totalMs: 0, turns: 0 })
  const html = renderToStaticMarkup(React.createElement(MemberObservabilityLine, { team: team(), member: member(), t }))
  assert.match(html, /data-obs-runtime="3500"/)
  assert.ok(html.includes(t('member.obs.runtime')))
  assert.ok(html.includes('3.5s'))
  assert.ok(!html.includes('uptime'))
})

test('sensitive values are redacted before error text reaches the DOM', () => {
  const secrets = [
    ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature', 'eyJhbGciOiJIUzI1NiJ9'],
    ['provider rejected sk-proj-abcdefghijklmnop1234', 'abcdefghijklmnop'],
    ['github said ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_abcdefghijklmnop'],
    ['aws AKIAABCDEFGHIJKLMNOP failed', 'AKIAABCDEFGHIJKLMNOP'],
    ['slack xoxb-1234567890-abcdef failed', 'xoxb-1234567890'],
    ['url https://alice:hunter2@example.test/path failed', 'hunter2'],
    ['request api_key=super-secret-value failed', 'super-secret-value'],
    ['password: "correct horse battery" failed', 'correct horse battery'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA'],
  ]
  for (const [raw, secret] of secrets) {
    const clean = redactSensitiveText(raw)
    assert.ok(!clean.includes(secret), `secret leaked from ${raw}: ${clean}`)
    assert.ok(clean.length > 0)
    assert.ok(clean.includes('[redacted'), `no redaction marker in ${clean}`)
  }
  assert.equal(redactSensitiveText('  first\n   second\tthird  '), 'first second third')
  const bounded = redactSensitiveText('x'.repeat(500), 40)
  assert.equal(bounded.length, 40)
  assert.ok(bounded.endsWith('…'))
  assert.equal(redactSensitiveText(''), '')

  const failing = team({ runtimeControl: { status: 'running', revision: 3, epoch: 1, memberErrors: { alice: 'control error token=control-secret' } } })
  assert.deepEqual(memberLatestError(failing, member({ lastError: 'last error api_key=last-secret', spawnError: 'spawn api_key=spawn-secret' })), { source: 'last-error', message: 'last error api_key=[redacted]' })
  assert.deepEqual(memberLatestError(failing, member({ spawnError: 'spawn failed Bearer spawn-secret' })), { source: 'spawn-error', message: 'spawn failed Bearer [redacted]' })
  assert.deepEqual(memberLatestError(failing, member({ lastError: '   ', spawnError: '' })), { source: 'control-error', message: 'control error token=[redacted]' })
  assert.equal(memberLatestError(team({ runtimeControl: { status: 'running', revision: 3, epoch: 1 } }), member()), undefined)
})

test('team control availability mirrors host capabilities and disables unavailable actions', () => {
  const running = teamControlAvailability(team())
  assert.equal(running.status, 'running')
  assert.deepEqual(running.pause, { available: true, reasonKey: null })
  assert.deepEqual(running.resume, { available: false, reasonKey: 'member.control.reason.runningResume' })
  assert.deepEqual(running.halt, { available: true, reasonKey: null })

  const paused = teamControlAvailability(team({ runtimeControl: { status: 'paused', revision: 4, epoch: 1 } }))
  assert.deepEqual(paused.pause, { available: false, reasonKey: 'member.control.reason.paused' })
  assert.deepEqual(paused.resume, { available: true, reasonKey: null })
  assert.deepEqual(paused.halt, { available: false, reasonKey: 'member.control.reason.paused' })

  const pausing = teamControlAvailability(team({ runtimeControl: { status: 'pausing', revision: 4, epoch: 1 } }))
  assert.equal(pausing.pause.reasonKey, 'member.control.reason.pausing')
  assert.equal(pausing.resume.reasonKey, 'member.control.reason.pausing')
  assert.equal(pausing.halt.available, false)

  const resuming = teamControlAvailability(team({ runtimeControl: { status: 'resuming', revision: 4, epoch: 1 } }))
  assert.equal(resuming.pause.reasonKey, 'member.control.reason.resuming')
  assert.equal(resuming.resume.reasonKey, 'member.control.reason.resuming')
  assert.equal(resuming.halt.available, true)

  const partial = teamControlAvailability(team({ runtimeControl: { status: 'partial', revision: 4, epoch: 2 } }))
  assert.equal(partial.pause.available, true)
  assert.equal(partial.resume.available, true)
  assert.equal(partial.halt.available, true)

  const halted = teamControlAvailability(team({ halted: true }))
  assert.deepEqual(halted.pause, { available: false, reasonKey: 'member.control.reason.stopped' })
  assert.equal(halted.resume.available, true)
  assert.deepEqual(halted.halt, { available: false, reasonKey: 'member.control.reason.stopped' })

  const staged = teamControlAvailability(team({ phase: 'staged', runtimeControl: undefined }))
  assert.equal(staged.pause.reasonKey, 'member.control.reason.staged')
  assert.equal(staged.resume.reasonKey, 'member.control.reason.staged')
  assert.equal(staged.halt.reasonKey, 'member.control.reason.staged')
  assert.equal(teamControlAvailability(team(), { historic: true }).pause.reasonKey, 'member.control.reason.historic')
  assert.equal(teamControlAvailability(team({ halted: true }), { readOnly: true }).resume.reasonKey, 'member.control.reason.readOnly')

  const idle = team({ members: [member({ activity: 'idle', status: 'idle' })], tasks: [task('t1', 'completed')] })
  assert.equal(teamControlAvailability(idle).halt.reasonKey, 'member.control.reason.noActiveWork')
  assert.equal(teamControlAvailability(idle).pause.available, true)
  for (const key of ['readOnly', 'historic', 'staged', 'stopped', 'paused', 'pausing', 'resuming', 'runningPause', 'runningResume', 'noActiveWork']) {
    assert.ok(`member.control.reason.${key}` in en)
    assert.ok(`member.control.reason.${key}` in zh)
  }
})

test('control requests use only existing host routes and exact payloads', () => {
  const running = team()
  assert.deepEqual(buildTeamControlRequest('pause', running), {
    url: '/plugins/dsh-agent-teams/pause',
    body: { sessionId: 'cap-1', teamId: 'alpha', expectedRevision: 3 },
  })
  assert.deepEqual(buildTeamControlRequest('halt', running), {
    url: '/plugins/dsh-agent-teams/halt', body: { sessionId: 'cap-1', teamId: 'alpha' },
  })
  const paused = team({ runtimeControl: { status: 'paused', revision: 5, epoch: 2 } })
  assert.deepEqual(buildTeamControlRequest('resume', paused, { requestId: ' req-1 ' }), {
    url: '/plugins/dsh-agent-teams/resume',
    body: { sessionId: 'cap-1', teamId: 'alpha', expectedRevision: 5, requestId: 'req-1' },
  })
  assert.equal(buildTeamControlRequest('resume', { ...paused, runtimeControl: undefined, halted: true }, { requestId: 'r' }).body.expectedRevision, 0)
  assert.throws(() => buildTeamControlRequest('resume', paused), /requestId/)
  assert.throws(() => buildTeamControlRequest('resume', paused, { requestId: '   ' }), /requestId/)
  assert.throws(() => buildTeamControlRequest('pause', paused), /not available/)
  assert.throws(() => buildTeamControlRequest('halt', running, { readOnly: true }), /not available/)
  assert.throws(() => buildTeamControlRequest('resume', team()), /not available/)
  const one = newTeamControlRequestId()
  const two = newTeamControlRequestId()
  assert.ok(one.length >= 8 && two.length >= 8 && one !== two)
  assert.ok(!JSON.stringify(buildTeamControlRequest('pause', running)).includes('member'))
})

test('posting a control parses host JSON, redacts failures, and never calls unsupported actions', async () => {
  const calls = []
  const okFetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ ok: true, revision: 4 }) }
  }
  const running = team()
  assert.deepEqual(await postTeamControl('pause', running, { fetchImpl: okFetch }), { ok: true, revision: 4 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/pause')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'cap-1', teamId: 'alpha', expectedRevision: 3 })
  assert.equal((await postTeamControl('resume', team({ runtimeControl: { status: 'paused', revision: 4, epoch: 1 } }), { fetchImpl: okFetch, requestId: 'req-2' })).ok, true)
  assert.deepEqual(JSON.parse(calls[1].init.body), { sessionId: 'cap-1', teamId: 'alpha', expectedRevision: 4, requestId: 'req-2' })
  await assert.rejects(() => postTeamControl('resume', team(), { fetchImpl: okFetch, requestId: 'x' }), /not available/)
  assert.equal(calls.length, 2, 'unavailable action must not hit the network')

  await assert.rejects(() => postTeamControl('pause', running, {
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ error: 'Forbidden token=top-secret-token' }) }),
  }), (error) => !error.message.includes('top-secret-token') && error.message.includes('Forbidden') && error.message.includes('[redacted]'))
  await assert.rejects(() => postTeamControl('pause', running, {
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => { throw new SyntaxError('html') } }),
  }), /HTTP 503/)
  await assert.rejects(() => postTeamControl('halt', running, {
    fetchImpl: async (url) => { throw new Error(`connect failed https://bob:hunter2@example.test${url}`) },
  }), (error) => !error.message.includes('hunter2') && error.message.includes('[redacted]@example.test'))
})

test('impact counts match the stop confirmation numbers', () => {
  const current = team({
    members: [member(), member({ id: 'mem-2', name: 'bob', activity: 'idle', status: 'idle' }), member({ id: 'mem-3', name: 'carol', status: 'removed' })],
    tasks: [task('a', 'pending', 'pending'), task('b', 'claimed', 'claimed'), task('c', 'in_progress', 'running'), task('d', 'completed', 'completed'), task('e', 'failed', 'failed'), task('f', 'cancelled', 'cancelled')],
  })
  assert.equal(countUnfinishedTasks(current), 3)
  assert.equal(countWorkingMembers(current), 1)
})

test('member observability line renders host live state, route, timing and sanitized error', () => {
  for (const dict of [en, zh]) {
    const local = translate(dict)
    const current = member({ lastError: 'upstream timeout Authorization: Bearer topsecret-token-123456' })
    const html = renderToStaticMarkup(React.createElement(MemberObservabilityLine, { team: team(), member: current, t: local }))
    assert.ok(html.includes('data-member-observability="alice"'))
    assert.ok(html.includes('data-obs-live="true"'))
    assert.ok(html.includes('data-live-kind="working"'))
    assert.ok(html.includes('data-tone="active"'))
    assert.ok(html.includes(dict['member.obs.live']))
    assert.ok(html.includes(dict['member.live.working']))
    assert.ok(html.includes('data-obs-route="deepseek-official/deepseek-reasoner"'))
    assert.ok(html.includes('deepseek-official/deepseek-reasoner · high'))
    assert.ok(html.includes('data-obs-runtime="3500"'))
    assert.ok(html.includes(dict['member.obs.runtimeTitle'].replace('{llm}', '3.0s').replace('{tool}', '500ms')))
    assert.ok(html.includes('data-obs-error="true"'))
    assert.ok(html.includes('data-error-source="last-error"'))
    assert.ok(html.includes('upstream timeout'))
    assert.ok(html.includes(redactSensitiveText(current.lastError, 72)))
    assert.ok(html.includes('[redacted]'))
    assert.ok(!html.includes('topsecret-token-123456'))
    const bare = renderToStaticMarkup(React.createElement(MemberObservabilityLine, {
      team: team(), member: member({ activity: 'unknown', status: 'idle', provider: '', model: '', telemetry: undefined }), t: local,
    }))
    assert.ok(bare.includes('data-live-kind="unknown"'))
    assert.ok(!bare.includes('data-obs-route'))
    assert.ok(!bare.includes('data-obs-runtime'))
    assert.ok(!bare.includes('data-obs-error'))
  }
})

test('member inspector shows live state, host timing notes, errors, and team-scoped controls', () => {
  const current = team()
  const html = renderInspector(current, current.members[0])
  assert.match(html, /data-inspector-live="working"/)
  assert.match(html, /data-inspector-timing/)
  assert.ok(html.includes(t('inspector.timingNote')))
  assert.ok(html.includes(t('inspector.timingDetail', { turns: 2, llm: '3.0s', tool: '500ms' })))
  const oneTurn = renderInspector(current, member({ telemetry: { stats: { turns: 1, steps: 2, llmMs: 3000, toolMs: 500 } } }))
  assert.ok(oneTurn.includes('1 turn · LLM 3.0s · tools 500ms'))
  assert.ok(!oneTurn.includes('1 turns'))
  assert.ok(html.includes('data-member-controls="alpha"'))
  assert.ok(html.includes('data-control-status="running"'))
  assert.ok(html.includes(t('member.control.scope')))
  assert.ok(html.includes(t('member.control.scopeNote')))
  assert.match(html, /<button[^>]*data-member-control="pause"[^>]*data-control-available="true"[^>]*>/)
  assert.match(html, /<button[^>]*data-member-control="resume"[^>]*data-control-available="false"[^>]*disabled=""[^>]*title="[^"]+"/)
  assert.match(html, /<button[^>]*data-member-control="halt"[^>]*data-control-available="true"[^>]*>/)
  assert.ok(html.includes(t('member.control.reason.runningResume')))
  assert.ok(!html.includes('data-member-halt-confirm'), 'halt confirmation is closed until requested')

  const retrying = team({ runtimeControl: { status: 'running', revision: 3, epoch: 1, memberErrors: { alice: 'fallback error access_token=control-secret' } } })
  const retryingMember = member({ lastError: 'model call failed api_key=last-secret', telemetry: { stats: { turns: 1, llmMs: 0, toolMs: 0 }, retry: { active: true, attempt: 2, reason: 'rate limited Bearer retry-secret-token' } } })
  const retryHtml = renderInspector(retrying, retryingMember)
  assert.match(retryHtml, /data-inspector-live="retrying"/)
  assert.match(retryHtml, /data-error-source="last-error"/)
  assert.ok(retryHtml.includes('model call failed api_key=[redacted]'))
  assert.ok(retryHtml.includes('rate limited Bearer [redacted]'))
  for (const secret of ['last-secret', 'retry-secret-token', 'control-secret']) assert.ok(!retryHtml.includes(secret))
  assert.ok(retryHtml.includes(t('inspector.retrying', { attempt: 2 })))
  const pausedWithRetry = renderInspector(team({ halted: true }), retryingMember)
  assert.match(pausedWithRetry, /data-inspector-live="halted"/)
  assert.ok(!pausedWithRetry.includes('data-inspector-retry'), 'a stopped team must not claim its model is still auto-retrying')
  assert.ok(!pausedWithRetry.includes(t('inspector.retrying', { attempt: 2 })))
  assert.match(pausedWithRetry, /data-inspector-error/)
  const controlOnly = renderInspector(retrying, member({ lastError: '', spawnError: '' }))
  assert.match(controlOnly, /data-error-source="control-error"/)
  assert.ok(controlOnly.includes('fallback error access_token=[redacted]'))
  assert.ok(!controlOnly.includes('control-secret'))
})

test('paused, partial, archived and read-only inspectors render accurate disabled controls', () => {
  const pausedTeam = team({ runtimeControl: { status: 'paused', revision: 5, epoch: 2, resumeEligibleCount: 2 } })
  const pausedMember = member({ activity: 'idle', status: 'idle' })
  const html = renderInspector(pausedTeam, pausedMember)
  assert.match(html, /data-inspector-live="paused"/)
  assert.match(html, /data-control-status="paused"/)
  assert.match(html, /<button[^>]*data-member-control="pause"[^>]*data-control-available="false"[^>]*disabled=""/)
  assert.match(html, /<button[^>]*data-member-control="resume"[^>]*data-control-available="true"[^>]*>/)
  assert.ok(html.includes(t('member.control.resume', { count: 2 })))
  assert.match(html, /<button[^>]*data-member-control="halt"[^>]*data-control-available="false"[^>]*disabled=""/)

  const partialTeam = team({ runtimeControl: { status: 'partial', revision: 6, epoch: 3, resumeEligibleCount: 2 } })
  const partialHtml = renderInspector(partialTeam, member(), en)
  assert.match(partialHtml, /data-control-status="partial"/)
  assert.ok(partialHtml.includes(t('member.control.retry', { count: 2 })))
  assert.match(partialHtml, /<button[^>]*data-member-control="resume"[^>]*data-control-available="true"[^>]*>/)

  const historicHtml = renderInspector(team({ held: undefined }), member(), en, { historic: true, readOnly: true })
  assert.match(historicHtml, /data-inspector-live="historic"/)
  for (const action of ['pause', 'resume', 'halt']) {
    assert.match(historicHtml, new RegExp(`<button[^>]*data-member-control="${action}"[^>]*data-control-available="false"[^>]*disabled=""`))
  }
  assert.ok(historicHtml.includes(t('member.control.reason.readOnly')))
})

test('halt confirmation names the impact, is busy-safe and displays sanitized failures', () => {
  const current = team({
    members: [member(), member({ id: 'mem-2', name: 'bob', activity: 'idle', status: 'idle' })],
    tasks: [task('a', 'pending', 'pending'), task('b', 'in_progress', 'running'), task('c', 'completed')],
  })
  const closed = renderToStaticMarkup(React.createElement(MemberHaltConfirm, { open: false, team: current, busy: false, error: '', onCancel() {}, onConfirm() {}, t }))
  assert.equal(closed, '')
  const html = renderToStaticMarkup(React.createElement(MemberHaltConfirm, { open: true, team: current, busy: false, error: '', onCancel() {}, onConfirm() {}, t }))
  assert.match(html, /role="dialog"/)
  assert.ok(html.includes(t('team.stopTitle', { team: 'Alpha' })))
  assert.ok(html.includes('This cancels 2 unfinished tasks and stops 1 working member. Completed results are kept.'))
  assert.ok(!html.includes('1 working members'))
  assert.ok(!html.includes('task(s)'))
  assert.match(html, /data-member-halt-cancel="true"/)
  assert.match(html, /data-danger="true"[^>]*data-member-halt-confirm="true"/)
  assert.ok(html.includes(t('team.stopConfirm')))
  const busy = renderToStaticMarkup(React.createElement(MemberHaltConfirm, { open: true, team: current, busy: true, error: 'halt failed api_key=[redacted]', onCancel() {}, onConfirm() {}, t }))
  assert.ok(busy.includes(t('team.stopping')))
  assert.match(busy, /data-member-halt-confirm="true" disabled=""/)
  assert.match(busy, /data-member-halt-error="true"/)
  assert.ok(busy.includes('halt failed api_key=[redacted]'))
})

test('halt confirmation pluralizes each impact count in rendered English and Chinese dialogs', () => {
  const noun = (count, one, other) => `${count} ${count === 1 ? one : other}`
  const expectedEn = (tasks, members) => `This cancels ${noun(tasks, 'unfinished task', 'unfinished tasks')} and stops ${noun(members, 'working member', 'working members')}. Completed results are kept.`
  const expectedZh = (tasks, members) => `将取消 ${tasks} 项未完成任务，并停止 ${members} 名正在工作的成员。已完成的结果会保留。`
  for (const [tasks, members] of [[0, 0], [1, 0], [0, 1], [1, 1], [2, 1], [1, 2], [2, 2], [11, 7]]) {
    assert.equal(formatTeamStopDescription(translate(en), { tasks, members }), expectedEn(tasks, members))
    assert.equal(formatTeamStopDescription(translate(zh), { tasks, members }), expectedZh(tasks, members))
    const current = team({
      members: Array.from({ length: members }, (_, i) => member({ id: `mem-${i}`, name: `m${i}`, activity: 'working', status: 'working' })),
      tasks: Array.from({ length: tasks }, (_, i) => task(`t${i}`, 'pending', 'pending')),
    })
    for (const [dict, expected] of [[en, expectedEn(tasks, members)], [zh, expectedZh(tasks, members)]]) {
      const html = renderToStaticMarkup(React.createElement(MemberHaltConfirm, {
        open: true, team: current, busy: false, error: '', onCancel() {}, onConfirm() {}, t: translate(dict),
      }))
      assert.match(html, /role="dialog"/)
      assert.ok(html.includes(expected), `rendered ${dict === en ? 'en' : 'zh'} confirmation for ${tasks}/${members}: ${expected}`)
      assert.ok(html.includes(dict === en ? 'Completed results are kept.' : '已完成的结果会保留。'))
    }
  }
  const zeroOne = formatTeamStopDescription(translate(en), { tasks: 0, members: 1 })
  assert.ok(zeroOne.includes('0 unfinished tasks') && zeroOne.includes('1 working member') && !zeroOne.includes('1 working members'))
})

test('member controls render with host modal wiring for every locale', () => {
  const current = team()
  for (const dict of [en, zh]) {
    const local = translate(dict)
    const html = renderToStaticMarkup(React.createElement(MemberControls, { team: current, onRefresh() {}, t: local }))
    assert.ok(html.includes(dict['member.control.title']))
    assert.ok(html.includes(dict['member.control.scope']))
    assert.ok(html.includes(dict['member.control.pause']))
    assert.ok(html.includes(dict['member.control.halt']))
    assert.ok(html.includes(dict['member.control.scopeNote']))
  }
})

test('delegation list rows include compact per-member observability without changing the model badge', () => {
  const current = team({ members: [member({ lastError: 'timeout api_key=list-secret' })] })
  const html = renderToStaticMarkup(React.createElement(TeamSection, {
    team: current, workspace: true, onNavigate() {}, t,
  }))
  assert.ok(html.includes('data-member-observability="alice"'))
  assert.ok(html.includes('data-obs-live="true"'))
  assert.ok(html.includes('data-live-kind="working"'))
  assert.ok(html.includes('data-obs-route="deepseek-official/deepseek-reasoner"'))
  assert.ok(html.includes('data-obs-runtime="3500"'))
  assert.ok(html.includes('data-obs-error="true"'))
  assert.ok(html.includes('timeout api_key=[redacted]'))
  assert.ok(!html.includes('list-secret'))
  assert.ok(html.includes('data-member-model="deepseek-official/deepseek-reasoner"'))
  const rowStart = html.indexOf('class="memberLine"')
  const rowEnd = html.indexOf('class="memberStatusLine"')
  const badges = html.slice(rowStart, rowEnd)
  assert.ok(badges.indexOf('class="memberRole"') < badges.indexOf('class="memberModel"'))
  assert.ok(badges.indexOf('class="memberModel"') < badges.indexOf('class="memberState"'))
  assert.ok(html.includes('data-member-inspect-toggle="alice"'))
})