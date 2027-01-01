import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.module.css')) return { url: 'data:text/javascript,' + encodeURIComponent('export default new Proxy({}, { get: (_, key) => key })'), shortCircuit: true }
    return next(specifier, context)
  },
})
const api = await import('../lib/client/supervision-api.js')
const model = await import('../lib/client/supervision-model.js')
const locales = await import('../lib/client/supervision-locales.js')
const { SupervisionPanel } = await import('../lib/client/SupervisionPanel.js')
const { SupervisionGraph } = await import('../lib/client/SupervisionGraph.js')
const { DashboardApiError } = await import('../lib/client/dashboard-api.js')
hook.deregister()
const SESSION = 'sess-supervision'
const TEAM = 'team-a'
const source = (name) => readFileSync(new URL('../src/client/' + name, import.meta.url), 'utf8')
const tr = locales.supervisionTranslator('vi')
function fake(effect) {
  const calls = []
  const fetchImpl = async (url, init = {}) => { calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body), init }); return effect(String(url), init, calls.length) }
  return { calls, fetchImpl }
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const snapshot = () => ({ ok: true, teamId: TEAM, revision: 7, updatedAt: 1770000000000, phase: 'running', halted: false, members: [{ id: 'm1', name: 'captain', role: 'captain', paused: false }, { id: 'm2', name: 'Minh', role: 'backend-dev', provider: 'deepseek', model: 'deepseek-chat', paused: false, status: 'idle' }, { id: 'm3', name: 'Chi', paused: true, pausedAt: 1769999900000, pauseReason: 'review' }, { id: 'm4', name: 'Old', paused: false, status: 'removed' }], pausedMembers: ['Chi'], tasks: [{ id: 't1', subject: 'Build API', status: 'completed', assignee: 'Minh', dependencies: [], verdict: 'pass', requiresReview: true, priority: 'normal', output: 'done', humanReview: { required: true, state: 'pending' } }, { id: 't2', subject: 'Review UI', status: 'pending', dependencies: ['t1'], priority: 'high', requiresReview: true }, { id: 't3', subject: 'Release', status: 'pending', dependencies: ['t2'], priority: 'urgent' }], readiness: {}, audit: [] })

test('supervision dictionaries: tri-lingual coverage, identical placeholders and every literal key wired', () => {
  const rows = [...source('supervision-locales.ts').matchAll(/^\s*\["([^"]+)","((?:[^"\\]|\\.)*)","((?:[^"\\]|\\.)*)","((?:[^"\\]|\\.)*)"\]/gm)]
  assert.ok(rows.length >= 300, 'expected broad supervision dictionary, got ' + rows.length)
  const keys = new Set()
  const ph = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
  for (const row of rows) {
    assert.ok(!keys.has(row[1]), 'duplicate key ' + row[1]); keys.add(row[1])
    for (const value of row.slice(2)) assert.ok(value.trim().length > 0, row[1] + ' must be translated in every language')
    assert.equal(ph(row[2]), ph(row[3]), row[1] + ' vi/en placeholders')
    assert.equal(ph(row[2]), ph(row[4]), row[1] + ' vi/zh placeholders')
  }
  for (const name of ['SupervisionPanel.tsx', 'SupervisionGraph.tsx']) {
    for (const match of source(name).matchAll(/\btr\(\s*'([^']+)'(?!\s*\+)/g)) assert.ok(locales.supervisionHasMessage(match[1]), name + ' references missing key ' + match[1])
  }
  for (const prefix of ['sup.review.', 'sup.state.', 'sup.priority.', 'sup.member.status.', 'sup.phase.']) {
    const enums = prefix === 'sup.review.' ? ['pending', 'accepted', 'rework_requested', 'none'] : prefix === 'sup.state.' ? ['open', 'blocked', 'claimed', 'running', 'completed', 'failed', 'cancelled', 'unknown'] : prefix === 'sup.priority.' ? ['low', 'normal', 'high', 'urgent'] : prefix === 'sup.member.status.' ? ['working', 'idle', 'removed', 'paused', 'stopping', 'unknown'] : ['staged', 'running']
    for (const value of enums) assert.ok(locales.supervisionHasMessage(prefix + value), prefix + value + ' must be localized')
  }
  for (const code of ['invalid_request', 'invalid_body', 'invalid_revision', 'supervision_revision_conflict', 'idempotency_conflict', 'receipt_corrupt', 'member_not_found', 'team_not_found', 'team_staged', 'invalid_assignee', 'member_paused', 'member_stopping', 'team_halted', 'task_dependency_unknown', 'task_validation_failed', 'task_cycle', 'task_not_found', 'task_immutable', 'task_active', 'task_reassigning', 'task_dependency_invalid', 'task_in_use', 'member_busy', 'task_handoff_conflict', 'task_not_completed', 'quality_verdict_not_pass', 'member_pause_incomplete', 'member_reassign_incomplete', 'supervision_error', 'network_error', 'unavailable', 'unauthorized', 'forbidden', 'internal_error', 'unknown']) assert.ok(locales.supervisionHasMessage('sup.error.' + code), 'missing backend error mapping ' + code)
  assert.equal(locales.supervisionMessage('en-US', 'sup.revision', { revision: 4 }), 'Supervision revision 4')
  assert.equal(locales.supervisionMessage('zh-CN', 'sup.revision', { revision: 4 }), '监督版本 4')
  assert.equal(locales.supervisionMessage('fr', 'sup.revision', { revision: 4 }), 'Phiên bản giám sát 4')
})

test('supervision API: state GET and all 11 action POST bodies carry session, team, action and fields', async () => {
  const f = fake(() => json(snapshot()))
  await api.fetchSupervisionState(SESSION, TEAM, { fetchImpl: f.fetchImpl })
  assert.equal(f.calls[0].method, 'GET')
  assert.equal(f.calls[0].url, '/plugins/dsh-agent-teams/supervision/state?sessionId=sess-supervision&teamId=team-a')
  assert.equal(f.calls[0].init.credentials, 'same-origin')
  assert.equal(f.calls[0].init.headers.accept, 'application/json')
  const bodies = [
    ['pause_member', { expectedRevision: 7, memberName: 'Minh', reason: 'inspect' }], ['resume_member', { expectedRevision: 7, memberName: 'Chi' }], ['message_member', { memberName: 'captain', content: 'focus on tests' }], ['add_task', { expectedRevision: 7, subject: 'Test', dependencies: ['t2'], priority: 'high', requiresReview: true }], ['edit_task', { expectedRevision: 7, taskId: 't2', priority: 'low' }], ['delete_task', { expectedRevision: 7, taskId: 't3' }], ['reassign_task', { expectedRevision: 7, taskId: 't2', assignee: 'Minh' }], ['revoke_task', { expectedRevision: 7, taskId: 't2' }], ['accept_task', { expectedRevision: 7, taskId: 't1', note: 'checked' }], ['request_rework', { expectedRevision: 7, taskId: 't1', note: 'redo tests' }], ['edit_task_result', { expectedRevision: 7, taskId: 't1', output: 'corrected', note: 'typo' }],
  ]
  for (const [action, fields] of bodies) { const result = await api.runSupervisionAction(SESSION, TEAM, action, { ...fields, requestId: 'req-1' }, { fetchImpl: f.fetchImpl }); assert.equal(result.ok, true) }
  const posts = f.calls.slice(1)
  assert.equal(posts.length, 11)
  for (let i = 0; i < posts.length; i++) {
    const call = posts[i]; const [action, fields] = bodies[i]
    assert.equal(call.method, 'POST'); assert.equal(call.url, '/plugins/dsh-agent-teams/supervision/actions'); assert.equal(call.init.credentials, 'same-origin')
    assert.deepEqual(call.body, { ...fields, requestId: 'req-1', sessionId: SESSION, teamId: TEAM, action })
    if (action === 'message_member') assert.equal('expectedRevision' in call.body, false)
  }
})

test('supervision API fails closed locally before any network call for invalid scope, revisions and request ids', async () => {
  const f = fake(() => { throw new Error('must not fetch') })
  for (const bad of [ { session: '', team: TEAM, action: 'message_member', fields: { memberName: 'captain', content: 'x' } }, { session: SESSION, team: '', action: 'pause_member', fields: { expectedRevision: 1, memberName: 'Minh' } }, { session: SESSION, team: '../escape', action: 'pause_member', fields: { expectedRevision: 1, memberName: 'Minh' } }, { session: SESSION, team: TEAM, action: 'pause_member', fields: {} }, { session: SESSION, team: TEAM, action: 'accept_task', fields: { expectedRevision: -1, taskId: 't1' } }, { session: SESSION, team: TEAM, action: 'delete_task', fields: { expectedRevision: 1.5, taskId: 't1' } }, { session: SESSION, team: TEAM, action: 'message_member', fields: { memberName: 'captain', content: 'x', requestId: 'bad id with spaces' } } ]) {
    await assert.rejects(api.runSupervisionAction(bad.session, bad.team, bad.action, bad.fields, { fetchImpl: f.fetchImpl }), (error) => error instanceof DashboardApiError && error.status === 400)
  }
  await assert.rejects(api.fetchSupervisionState('', TEAM, { fetchImpl: f.fetchImpl }), (error) => error instanceof DashboardApiError && error.status === 400)
  assert.equal(f.calls.length, 0)
})

test('supervision API surfaces server refusals and transport failures without inventing success', async () => {
  const conflict = fake(() => json({ ok: false, code: 'supervision_revision_conflict', error: 'Stale revision' }, 409))
  await assert.rejects(api.runSupervisionAction(SESSION, TEAM, 'accept_task', { expectedRevision: 2, taskId: 't1' }, { fetchImpl: conflict.fetchImpl }), (error) => error instanceof DashboardApiError && error.code === 'supervision_revision_conflict' && error.status === 409)
  const network = fake(() => { throw new TypeError('offline') })
  await assert.rejects(api.fetchSupervisionState(SESSION, TEAM, { fetchImpl: network.fetchImpl }), (error) => error instanceof DashboardApiError && error.code === 'network_error' && error.status === 0)
  const info = model.supervisionErrorInfo(new DashboardApiError('member_busy', 409, 'busy'), 'en')
  assert.equal(info.code, 'member_busy'); assert.equal(info.isRevisionConflict, false); assert.equal(info.text, locales.supervisionMessage('en', 'sup.error.member_busy')); assert.notEqual(info.text, 'sup.error.member_busy')
  assert.equal(model.supervisionErrorInfo(new DashboardApiError('supervision_revision_conflict', 409, 'stale'), 'vi').isRevisionConflict, true)
  const unknown = model.supervisionErrorInfo({ code: 'surprise', status: 499 }, 'vi')
  assert.equal(unknown.text, locales.supervisionMessage('vi', 'sup.error.unknown')); assert.equal(unknown.code, 'surprise')
})

test('supervision request ids are stable per action and payload, ignore transport metadata and are retained only for transient failures', () => {
  let seq = 0
  const ids = model.createSupervisionRequestIds(() => 'req-' + (++seq))
  const a = { expectedRevision: 3, taskId: 't1', note: 'ok' }
  const first = ids.requestId('accept_task', a)
  assert.equal(ids.requestId('accept_task', { note: 'ok', taskId: 't1', expectedRevision: 3, requestId: 'ignored' }), first, 'same payload in another key order gets the same request id')
  assert.notEqual(ids.requestId('request_rework', a), first, 'different action gets a new id')
  assert.notEqual(ids.requestId('accept_task', { ...a, note: 'changed' }), first, 'changed payload gets a new id')
  assert.equal(ids.size(), 3)
  ids.clear('accept_task', a)
  assert.notEqual(ids.requestId('accept_task', a), first, 'cleared receipt is forgotten')
  for (const error of [new DashboardApiError('network_error', 0, 'offline'), new DashboardApiError('unavailable', 503, 'retry'), new DashboardApiError('internal_error', 500, 'oops'), new DashboardApiError('supervision_error', 502, 'bad gateway')]) assert.equal(model.shouldRetainRequestId(error), true, error.code)
  for (const error of [new DashboardApiError('supervision_revision_conflict', 409, 'stale'), new DashboardApiError('invalid_request', 400, 'bad'), new DashboardApiError('team_not_found', 404, 'gone'), new Error('other')]) assert.equal(model.shouldRetainRequestId(error), false, String(error.code ?? error.name))
})

test('supervision state normalization, readiness, member availability and review gates are conservative', () => {
  const snap = snapshot()
  const normalized = model.normalizeSnapshot({ ok: true, teamId: TEAM, phase: 'running', members: null, tasks: null, pausedMembers: null, readiness: null, audit: null })
  assert.deepEqual([normalized.revision, normalized.members, normalized.tasks, normalized.pausedMembers, normalized.audit], [0, [], [], [], []])
  assert.equal(model.normalizeTaskState({ id: 'x', subject: 'X', status: 'pending', dependencies: [] }, { x: { ready: true } }), 'open')
  assert.equal(model.normalizeTaskState({ id: 'x', subject: 'X', status: 'pending', dependencies: [] }, { x: { ready: false } }), 'blocked')
  assert.equal(model.normalizeTaskState({ id: 'x', subject: 'X', status: 'pending', dependencies: [] }, {}), 'blocked')
  assert.equal(model.normalizeTaskState({ id: 'x', subject: 'X', status: 'in_progress', dependencies: [] }, {}), 'running')
  assert.equal(model.memberStatusOf(snap, snap.members[0]), 'unknown', 'missing runtime status remains unknown rather than assumed idle')
  assert.equal(model.memberStatusOf(snap, snap.members[1]), 'idle')
  assert.equal(model.memberStatusOf(snap, { ...snap.members[1], status: 'working' }), 'working')
  assert.equal(model.memberStatusOf(snap, { ...snap.members[1], stopping: true }), 'stopping')
  assert.equal(model.memberStatusOf(snap, { ...snap.members[1], status: 'paused' }), 'unknown', 'only the server pause flags produce paused')
  assert.equal(model.memberStatusOf(snap, { ...snap.members[1], status: 'removed' }), 'removed')
  assert.equal(model.memberStatusOf(snap, snap.members[2]), 'paused')
  assert.equal(model.memberStatusOf(snap, snap.members[3]), 'removed')
  const busySnap = { ...snap, tasks: [...snap.tasks, { id: 't4', subject: 'Run', status: 'in_progress', assignee: 'Minh', dependencies: [] }] }
  const assignable = model.assignableMembers(busySnap)
  assert.equal(assignable.some((entry) => entry.name === 'captain'), false, 'captain is never a reassignment target')
  assert.equal(assignable.some((entry) => entry.name === 'Old'), false, 'removed members are not assignable')
  assert.equal(assignable.find((entry) => entry.name === 'Minh').available, false, 'a member running another task is busy')
  assert.equal(model.assignableMembers(busySnap, 't4').find((entry) => entry.name === 'Minh').available, true, 'the task being reassigned does not make its own assignee busy')
  const done = snap.tasks[0]
  assert.equal(model.canAcceptTask(done), true); assert.equal(model.canRequestRework(done), true); assert.equal(model.canEditTaskResult(done), true)
  assert.equal(model.canAcceptTask({ ...done, verdict: 'needs_revision' }), false, 'failed quality verdict blocks human acceptance')
  assert.equal(model.canAcceptTask({ ...done, verdict: 'reject' }), false)
  assert.equal(model.canAcceptTask({ ...done, humanReview: { required: true, state: 'accepted' } }), false); assert.equal(model.canAcceptTask({ ...done, humanReview: { required: true, state: 'rework_requested' } }), true)
  assert.equal(model.canAcceptTask({ ...done, status: 'running' }), false); assert.equal(model.canRequestRework({ ...done, status: 'pending' }), false)
  const pending = snap.tasks[1]; const t2done = { ...done, id: 't2' }
  assert.equal(model.canDeleteTask(snap, { ...pending, id: 't-free', dependencies: [], assignee: undefined }), true, 'unattempted pending task with no dependents is deletable')
  assert.equal(model.canDeleteTask(snap, pending), false, 't3 depends on t2')
  assert.equal(model.canDeleteTask(snap, { ...pending, id: 't-free', dependencies: [], attemptId: 'a1' }), false, 'attempted task cannot be deleted')
  assert.equal(model.canDeleteTask(snap, { ...pending, dependencies: [], reassigning: true }), false)
  assert.equal(model.canEditTaskContent(pending), true); assert.equal(model.canEditTaskContent({ ...pending, reassigning: true }), false)
  assert.equal(model.canEditTaskPriority({ ...done }), true); assert.equal(model.canEditTaskPriority({ ...pending, reassigning: true }), false)
  assert.equal(model.canRevokeTask({ ...pending, assignee: 'Minh' }), true); assert.equal(model.canRevokeTask({ ...pending }), false, 'unassigned pending task has nothing to revoke')
  assert.equal(model.canReassignTask({ ...done, status: 'in_progress' }), true); assert.equal(model.canReassignTask({ ...done, status: 'completed' }), false); assert.equal(model.canReassignTask({ ...pending, reassigning: true }), false)
})

test('live DAG analysis flags critical chain, cycles, missing dependencies and lays out every visible node', () => {
  const snap = snapshot()
  const tasks = model.normalizeSupervisionTasks(snap)
  assert.equal(tasks.length, 3)
  const analysis = model.analyzeSupervisionGraph(snap)
  assert.deepEqual(analysis.criticalPath, ['t2', 't3'])
  assert.deepEqual(analysis.criticalEdges.map((edge) => edge.from + '->' + edge.to).sort(), ['t2->t3'], 'only the unfinished tail belongs to the remaining critical edges')
  const layout = model.computeDagLayout(tasks, tasks, analysis)
  assert.equal(layout.nodes.length, 3); assert.equal(layout.edges.length, 2); assert.ok(layout.width > 230 && layout.height >= 116)
  assert.ok(layout.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y) && node.x >= 0 && node.y >= 0))
  assert.match(layout.edges[0].path, /^M /)
  const filtered = model.computeDagLayout(tasks, [tasks[2]], analysis)
  assert.equal(filtered.nodes.length, 1, 'filters never hide selected node')
  const bad = { ...snap, tasks: [{ id: 'a', subject: 'A', status: 'pending', dependencies: ['b'] }, { id: 'b', subject: 'B', status: 'pending', dependencies: ['a'] }, { id: 'c', subject: 'C', status: 'pending', dependencies: ['ghost'] }] }
  const badAnalysis = model.analyzeSupervisionGraph(bad)
  assert.deepEqual(badAnalysis.cycleIds.sort(), ['a', 'b']); assert.deepEqual(badAnalysis.missingDependencies, ['ghost'])
  const filters = { ...model.EMPTY_SUPERVISION_FILTERS, query: 'release' }
  assert.deepEqual(model.filterSupervisionTasks(tasks, snap, analysis, filters).map((task) => task.id), ['t3'])
  assert.equal(model.filterSupervisionTasks(tasks, snap, analysis, { ...model.EMPTY_SUPERVISION_FILTERS, criticalOnly: true }).length, 2)
  assert.equal(model.hasActiveFilters(filters), true); assert.equal(model.hasActiveFilters(model.EMPTY_SUPERVISION_FILTERS), false)
})

test('outcome messages report only server-confirmed delivery, quiescence and review changes', () => {
  const base = { ok: true, teamId: TEAM, revision: 9, changed: true }
  const outcome = (action, result, lang = 'vi') => model.describedSupervisionOutcome(action, { ...base, action, ...result }, lang, locales.supervisionTranslator(lang))
  assert.equal(outcome('message_member', { memberName: 'Minh', delivered: true, deliveryState: 'delivered', selectiveWake: false }).text, locales.supervisionMessage('vi', 'sup.result.delivered', { name: 'Minh', revision: 9 }))
  const selective = outcome('message_member', { memberName: 'Minh', delivered: true, deliveryState: 'delivered', selectiveWake: true, messageId: 'msg-8' })
  assert.ok(selective.text.includes(locales.supervisionMessage('vi', 'sup.result.selectiveWake'))); assert.equal(selective.detail, 'messageId=msg-8 · revision=9')
  const queued = outcome('message_member', { memberName: 'Chi', delivered: false, deliveryState: 'queued' })
  assert.equal(queued.tone, 'warn'); assert.equal(queued.text, locales.supervisionMessage('vi', 'sup.result.queued', { name: 'Chi', revision: 9 }))
  const pendingPause = outcome('pause_member', { memberName: 'Minh', changed: true, quiescence: 'pending', wakeMembers: [] })
  assert.equal(pendingPause.tone, 'warn'); assert.equal(pendingPause.text, locales.supervisionMessage('vi', 'sup.result.pausePending', { name: 'Minh', revision: 9 }))
  const paused = outcome('pause_member', { memberName: 'Minh', changed: true, quiescence: 'quiescent' })
  assert.equal(paused.tone, 'success'); assert.equal(paused.text, locales.supervisionMessage('vi', 'sup.result.pauseConfirmed', { name: 'Minh', revision: 9 }))
  assert.equal(outcome('resume_member', { memberName: 'Chi', shouldWake: true, wakeMembers: ['Chi'] }).detail, locales.supervisionMessage('vi', 'sup.result.wake', { members: 'Chi' }))
  const already = outcome('accept_task', { taskId: 't1', changed: false })
  assert.equal(already.tone, 'info'); assert.equal(already.text, locales.supervisionMessage('vi', 'sup.accept.already', { taskId: 't1', revision: 9 }))
  const noRework = outcome('request_rework', { taskId: 't1', changed: false })
  assert.equal(noRework.text, locales.supervisionMessage('vi', 'sup.rework.changedFalse', { revision: 9 }))
  assert.equal(outcome('edit_task', { taskId: 't2', fields: ['priority'] }).text, locales.supervisionMessage('vi', 'sup.edit.prioritySuccess', { id: 't2', revision: 9 }))
  assert.equal(outcome('edit_task', { taskId: 't2', fields: ['subject', 'priority'] }).text, locales.supervisionMessage('vi', 'sup.edit.success', { id: 't2', revision: 9 }))
  const pendingReassign = outcome('reassign_task', { taskId: 't2', target: 'An', assignee: 'An', changed: true, quiescence: 'pending' })
  assert.equal(pendingReassign.tone, 'warn'); assert.equal(pendingReassign.text, locales.supervisionMessage('vi', 'sup.reassign.pending', { taskId: 't2', target: 'An', revision: 9 }))
  const legacyAssignee = outcome('reassign_task', { taskId: 't2', assignee: 'Binh', changed: true, quiescence: 'pending' })
  assert.equal(legacyAssignee.text, locales.supervisionMessage('vi', 'sup.reassign.pending', { taskId: 't2', target: 'Binh', revision: 9 }), 'assignee fallback must not interpolate an object')
  const pendingRevoke = outcome('revoke_task', { taskId: 't2', changed: true, quiescence: 'error' })
  assert.equal(pendingRevoke.tone, 'warn'); assert.equal(pendingRevoke.text, locales.supervisionMessage('vi', 'sup.revoke.pending', { taskId: 't2', target: '', revision: 9 }))
  assert.equal(outcome('request_rework', { taskId: 't1', changed: true, wakeMembers: ['Minh'] }).detail, locales.supervisionMessage('vi', 'sup.result.wake', { members: 'Minh' }))
  assert.equal(outcome('edit_task_result', { taskId: 't1', changed: false }).text, locales.supervisionMessage('vi', 'sup.editResult.noChange', { revision: 9 }))
  const retainAfterError = model.shouldCloseDialogAfterError(new DashboardApiError('supervision_revision_conflict', 409, 'stale'))
  assert.equal(retainAfterError, true); assert.equal(model.shouldCloseDialogAfterError(new DashboardApiError('task_cycle', 409, 'cycle')), false)
})

test('supervision panel renders localized streaming shells without browser globals', () => {
  const vi = renderToStaticMarkup(React.createElement(SupervisionPanel, { workspaceSessionId: SESSION, teamId: TEAM, locale: 'vi' }))
  const en = renderToStaticMarkup(React.createElement(SupervisionPanel, { workspaceSessionId: SESSION, teamId: TEAM, locale: 'en' }))
  const zh = renderToStaticMarkup(React.createElement(SupervisionPanel, { workspaceSessionId: SESSION, teamId: TEAM, locale: 'zh' }))
  assert.match(vi, /data-sup-state="(loading|error)"/); assert.ok(vi.includes(locales.supervisionMessage('vi', 'sup.title'))); assert.ok(vi.includes(locales.supervisionMessage('vi', 'sup.loadError.title')))
  assert.ok(en.includes(locales.supervisionMessage('en', 'sup.title'))); assert.ok(zh.includes(locales.supervisionMessage('zh', 'sup.title')))
  assert.notEqual(en, vi)
  for (const lang of ['vi', 'en', 'zh']) {
    const off = renderToStaticMarkup(React.createElement(SupervisionPanel, { teamId: TEAM, locale: lang, lifecycleState: 'archived' }))
    assert.match(off, /data-sup-state="unavailable"/); assert.ok(off.includes(locales.supervisionMessage(lang, 'sup.unavailable.title')))
    assert.ok(!off.includes('data-sup-graph'), 'archived team must not show live controls')
  }
  const staged = renderToStaticMarkup(React.createElement(SupervisionPanel, { workspaceSessionId: SESSION, teamId: TEAM, locale: 'vi', lifecycleState: 'trash' }))
  assert.match(staged, /data-sup-state="unavailable"/)
})

test('supervision UI source contracts: staged actions disabled, accessible modal, CSS classes present and no raw HTML injection', () => {
  const panel = source('SupervisionPanel.tsx'); const graph = source('SupervisionGraph.tsx'); const css = source('Supervision.module.css'); const dash = source('TeamDashboard.tsx')
  assert.ok(panel.includes("role=\"dialog\" aria-modal=\"true\" aria-labelledby={dialogTitleId}")); assert.ok(panel.includes('aria-describedby={fieldId(\'body\')}')); assert.ok(panel.includes('data-sup-dialog={kind}')); assert.ok(panel.includes("event.key === 'Escape'")); assert.ok(panel.includes("event.key !== 'Tab'")); assert.ok(panel.includes('aria-invalid={invalid('))
  assert.equal(panel.includes('dangerouslySetInnerHTML'), false); assert.equal(graph.includes('dangerouslySetInnerHTML'), false)
  assert.ok(graph.includes('disabled={actionsDisabled}') && graph.includes('if (!actionsDisabled) onAddTask(event.currentTarget)'))
  assert.ok(panel.includes('actionsDisabled={!running || busy}') && panel.includes('disabled={refreshing || busy}'))
  assert.ok(panel.includes('shouldRetainRequestId(error)') && panel.includes('shouldCloseDialogAfterError(error)'))
  assert.ok(panel.includes('workspaceSessionId, teamId, locale, lifecycleState = \'live\''))
  assert.ok(panel.includes('const canUse = sessionId !== \'\' && lifecycleState === \'live\''))
  const defined = new Set([...css.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/g)].map((m) => m[1]))
  for (const file of [panel, graph]) for (const match of file.matchAll(/css\.([A-Za-z0-9_]+)/g)) assert.ok(defined.has(match[1]), 'missing CSS class .' + match[1])
  assert.equal(css.includes('composes:'), false, 'no CSS-module composition that a bundler might drop')
  assert.ok(css.includes('position: fixed; inset: 0;') && css.includes('@media (max-width: 640px)') && css.includes('prefers-reduced-motion: reduce'))
  assert.ok(dash.includes("| 'supervise'") && dash.includes("<SupervisionPanel workspaceSessionId={sharedSessionId} teamId={teamId} locale={locale} lifecycleState={lifecycle?.state ?? 'live'} />"))
  assert.ok(dash.includes("key >= '1' && key <= '9') || key === '0'")); assert.ok(dash.includes("TABS[key === '0' ? 9 : Number(key) - 1]"))
})

test('direct supervision keeps stable compose focus, focuses optional revoke/delete reasons, and selects added tasks after refresh', () => {
  const panel = source('SupervisionPanel.tsx')
  // The focus effects must key off the dialog identity, not every draft/recipient change.
  assert.ok(panel.includes("if (dialog.kind === 'compose') dialogKey = 'compose';"))
  assert.ok(panel.includes("else dialogKey = dialog.kind + ':' + (dialog as ConfirmDialog).taskId;"))
  assert.ok(!panel.includes("'compose:' +"))
  const dialogKeyEffects = [...panel.matchAll(/\},\s*\[dialogKey\]\);/g)].length
  assert.ok(dialogKeyEffects >= 2, 'open-focus and close-focus effects both depend only on dialogKey')
  assert.ok(panel.includes("if (dialogError && dialog) dialogErrorRef.current?.focus();"))
  assert.ok(panel.includes("focusOutcomeRef.current = false;") && panel.includes("[data-sup-notice] button"))
  // Revoke/delete share the optional reason field and must autofocus it like reassign.
  const start = panel.indexOf("kind === 'revoke' || kind === 'delete'")
  const revokeReason = panel.slice(start, start + 620)
  assert.ok(revokeReason.includes('<textarea data-autofocus id={fieldId(\'reason\')}'), 'delete/revoke reason autofocus')
  const composeInput = panel.indexOf("data-autofocus id={fieldId('content')}")
  assert.ok(composeInput > 0, 'compose content autofocus')
  // The destination is a controlled select updated in the same dialog identity; changing it must not remount/refocus the draft.
  const recipientInput = panel.indexOf("updateField('recipient', event.target.value)")
  assert.ok(recipientInput > composeInput - 1400 && recipientInput < composeInput, 'recipient select is part of the same compose form')
  assert.ok(panel.includes("onChange={event => updateField('content', event.target.value)}"), 'compose draft stays controlled by updateField')
  const updateFn = panel.indexOf('function updateField')
  assert.ok(updateFn > 0 && panel.slice(updateFn, updateFn + 420).includes('setDialog('), 'field edits only update dialog state')
  // add_task result must be selected only after the refreshed snapshot includes it.
  const blockStart = panel.indexOf('const addedTaskId')
  const blockEnd = panel.indexOf('} catch (error: unknown)', blockStart)
  const submitTail = panel.slice(blockStart, blockEnd)
  assert.ok(blockStart > 0 && blockEnd > blockStart)
  assert.ok(!panel.includes('setSelectedTaskId(result.taskId)'), 'no selection before refresh')
  assert.ok(submitTail.indexOf('await refresh()') > 0 && submitTail.indexOf('setSelectedTaskId(addedTaskId)') > submitTail.indexOf('await refresh()'), 'selection runs after refresh')
  assert.ok(submitTail.includes('mountedRef.current) setSelectedTaskId(addedTaskId)'))
})
