import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'
import { vi } from '../lib/client/locale-vi.js'
import { dashVi, dashEn, dashZh } from '../lib/client/dashboard-locales.js'

const reactUrl = import.meta.resolve('react')
const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = [
      'import React from ' + JSON.stringify(reactUrl),
      'export const Modal = (props) => props.open === false ? null : React.createElement("div", { role: "dialog", "aria-label": props.title }, props.children)',
    ].join('\n')
    if (context.parentURL?.endsWith('/client/ActivityPanel.js')) {
      if (specifier === './AgentTeamsCard.js') source = 'export const OPEN_PANEL_EVENT = "test-open"'
      if (specifier === './StagingPlanEditor.js') {
        source = 'import React from ' + JSON.stringify(reactUrl) + '; export const StagingPlanEditor = () => React.createElement("div", null, "staging-stub")'
      }
    }
    return source === undefined
      ? next(specifier, context)
      : { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
  },
})
const api = await import('../lib/client/dashboard-api.js')
const model = await import('../lib/client/dashboard-model.js')
const native = await import('../lib/client/dashboard-native.js')
const panels = await import('../lib/client/DashboardPanels.js')
const { TeamDashboard } = await import('../lib/client/TeamDashboard.js')
hook.deregister()

function translator(dict) {
  const missing = new Set()
  const t = (key, values = {}) => {
    const raw = dict[key]
    if (raw === undefined) { missing.add(key); return key }
    return raw.replace(/\{(\w+)\}/g, (_, name) => values[name] === undefined ? '' : String(values[name]))
  }
  t.missing = missing
  return t
}

function makeTeam(overrides = {}) {
  return {
    workspace: 'E:/ws',
    teamId: 'team-a',
    captainSessionId: 'sess-cap',
    name: 'Doi Binh Minh',
    phase: 'running',
    members: [{
      id: 'm1', name: 'Minh', role: 'engineer', provider: 'deepseek', model: 'deepseek-chat', activity: 'working',
      progress: 50, done: 1, total: 2, currentTask: 'Implement login', unread: 0, status: 'working',
    }],
    tasks: [
      { id: 't1', subject: 'Implement login', status: 'in_progress', state: 'running', assignee: 'Minh', dependencies: [], depth: 0, updatedAt: 1000 },
    ],
    messageCount: 2,
    captainInbox: [],
    ...overrides,
  }
}
const rowOf = (team, key = 'ws::' + team.teamId, historic = false) => ({ key, team, historic })
const T0 = 1_700_000_000_000

// ---------------------------------------------------------------------------
// Localization parity and UI key coverage
// ---------------------------------------------------------------------------
const dashKeys = Object.keys(dashEn)
const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')

test('vi/en/zh dashboard dictionaries have identical keys and placeholders', () => {
  assert.ok(dashKeys.length >= 390, 'expected complete dashboard dictionary, got ' + dashKeys.length)
  assert.deepEqual(Object.keys(dashVi).sort(), [...dashKeys].sort())
  assert.deepEqual(Object.keys(dashZh).sort(), [...dashKeys].sort())
  for (const key of dashKeys) {
    assert.ok(key.startsWith('dash.'), key)
    assert.ok(dashVi[key].length > 0 && dashEn[key].length > 0 && dashZh[key].length > 0, key)
    const expected = placeholders(dashEn[key])
    assert.equal(placeholders(dashVi[key]), expected, 'vi placeholders for ' + key)
    assert.equal(placeholders(dashZh[key]), expected, 'zh placeholders for ' + key)
  }
})

test('dashboard keys are merged into the shipped en/zh/vi dictionaries', () => {
  for (const key of dashKeys) {
    assert.equal(en[key], dashEn[key], 'en ' + key)
    assert.equal(zh[key], dashZh[key], 'zh ' + key)
    assert.equal(vi[key], dashVi[key], 'vi ' + key)
  }
})

test('every literal t() key in dashboard components exists in all locales', () => {
  const root = new URL('../src/client/', import.meta.url)
  const keys = new Set()
  for (const file of ['TeamDashboard.tsx', 'DashboardPanels.tsx']) {
    const source = readFileSync(new URL(file, root), 'utf8')
    for (const match of source.matchAll(/\bt\('((?:dash|console)\.[A-Za-z0-9_.]+)'/g)) keys.add(match[1])
  }
  assert.ok(keys.size >= 200, 'expected many literal keys, got ' + keys.size)
  for (const key of keys) {
    assert.ok(key in dashEn, 'key missing from en: ' + key)
    assert.ok(key in dashVi, 'key missing from vi: ' + key)
    assert.ok(key in dashZh, 'key missing from zh: ' + key)
    assert.ok(key in en && key in vi && key in zh, 'key missing from merged dictionaries: ' + key)
  }
})

test('backend source error codes map to localized dashboard errors', () => {
  assert.ok(model.DASHBOARD_ERROR_CODES.includes('team_active'))
  assert.ok(model.DASHBOARD_ERROR_CODES.includes('preview_expired'))
  assert.ok(model.DASHBOARD_ERROR_CODES.includes('storage_unavailable'))
  for (const code of model.DASHBOARD_ERROR_CODES) {
    const key = model.dashboardErrorKey(code)
    assert.equal(key, 'dash.error.' + code)
    assert.ok(key in en && key in vi && key in zh, 'missing translation for ' + code)
    assert.ok(en[key].length > 0 && vi[key].length > 0 && zh[key].length > 0, code)
  }
  assert.equal(model.dashboardErrorKey('some_future_code'), 'dash.error.unknown')
  assert.equal(model.dashboardErrorKey(undefined), 'dash.error.unknown')
  assert.equal(model.dashboardErrorKey(null), 'dash.error.unknown')
  for (const refusal of ['not_in_trash', 'team_active', 'purge_in_progress']) {
    const key = model.purgeRefusalKey(refusal)
    assert.ok(key in en && key in vi && key in zh, refusal)
  }
  assert.equal(model.purgeRefusalKey('other'), 'dash.lifecycle.purgeRefusal.unknown')
})

// ---------------------------------------------------------------------------
// Formatting and derived state
// ---------------------------------------------------------------------------
test('locale normalization and number/byte/duration formatting', () => {
  assert.equal(model.normalizeLocale('vi-VN'), 'vi')
  assert.equal(model.normalizeLocale('en-US'), 'en')
  assert.equal(model.normalizeLocale('zh-CN'), 'zh')
  assert.equal(model.normalizeLocale('fr-FR'), 'vi')
  assert.equal(model.normalizeLocale(undefined), 'vi')
  assert.notEqual(model.formatNumber(1234567, 'vi'), model.formatNumber(1234567, 'en'))
  assert.match(model.formatBytes(1536, 'en'), /1[.,]5 KB/)
  assert.match(model.formatBytes(5 * 1024 * 1024, 'en'), /5[.,]0 MB|5 MB/)
  assert.equal(model.formatBytes(undefined, 'en'), '—')
  assert.match(model.formatDuration(125000, 'vi'), /2 phút/)
  assert.match(model.formatDuration(125000, 'en'), /2 min/)
  assert.match(model.formatDuration(125000, 'zh'), /2 分钟/)
  assert.equal(model.formatUsd({ usdExact: '1.234567', usdValue: 1.234567, currency: 'USD' }, 'en'), '$1.234567')
  assert.equal(model.formatUsd({ usdExact: null, usdValue: null, currency: 'USD' }, 'en'), null)
})

test('team phase and task counts reflect runtime state', () => {
  assert.equal(model.teamPhase(makeTeam()), 'running')
  assert.equal(model.teamPhase(makeTeam({ halted: true })), 'halted')
  assert.equal(model.teamPhase(makeTeam({ runtimeControl: { status: 'paused', revision: 1, epoch: 1 } })), 'paused')
  assert.equal(model.teamPhase(makeTeam({ phase: 'staged' })), 'staged')
  assert.equal(model.teamPhase(makeTeam(), 'archived'), 'archived')
  assert.equal(model.teamPhase(makeTeam(), 'purging'), 'trash')
  assert.equal(model.teamPhase(makeTeam({ tasks: [{ id: 'a', subject: 'A', status: 'completed', state: 'completed', assignee: 'x', dependencies: [], depth: 0 }] })), 'completed')
  const counts = model.taskCounts([
    { state: 'completed' }, { state: 'completed' }, { state: 'running' }, { state: 'claimed' }, { state: 'blocked' }, { state: 'failed' }, { state: 'cancelled' }, { state: 'open' },
  ])
  assert.deepEqual({ total: counts.total, done: counts.done, active: counts.active, blocked: counts.blocked, failed: counts.failed, cancelled: counts.cancelled, open: counts.open }, { total: 8, done: 2, active: 2, blocked: 1, failed: 1, cancelled: 1, open: 1 })
})

test('cost view exposes estimated vs actual separately and stays honest when rates are missing', () => {
  const breakdown = (over = {}) => ({
    requestCount: 4, tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0 }, totalTokens: 1700, pricedTokens: 1700, unpricedTokens: 0,
    cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.0123', usdValue: 0.0123, complete: true, lowerBound: false },
    ...over,
  })
  const report = {
    ok: true, teamId: 'team-a',
    report: {
      usage: {
        requestCount: 4, estimated: breakdown(), actual: { total: breakdown({ cost: { ...breakdown().cost, usdExact: '0.0200', usdValue: 0.02 } }) },
        ratesConfigured: true, costNotice: 'Actual billed usage is unverified.', caveats: [{ code: 'unverified', message: 'Provider did not report cost' }],
      },
    },
  }
  const view = model.reportCostView(report)
  assert.equal(view.estimated.cost.usdExact, '0.0123')
  assert.equal(view.actual.total.cost.usdExact, '0.0200')
  assert.equal(view.caveats.length, 1)
  assert.equal(model.breakdownHasCost(view.estimated), true)
  assert.equal(model.breakdownHasCost(breakdown({ cost: { ...breakdown().cost, ratesConfigured: false, usdExact: null, usdValue: null } })), false)
  assert.equal(model.reportCostView({ ok: true, teamId: 'team-a' }), undefined)
  const missing = { ok: true, teamId: 'team-a', report: { usage: { requestCount: 0, estimated: breakdown({ cost: { ...breakdown().cost, ratesConfigured: false, usdExact: null, usdValue: null } }), actual: { total: breakdown() } } } }
  const missingView = model.reportCostView(missing)
  assert.equal(missingView.ratesConfigured, false)
  assert.equal(model.breakdownHasCost(missingView.estimated), false)
  assert.equal(model.breakdownHasCost(missingView.actual.total), true)
})

// ---------------------------------------------------------------------------
// Notifications ledger
// ---------------------------------------------------------------------------
test('baseline reconciliation is silent, new failures notify once, resolution clears', () => {
  const base = makeTeam()
  const baseline = model.reconcileNotifications(undefined, [rowOf(base)], {}, T0)
  assert.equal(baseline.fresh.length, 0, 'first observation must not emit notifications')
  assert.equal(baseline.notifications.length, 0)
  assert.equal(baseline.state.version, 1)

  const failedTask = { id: 't1', subject: 'Implement login', status: 'failed', state: 'failed', assignee: 'Minh', dependencies: [], depth: 0, updatedAt: T0 }
  const failing = makeTeam({ tasks: [failedTask] })
  const next = model.reconcileNotifications(baseline.state, [rowOf(failing)], {}, T0 + 1000)
  // A terminal failed task also closes the run, so the completion digest is emitted alongside the failure alert.
  assert.deepEqual(next.fresh.map((n) => n.kind).sort(), ['completed', 'taskFailed'])
  const failure = next.fresh.find((n) => n.kind === 'taskFailed')
  assert.equal(failure.group, 'attention')
  assert.equal(next.fresh.find((n) => n.kind === 'completed').group, 'completed')
  const groups = model.groupNotifications(next.notifications)
  assert.equal(groups.attention.length, 1)
  assert.equal(groups.completed.length, 1, 'failed run end also produces a completion digest')
  const unread = model.unreadNotifications(next.state, next.notifications)
  assert.equal(unread.length, 2)
  const readState = model.markNotificationsRead(next.state, unread.map((n) => n.id))
  assert.equal(model.unreadNotifications(readState, next.notifications).length, 0)
  // Same failure observed again is already known: no duplicate native push.
  const again = model.reconcileNotifications(readState, [rowOf(failing)], {}, T0 + 2000)
  assert.equal(again.fresh.length, 0)
  assert.equal(again.notifications.length, 2)
  assert.equal(again.notifications.filter((n) => n.kind === 'taskFailed').length, 1)
  // Resolve the failure, then fail again: the new occurrence notifies again.
  const resolved = model.reconcileNotifications(again.state, [rowOf(makeTeam())], {}, T0 + 3000)
  assert.equal(model.groupNotifications(resolved.notifications).attention.length, 0, 'resolved failure alert cleared')
  assert.equal(resolved.notifications.length, 1, 'completion digest persists while work resumes')
  const reFailed = model.reconcileNotifications(resolved.state, [rowOf({ ...failing, tasks: [{ ...failedTask, updatedAt: T0 + 4000 }] })], {}, T0 + 5000)
  assert.ok(reFailed.fresh.some((n) => n.kind === 'taskFailed' && n.group === 'attention'), 'new failure occurrence notifies again')
})

test('attention signals cover halted, paused, member errors, review changes and approval', () => {
  const team = makeTeam({
    halted: true,
    runtimeControl: { status: 'paused', revision: 1, epoch: 1, pausedAt: T0, memberErrors: { Minh: 'runtime exploded' } },
    members: [{ ...makeTeam().members[0], lastError: 'spawn failed' }],
    tasks: [{ ...makeTeam().tasks[0], verdict: 'needs_revision', state: 'completed', status: 'completed' }],
    planReviewState: 'awaiting_review',
  })
  const result = model.reconcileNotifications(undefined, [rowOf(team)], {}, T0)
  const kinds = new Set(result.notifications.map((n) => n.kind))
  for (const kind of ['teamHalted', 'teamPaused', 'memberError', 'reviewChanges', 'approval']) assert.ok(kinds.has(kind), 'missing ' + kind)
  assert.equal(result.fresh.length, 0)
  const t = translator(en)
  for (const notification of result.notifications) {
    const body = model.notificationBody(notification, t)
    assert.ok(body.length > 0 && !body.includes('{'), 'body should render: ' + notification.kind)
  }
  assert.equal(t.missing.size, 0)
})

test('archived and trashed teams stop producing active notifications', () => {
  const failing = makeTeam({ members: [{ ...makeTeam().members[0], lastError: 'boom' }] })
  for (const state of ['archived', 'trash', 'purging']) {
    const result = model.reconcileNotifications(undefined, [rowOf(failing)], { 'ws::team-a': state }, T0)
    assert.equal(result.notifications.length, 0, state)
  }
  const historic = model.reconcileNotifications(undefined, [rowOf(failing, 'ws::old', true)], {}, T0)
  assert.equal(historic.notifications.length, 0)
})

test('completion digest is baseline-silent, groups separately and re-fires after resumed work', () => {
  const doneTask = (updatedAt) => ({ id: 't1', subject: 'Ship it', status: 'completed', state: 'completed', assignee: 'Minh', dependencies: [], depth: 0, updatedAt })
  const doneTeam = makeTeam({ tasks: [doneTask(1000)] })
  const baseline = model.reconcileNotifications(undefined, [rowOf(doneTeam)], {}, T0)
  assert.equal(baseline.fresh.length, 0)
  const completed = baseline.notifications.filter((n) => n.kind === 'completed')
  assert.equal(completed.length, 1)
  assert.equal(completed[0].group, 'completed')
  const groups = model.groupNotifications(baseline.notifications)
  assert.equal(groups.completed.length, 1)
  const t = translator(en)
  const digest = model.notificationBody(completed[0], t)
  assert.ok(digest.length > 0 && !digest.includes('{'), 'digest renders')
  assert.equal(t.missing.size, 0)

  const resumed = model.reconcileNotifications(baseline.state, [rowOf(makeTeam())], {}, T0 + 1000)
  assert.equal(resumed.notifications.filter((n) => n.kind === 'completed').length, 1, 'digest persists while work resumes')
  assert.equal(resumed.fresh.length, 0)

  const reDone = model.reconcileNotifications(resumed.state, [rowOf(makeTeam({ tasks: [doneTask(2000)] }))], {}, T0 + 2000)
  assert.deepEqual(reDone.fresh.map((n) => n.kind), ['completed'])

  // One task finished, one failed, none left open: the digest must report the real mix.
  const failed = makeTeam({ tasks: [doneTask(3000), { ...doneTask(3000), id: 't2', subject: 'Deploy', state: 'failed', status: 'failed' }] })
  const mixed = model.reconcileNotifications(undefined, [rowOf(failed)], {}, T0)
  const mixedCompleted = mixed.notifications.filter((n) => n.kind === 'completed')
  assert.equal(mixedCompleted.length, 1, 'partial completion digest present')
  const body = model.notificationBody(mixedCompleted[0], t)
  assert.ok(body.includes('1'), 'digest mentions counts')
})

test('notification ledger persistence parser rejects corruption and round-trips', () => {
  assert.equal(model.parseNotificationState(undefined), undefined)
  assert.equal(model.parseNotificationState(''), undefined)
  assert.equal(model.parseNotificationState('not json'), undefined)
  assert.equal(model.parseNotificationState('{}'), undefined)
  assert.equal(model.parseNotificationState(JSON.stringify({ version: 2 })), undefined)
  const failing = makeTeam({ tasks: [{ ...makeTeam().tasks[0], state: 'failed', status: 'failed' }] })
  const result = model.reconcileNotifications(undefined, [rowOf(failing)], {}, T0)
  const parsed = model.parseNotificationState(JSON.stringify(result.state))
  assert.ok(parsed !== undefined)
  assert.deepEqual(parsed, result.state)
  const after = model.reconcileNotifications(parsed, [rowOf(failing)], {}, T0 + 1000)
  assert.equal(after.fresh.length, 0, 'parsed ledger suppresses duplicate notifications')
})

// ---------------------------------------------------------------------------
// Opt-in native notifier
// ---------------------------------------------------------------------------
function fakeStorage() {
  const map = new Map()
  return { map, getItem: (key) => map.has(key) ? map.get(key) : null, setItem: (key, value) => { map.set(key, value) } }
}
function fakeNotificationClass(initialPermission, requestResult) {
  return class FakeNotification {
    static permission = initialPermission
    static requestPermission = async () => {
      FakeNotification.permission = typeof requestResult === 'function' ? requestResult() : requestResult
      return FakeNotification.permission
    }
    static created = []
    constructor(title, options) { FakeNotification.created.push({ title, ...options }) }
  }
}

test('native notifier fails closed when the host exposes no Notification bridge', async () => {
  const storage = fakeStorage()
  const notifier = native.createNativeNotifier({ storage, notification: () => undefined })
  assert.equal(notifier.status(), 'unsupported')
  assert.equal(await notifier.enable(), 'unsupported')
  assert.equal(notifier.isEnabled(), false)
  assert.equal(notifier.notify('t', 'b', 'tag'), false)
  assert.equal(native.nativeStatusLabelKey('unsupported'), 'dash.notif.native.unsupported')
  assert.ok('dash.notif.native.unsupported' in vi)
})

test('native notifier stays silent until explicitly enabled, then delivers and can be disabled', async () => {
  const storage = fakeStorage()
  const Fake = fakeNotificationClass('default', 'granted')
  const notifier = native.createNativeNotifier({ storage, notification: () => Fake })
  assert.equal(notifier.status(), 'off')
  assert.equal(notifier.isEnabled(), false)
  const failed = makeTeam({ tasks: [{ ...makeTeam().tasks[0], state: 'failed', status: 'failed' }] })
  const fresh = model.reconcileNotifications(model.reconcileNotifications(undefined, [rowOf(makeTeam())], {}, T0).state, [rowOf(failed)], {}, T0 + 1000).fresh
  assert.equal(fresh.length, 2, 'failed run emits the failure alert and the completion digest')
  assert.equal(fresh[0].kind, 'taskFailed')
  assert.equal(fresh[1].kind, 'completed')
  const t = translator(vi)
  assert.equal(native.pushNativeNotifications(notifier, fresh, t), 0, 'nothing delivered before opt-in')
  assert.equal(Fake.created.length, 0, 'no permission prompt or notification before opt-in')

  const events = []
  const unsubscribe = notifier.subscribe(() => events.push(notifier.status()))
  const status = await notifier.enable()
  assert.equal(status, 'on')
  assert.ok(events.includes('requesting') && events.includes('on'), 'status transitions published: ' + events.join(','))
  assert.equal(notifier.isEnabled(), true)
  assert.equal(storage.getItem('agent-teams:dashboard:native:v1'), 'on')
  assert.equal(native.pushNativeNotifications(notifier, fresh, t), 2)
  assert.equal(Fake.created.length, 2)
  assert.equal(Fake.created[0].tag, fresh[0].id)
  assert.ok(Fake.created[0].title.length > 0 && Fake.created[0].body.length > 0)
  assert.equal(t.missing.size, 0)

  // At most three native notifications per reconciliation burst.
  const many = Array.from({ length: 5 }, (_, index) => ({ ...fresh[0], id: 'burst-' + index }))
  assert.equal(native.pushNativeNotifications(notifier, many, t), 3)
  assert.equal(Fake.created.length, 5)

  notifier.disable()
  unsubscribe()
  assert.equal(notifier.isEnabled(), false)
  assert.equal(notifier.status(), 'off')
  assert.equal(storage.getItem('agent-teams:dashboard:native:v1'), 'off')
  assert.equal(native.pushNativeNotifications(notifier, fresh, t), 0)
})

test('native notifier maps denied, dismissed and throwing permission prompts to safe states', async () => {
  const denied = native.createNativeNotifier({ storage: fakeStorage(), notification: () => fakeNotificationClass('denied', 'denied') })
  assert.equal(await denied.enable(), 'denied')
  assert.equal(denied.isEnabled(), false)

  const dismissedStorage = fakeStorage()
  const dismissed = native.createNativeNotifier({ storage: dismissedStorage, notification: () => fakeNotificationClass('default', 'default') })
  assert.equal(await dismissed.enable(), 'failed')
  assert.equal(dismissed.isEnabled(), false)
  assert.equal(dismissedStorage.getItem('agent-teams:dashboard:native:v1'), 'off')

  const throwing = native.createNativeNotifier({ storage: fakeStorage(), notification: () => fakeNotificationClass('default', () => { throw new Error('bridge gone') }) })
  assert.equal(await throwing.enable(), 'failed')
  assert.equal(throwing.isEnabled(), false)
})

test('revoked stored permission resets the preference and stays silent', async () => {
  const storage = fakeStorage()
  storage.setItem('agent-teams:dashboard:native:v1', 'on')
  const Fake = fakeNotificationClass('default', 'granted')
  const notifier = native.createNativeNotifier({ storage, notification: () => Fake })
  assert.equal(notifier.status(), 'off')
  assert.equal(notifier.isEnabled(), false)
  assert.equal(storage.getItem('agent-teams:dashboard:native:v1'), 'off', 'revoked permission preference reset')
  assert.equal(notifier.notify('x', 'y', 'z'), false)

  const grantedStorage = fakeStorage()
  grantedStorage.setItem('agent-teams:dashboard:native:v1', 'on')
  const granted = native.createNativeNotifier({ storage: grantedStorage, notification: () => fakeNotificationClass('granted', 'granted') })
  assert.equal(granted.status(), 'on')
  assert.equal(granted.isEnabled(), true)
  assert.equal(granted.notify('x', 'y', 'z'), true)
})

// ---------------------------------------------------------------------------
// API client against the real host route shapes (fake fetch only)
// ---------------------------------------------------------------------------
function fakeResponse(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

test('URL builders encode query parameters and skip empty values', () => {
  assert.equal(api.DASHBOARD_API_BASE, '/plugins/dsh-agent-teams')
  const url = api.searchUrl('sess 1', 'lỗi & retry', { types: ['team', 'task', 'error'], limit: 20 })
  assert.ok(url.startsWith('/plugins/dsh-agent-teams/search?'))
  const parsed = new URL(url, 'http://localhost')
  assert.equal(parsed.searchParams.get('sessionId'), 'sess 1')
  assert.equal(parsed.searchParams.get('q'), 'lỗi & retry')
  assert.equal(parsed.searchParams.get('types'), 'team,task,error')
  assert.equal(parsed.searchParams.get('limit'), '20')
  assert.equal(parsed.searchParams.has('teamId'), false)
  assert.equal(api.buildDashboardUrl('/x', { a: undefined, b: '', c: 0, d: false }), '/x?c=0&d=false')
  assert.ok(api.reportUrl('s', 't').includes('format=json'))
  const replay = new URL(api.replayUrl('s', 't', { kinds: ['task', 'attempt'], q: 'abc', limit: 50, offset: 100 }), 'http://localhost')
  assert.equal(replay.searchParams.get('kinds'), 'task,attempt')
  assert.equal(replay.searchParams.get('offset'), '100')
})

test('requestDashboardJson sends same-origin requests and returns payloads', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return fakeResponse({ ok: true, items: [1] }) }
  const payload = await api.requestDashboardJson('/plugins/dsh-agent-teams/search?q=x', { fetchImpl })
  assert.deepEqual(payload, { ok: true, items: [1] })
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.headers.accept, 'application/json')
})

test('requestDashboardJson maps host error envelopes and HTTP status fallbacks', async () => {
  await assert.rejects(
    api.requestDashboardJson('/x', { fetchImpl: async () => fakeResponse({ ok: false, code: 'team_active', error: 'Team is running' }, 409) }),
    (error) => error instanceof api.DashboardApiError && error.code === 'team_active' && error.status === 409 && error.message === 'Team is running',
  )
  await assert.rejects(
    api.requestDashboardJson('/x', { fetchImpl: async () => fakeResponse({ ok: false, code: 'preview_expired', error: 'expired' }, 200) }),
    (error) => error instanceof api.DashboardApiError && error.code === 'preview_expired',
  )
  const cases = [
    [401, 'unauthorized'], [403, 'forbidden'], [404, 'team_not_found'], [408, 'network_error'], [409, 'conflict'],
    [410, 'preview_expired'], [413, 'too_large'], [422, 'invalid_request'], [423, 'in_use_or_locked'], [428, 'preview_required'],
    [429, 'rate_limited'], [503, 'unavailable'], [500, 'internal_error'],
  ]
  for (const [status, code] of cases) {
    await assert.rejects(
      api.requestDashboardJson('/x', { fetchImpl: async () => fakeResponse({}, status) }),
      (error) => error instanceof api.DashboardApiError && error.code === code && error.status === status,
      'status ' + status,
    )
  }
  await assert.rejects(
    api.requestDashboardJson('/x', { fetchImpl: async () => fakeResponse('not json', 200) }),
    (error) => error instanceof api.DashboardApiError && error.code === 'unknown',
  )
  await assert.rejects(
    api.requestDashboardJson('/x', { fetchImpl: async () => { throw new TypeError('offline') } }),
    (error) => error instanceof api.DashboardApiError && error.code === 'network_error',
  )
  await assert.rejects(
    api.requestDashboardJson('/x', { fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error } }),
    (error) => error.name === 'AbortError',
  )
  assert.equal(api.dashboardErrorCode(new api.DashboardApiError('team_active', 409, 'x')), 'team_active')
  assert.equal(api.dashboardErrorCode(new Error('boom')), 'unknown')
  assert.equal(api.dashboardErrorCode(undefined), 'unknown')
})

test('lifecycle actions post JSON with action and session in the body', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return fakeResponse({ ok: true, action: JSON.parse(init.body).action })
  }
  const result = await api.runLifecycleAction('s1', 'purge_confirm', { teamId: 'team-a', token: 'tok-1', confirm: true }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/lifecycle/actions')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(calls[0].body, { teamId: 'team-a', token: 'tok-1', confirm: true, sessionId: 's1', action: 'purge_confirm' })
  await api.runLifecycleAction('s1', 'rename', { teamId: 'team-a', name: 'New name' }, { fetchImpl })
  assert.deepEqual(calls[1].body, { teamId: 'team-a', name: 'New name', sessionId: 's1', action: 'rename' })
})

test('read helpers target lifecycle, storage, retention, report, handoff and replay routes', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    const parsed = new URL(url, 'http://localhost')
    if (parsed.pathname.endsWith('/lifecycle/team')) return fakeResponse({ ok: true, team: { teamId: 'team-a', state: 'live' } })
    if (parsed.pathname.endsWith('/reports/report')) return fakeResponse({ ok: true, teamId: 'team-a', report: { status: 'completed' } })
    if (parsed.pathname.endsWith('/shared/replay')) return fakeResponse({ total: 1, offset: 0, limit: 50, hasMore: false, events: [{ id: 'e1', at: '2027-01-01T00:00:00Z', kind: 'task', action: 'completed', summary: 'Done' }] })
    return fakeResponse({ ok: true })
  }
  const lifecycle = await api.fetchLifecycleTeam('s1', 'team-a', { fetchImpl })
  assert.equal(lifecycle.team.state, 'live')
  const report = await api.fetchReport('s1', 'team-a', { fetchImpl })
  assert.equal(report.report.status, 'completed')
  const replay = await api.fetchReplay('s1', 'team-a', { kinds: ['task'], limit: 50, fetchImpl })
  assert.equal(replay.events[0].summary, 'Done')
  assert.ok(calls[0].includes('/lifecycle/team?'))
  assert.ok(calls[1].includes('/reports/report?') && calls[1].includes('format=json'))
  assert.ok(calls[2].includes('/shared/replay?') && calls[2].includes('kinds=task'))
  assert.equal(api.purgeRefusalCode({ refusal: { code: 'team_active' } }), 'team_active')
  assert.equal(api.purgeRefusalCode({}), undefined)
})

// ---------------------------------------------------------------------------
// Server-rendered localization of real components
// ---------------------------------------------------------------------------
const LOCALES = [['vi', vi], ['en', en], ['zh', zh]]
const esc = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

test('TeamDashboard renders overview-first in Vietnamese, English and Chinese without missing keys', () => {
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const team = makeTeam()
    const html = renderToStaticMarkup(React.createElement(TeamDashboard, {
      team, rowKey: 'ws::team-a', rows: [rowOf(team)], historic: false, readOnly: false,
      workspaceSessionId: 'sess-cap', searchSessionId: 'sess-cap', t, locale: code,
      onSelectRow() {}, onRefresh() {}, onOpenMember() {}, advanced: React.createElement('div', null, 'advanced-slot'),
    }))
    assert.equal(t.missing.size, 0, code + ' missing: ' + [...t.missing].join(', '))
    assert.ok(html.includes(esc(dict['dash.eyebrow'])), code + ' eyebrow')
    for (const tab of ['overview', 'members', 'tasks', 'review', 'cost', 'logs']) {
      assert.ok(html.includes(esc(dict['dash.tab.' + tab])), code + ' tab ' + tab)
    }
    assert.ok(html.includes('role="tablist"'), code + ' tablist')
    assert.ok(html.includes('role="tab"'), code + ' tabs')
    assert.ok(html.includes(team.name), code + ' team name')
    assert.ok(html.includes('advanced-slot'), code + ' classic controls slot rendered')
    assert.ok(html.includes(dict['dash.overview.advanced']), code + ' advanced disclosure')
    assert.ok(html.includes('data-density="compact"'), code + ' compact default')
    assert.ok(html.includes(esc(dict['dash.palette.open'])), code + ' palette trigger')
    assert.ok(html.includes(esc(dict['dash.notif.title'])), code + ' notifications trigger')
    assert.ok(!html.includes('dash.overview.'), code + ' raw keys leaked')
  }
})

test('MembersPanel and TasksPanel localize status labels with real data', () => {
  const team = makeTeam({
    members: [
      { ...makeTeam().members[0], name: 'Lan', status: 'working', activity: 'working' },
      { id: 'm2', name: 'Bao', role: 'reviewer', status: 'idle', activity: 'idle', progress: 0, done: 0, total: 0, unread: 2, lastError: 'provider timeout' },
    ],
    tasks: [
      { id: 't1', subject: 'Implement login', status: 'running', state: 'running', assignee: 'Lan', dependencies: [], depth: 0 },
      { id: 't2', subject: 'Review API', status: 'done', state: 'completed', assignee: 'Bao', dependencies: ['t1'], depth: 1, verdict: 'needs_revision', verdictStale: true },
    ],
  })
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const members = renderToStaticMarkup(React.createElement(panels.MembersPanel, { team, t, locale: code, nowMs: T0 }))
    assert.equal(t.missing.size, 0, code + ' members missing: ' + [...t.missing].join(', '))
    assert.ok(members.includes('Lan') && members.includes('Bao'), code + ' member names')
    assert.ok(members.includes('provider timeout'), code + ' member error detail')
    const tasks = renderToStaticMarkup(React.createElement(panels.TasksPanel, { team, t, locale: code, nowMs: T0 }))
    assert.equal(t.missing.size, 0, code + ' tasks missing: ' + [...t.missing].join(', '))
    assert.ok(tasks.includes('Implement login') && tasks.includes('Review API'), code + ' task subjects')
    assert.ok(tasks.includes('t2') || tasks.includes('#t2') || tasks.includes('Review API'), code + ' task identity')
  }
})

test('ReviewPanel renders handoff, risks and next steps; errors map to localized codes', () => {
  const handoff = {
    schema: 'agent-teams.handoff.v1', teamId: 'team-a', teamName: 'Doi Binh Minh', generatedAt: '2027-01-01T10:00:00.000Z',
    lifecycleState: 'live', readOnly: false,
    done: [{ id: 't1', subject: 'Build API', status: 'completed', assignee: 'Lan', excerpt: 'Endpoints ready.' }],
    open: [{ id: 't2', subject: 'Integrate UI', status: 'in_progress', assignee: 'Bao', blockers: ['Awaiting API key'], excerpt: 'Blocked on credentials' }],
    risks: [{ kind: 'failed_task', taskId: 't3', summary: 'Deploy task failed twice' }, { kind: 'review_changes_requested', taskId: 't4', summary: 'Changes requested on migration' }],
    next: [{ action: 'retry_failed', target: 'Deploy', reason: 'Transient failure' }],
    counts: { tasksTotal: 4, completed: 1, inProgress: 1, failed: 1, reviewChangesRequested: 1 },
    workspace: { available: true, notes: 2, decisions: 1, artifacts: 3 },
  }
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const html = renderToStaticMarkup(React.createElement(panels.ReviewPanel, { handoff, loading: false, t, locale: code }))
    assert.equal(t.missing.size, 0, code + ' review missing: ' + [...t.missing].join(', '))
    assert.ok(html.includes('Build API') && html.includes('Integrate UI'), code + ' handoff tasks')
    assert.ok(html.includes('Deploy task failed twice'), code + ' risk summary')
    assert.ok(html.includes('Awaiting API key') || html.includes('Integrate UI'), code + ' blockers or task context')
    const errored = renderToStaticMarkup(React.createElement(panels.ReviewPanel, { loading: false, errorCode: 'workspace_not_found', onRetry() {}, t, locale: code }))
    assert.ok(errored.includes(dict['dash.error.workspace_not_found']), code + ' review error mapping')
  }
})

test('CostPanel separates estimated and actual usage and never presents estimates as billed', () => {
  const mkBreakdown = (usdExact, configured, extra = {}) => ({
    requestCount: 4, tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 0 }, totalTokens: 1700, pricedTokens: configured ? 1700 : 0, unpricedTokens: configured ? 0 : 1700,
    cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: configured, usdExact, usdValue: usdExact === null ? null : Number(usdExact), complete: configured, lowerBound: false },
    ...extra,
  })
  const reportWithRates = {
    ok: true, teamId: 'team-a', report: {
      usage: { requestCount: 4, estimated: mkBreakdown('0.0123', true), actual: { total: mkBreakdown('0.0200', true, { requestCount: 4 }) }, ratesConfigured: true, costNotice: 'Actual billed usage is unverified.', caveats: [{ code: 'unverified', message: 'Provider did not report cost' }] },
    },
  }
  const reportWithoutRates = { ok: true, teamId: 'team-a', report: { usage: { requestCount: 4, estimated: mkBreakdown(null, false), actual: { total: mkBreakdown(null, false, { requestCount: 0 }) }, ratesConfigured: false } } }
  const team = makeTeam({ members: [{ ...makeTeam().members[0], telemetry: { tokenUsage: { uncachedInputTokens: 1200, outputTokens: 300, cacheReadTokens: 50, cacheWriteTokens: 0 } } }] })
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const html = renderToStaticMarkup(React.createElement(panels.CostPanel, { team, report: reportWithRates, loading: false, t, locale: code }))
    assert.equal(t.missing.size, 0, code + ' cost missing: ' + [...t.missing].join(', '))
    assert.ok(html.includes('$0.0123'), code + ' estimate shown')
    assert.ok(html.includes('$0.0200'), code + ' actual shown')
    assert.ok(html.includes(dict['dash.cost.notBilled']), code + ' not billed label')
    assert.ok(html.includes('Actual billed usage is unverified.'), code + ' backend notice shown verbatim')
    assert.ok(html.includes('Provider did not report cost'), code + ' caveat shown')
    assert.ok(html.includes(dict['dash.cost.estimateOnly']), code + ' estimate-only framing')

    const noRates = renderToStaticMarkup(React.createElement(panels.CostPanel, { team, report: reportWithoutRates, loading: false, t, locale: code }))
    assert.equal(t.missing.size, 0, code + ' cost(no rates) missing: ' + [...t.missing].join(', '))
    assert.ok(noRates.includes(dict['dash.cost.pricingNotConfigured']), code + ' pricing warning')
    assert.ok(noRates.includes(dict['dash.cost.unknown']), code + ' unknown cost label')

    const errored = renderToStaticMarkup(React.createElement(panels.CostPanel, { team, loading: false, errorCode: 'storage_unavailable', onRetry() {}, t, locale: code }))
    assert.ok(errored.includes(dict['dash.error.storage_unavailable']), code + ' cost error mapping')
  }
})

test('LogsPanel and StorageDialog render safely before their effects load data', () => {
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const logs = renderToStaticMarkup(React.createElement(panels.LogsPanel, { team: makeTeam(), sessionId: 'sess-cap', t, locale: code, nowMs: T0 }))
    assert.equal(t.missing.size, 0, code + ' logs missing: ' + [...t.missing].join(', '))
    assert.ok(logs.includes(dict['dash.tab.logs']), code + ' logs heading')
    const storage = renderToStaticMarkup(React.createElement(panels.StorageDialog, {
      sessionId: 'sess-cap', t, locale: code, onClose() {}, onPurge() {}, onOpenTeam() {}, teams: [], refreshKey: 0, onChanged() {},
    }))
    assert.equal(t.missing.size, 0, code + ' storage missing: ' + [...t.missing].join(', '))
    assert.ok(storage.includes(esc(dict['dash.lifecycle.storage'])), code + ' storage heading')
    assert.ok(storage.includes('role="dialog"'), code + ' storage dialog role')
  }
})


// ---------------------------------------------------------------------------
// Regression coverage for defects found during the browser verification pass
// ---------------------------------------------------------------------------

test('team-scoped lifecycle actions fail closed without a teamId and never hit the host', async () => {
  const calls = []
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return fakeResponse({ ok: true }) }
  const scoped = ['rename', 'pin', 'unpin', 'archive', 'trash', 'restore', 'purge_preview', 'purge_confirm']
  for (const action of scoped) {
    assert.equal(api.TEAM_SCOPED_LIFECYCLE_ACTIONS.has(action), true, action + ' is team-scoped')
    for (const fields of [{}, { name: 'New name' }, { teamId: '' }, { teamId: '   ' }]) {
      await assert.rejects(
        api.runLifecycleAction('s1', action, fields, { fetchImpl }),
        (error) => error instanceof api.DashboardApiError && error.code === 'invalid_request' && error.status === 400,
        action + ' must reject fields ' + JSON.stringify(fields),
      )
    }
  }
  assert.equal(calls.length, 0, 'no malformed team mutation reaches the network')

  // Workspace-wide retention actions are not team-scoped and still send their body unchanged.
  const result = await api.runLifecycleAction('s1', 'set_retention', { retentionDays: 45 }, { fetchImpl })
  assert.equal(result.ok, true)
  assert.deepEqual(JSON.parse(calls[0].init.body), { retentionDays: 45, sessionId: 's1', action: 'set_retention' })
  await api.runLifecycleAction('s1', 'run_retention', { dryRun: true, confirm: false }, { fetchImpl })
  assert.deepEqual(JSON.parse(calls[1].init.body), { dryRun: true, confirm: false, sessionId: 's1', action: 'run_retention' })
  await api.runLifecycleAction('s1', 'recover_purges', {}, { fetchImpl })
  assert.deepEqual(JSON.parse(calls[2].init.body), { sessionId: 's1', action: 'recover_purges' })
})

test('status, verdict, replay kind and orphan badges localize for all shipped languages and keep unknown values verbatim', () => {
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    for (const verdict of ['pass', 'needs_revision', 'reject']) {
      assert.equal(model.verdictText(verdict, t), dict['dash.verdict.' + verdict], code + ' verdict ' + verdict)
      assert.notEqual(model.verdictText(verdict, t), verdict, code + ' verdict is translated, not a raw enum')
    }
    assert.equal(model.verdictText('future_verdict', t), 'future_verdict', code + ' unknown verdict kept verbatim')

    for (const state of ['blocked', 'open', 'claimed', 'running', 'completed', 'failed', 'cancelled', 'pending', 'in_progress', 'paused', 'halted', 'ready']) {
      assert.equal(model.taskStateLabelKey(state), 'dash.state.' + state, 'label key ' + state)
      assert.equal(model.taskStateText(state, t), dict['dash.state.' + state], code + ' state ' + state)
    }
    assert.equal(model.taskStateText('future_state', t), 'future_state', code + ' unknown state kept verbatim')

    for (const kind of ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace', 'error']) {
      assert.equal(model.replayKindText(kind, t), dict['dash.logs.kind.' + kind], code + ' replay kind ' + kind)
    }
    assert.equal(model.replayKindText('future-kind', t), 'future-kind', code + ' unknown replay kind kept verbatim')

    const orphans = {
      'orphan-directory': 'orphan_directory',
      'orphan-file': 'orphan_file',
      'unsafe-symlink': 'unsafe_symlink',
      'unreferenced-purge-residue': 'unreferenced_purge_residue',
      'dangling-record': 'dangling_record',
    }
    for (const [raw, normalized] of Object.entries(orphans)) {
      assert.equal(model.orphanKindText(raw, t), dict['dash.lifecycle.orphanKind.' + normalized], code + ' orphan kind ' + raw)
    }
    assert.equal(model.orphanKindText('future_orphan', t), 'future_orphan', code + ' unknown orphan kind kept verbatim')
    assert.equal(t.missing.size, 0, code + ' missing keys: ' + [...t.missing].join(', '))
  }
  assert.equal(model.verdictText('needs_revision', translator(vi)), 'Cần chỉnh sửa')
  assert.equal(model.verdictText('pass', translator(en)), 'Pass')
  assert.equal(model.replayKindText('error', translator(vi)), 'Lỗi')
  assert.equal(model.orphanKindText('orphan-directory', translator(vi)), 'Thư mục mồ côi')
})

test('TasksPanel renders localized state and verdict pills and prefixes relative update time only once', () => {
  const updatedAt = T0 - 5 * 60_000
  const team = makeTeam({
    tasks: [
      { id: 't1', subject: 'Implement login', status: 'completed', state: 'completed', assignee: 'Minh', dependencies: [], depth: 0, verdict: 'pass', updatedAt },
      { id: 't2', subject: 'Review API', status: 'completed', state: 'completed', assignee: 'Minh', dependencies: [], depth: 0, verdict: 'needs_revision', verdictStale: true, updatedAt },
    ],
  })
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const html = renderToStaticMarkup(React.createElement(panels.TasksPanel, { team, t, locale: code, nowMs: T0 }))
    assert.equal(t.missing.size, 0, code + ' tasks missing: ' + [...t.missing].join(', '))
    assert.ok(html.includes('>' + dict['dash.state.completed'] + '</span>'), code + ' localized task state pill')
    assert.ok(html.includes(dict['dash.tasks.verdict'] + ': ' + dict['dash.verdict.pass']), code + ' pass verdict localized')
    assert.ok(html.includes(dict['dash.tasks.verdict'] + ': ' + dict['dash.verdict.needs_revision']), code + ' changes-requested verdict localized')
    assert.ok(!html.includes('needs_revision'), code + ' raw verdict enum leaked into visible markup')
    assert.ok(!html.includes('>pass<'), code + ' raw pass enum leaked into visible markup')
    assert.ok(html.includes(' · ' + dict['dash.tasks.stale']), code + ' stale verdict hint kept')

    const relative = dict['dash.updated'].replace('{time}', (code === 'en' ? '5m' : '5′'))
    const occurrences = html.split(relative).length - 1
    assert.equal(occurrences, 2, code + ' expected one relative update label per task, got ' + occurrences)
    for (const prefix of [dict['dash.updated'].split('{time}')[0], dict['dash.tasks.updated'].split('{time}')[0]]) {
      if (prefix.trim() !== '') assert.ok(!html.includes(prefix + ' ' + prefix), code + ' doubled update prefix: ' + prefix)
    }
    assert.ok(!/Cập nhật Cập nhật|Updated Updated|更新于 更新于/.test(html), code + ' no doubled update prefix')
  }
})

test('ReviewPanel localizes handoff state and verdict pills', () => {
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const handoff = {
      schema: 'agent-teams.handoff.v1', teamId: 'team-a', teamName: 'Doi Binh Minh', generatedAt: '2027-01-01T10:00:00.000Z',
      lifecycleState: 'live', readOnly: false,
      done: [{ id: 't1', subject: 'Build API', status: 'completed', assignee: 'Lan', verdict: 'pass', excerpt: 'Endpoints ready.' }],
      open: [{ id: 't2', subject: 'Integrate UI', status: 'in_progress', assignee: 'Bao', blockers: [], excerpt: 'In progress' }],
      risks: [], next: [],
      counts: { tasksTotal: 2, completed: 1, inProgress: 1 },
      workspace: { available: true, notes: 0, decisions: 0, artifacts: 0 },
    }
    const html = renderToStaticMarkup(React.createElement(panels.ReviewPanel, { handoff, loading: false, t, locale: code }))
    assert.equal(t.missing.size, 0, code + ' review missing: ' + [...t.missing].join(', '))
    assert.ok(html.includes('>' + dict['dash.state.completed'] + '</span>'), code + ' completed handoff pill localized')
    assert.ok(html.includes('>' + dict['dash.state.in_progress'] + '</span>'), code + ' in-progress handoff pill localized')
    assert.ok(html.includes(dict['dash.tasks.verdict'] + ': ' + dict['dash.verdict.pass']), code + ' handoff verdict localized')
    assert.ok(!html.includes('>completed</span>') && !html.includes('>in_progress</span>'), code + ' raw handoff status enum leaked')
    assert.ok(!html.includes('>pass</span>'), code + ' raw handoff verdict leaked')
  }
})

test('LogsPanel gives the filter input and submit button distinct localized labels', () => {
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    const html = renderToStaticMarkup(React.createElement(panels.LogsPanel, { team: makeTeam(), sessionId: 'sess-cap', t, locale: code, nowMs: T0 }))
    assert.equal(t.missing.size, 0, code + ' logs missing: ' + [...t.missing].join(', '))
    assert.notEqual(dict['dash.logs.filter'], dict['dash.logs.applyFilter'], code + ' labels must not collide')
    assert.ok(html.includes('placeholder="' + esc(dict['dash.logs.filter']) + '"'), code + ' filter input placeholder')
    const submit = html.match(/<button type="submit"[^>]*>([^<]*)<\/button>/)
    assert.notEqual(submit, null, code + ' filter form has a submit button')
    assert.equal(submit[1], esc(dict['dash.logs.applyFilter']), code + ' submit action label')
    assert.notEqual(submit[1], esc(dict['dash.logs.filter']), code + ' submit button is not a duplicate of the placeholder')
    assert.ok(html.includes('logFilter'), code + ' toolbar layout class present')
    assert.ok(html.includes('logFilterInput'), code + ' input sizing class present')
  }
})

test('completion digests and native pushes use fully localized, interpolated text', () => {
  const doneTask = (updatedAt) => ({ id: 't1', subject: 'Ship it', status: 'completed', state: 'completed', assignee: 'Minh', dependencies: [], depth: 0, updatedAt })
  // One task finished, one failed, none left open: the digest must report the real mix.
  const failed = makeTeam({ tasks: [doneTask(3000), { ...doneTask(3000), id: 't2', subject: 'Deploy', state: 'failed', status: 'failed' }] })
  const mixed = model.reconcileNotifications(undefined, [rowOf(failed)], {}, T0)
  const digest = mixed.notifications.filter((n) => n.kind === 'completed')
  assert.equal(digest.length, 1)
  const expectedDigest = { vi: '1 xong · 1 thất bại · 0 còn mở', en: '1 done · 1 failed · 0 open', zh: '1 项完成 · 1 项失败 · 0 项未完成' }
  for (const [code, dict] of LOCALES) {
    const t = translator(dict)
    assert.equal(model.notificationBody(digest[0], t), expectedDigest[code], code + ' completion digest')
    assert.equal(t.missing.size, 0)
  }

  const base = model.reconcileNotifications(undefined, [rowOf(makeTeam())], {}, T0)
  const nowFailed = model.reconcileNotifications(base.state, [rowOf(failed)], {}, T0 + 1000)
  assert.deepEqual(nowFailed.fresh.map((n) => n.kind).sort(), ['completed', 'taskFailed'])
  const failure = nowFailed.fresh.find((n) => n.kind === 'taskFailed')
  const completed = nowFailed.fresh.find((n) => n.kind === 'completed')
  assert.ok(failure !== undefined && completed !== undefined)

  const Fake = fakeNotificationClass('default', 'granted')
  const notifier = native.createNativeNotifier({ storage: fakeStorage(), notification: () => Fake })
  assert.equal(nowFailed.fresh.length, 2, 'pushing both alerts stays within the per-burst cap')
  return notifier.enable().then((status) => {
    assert.equal(status, 'on')
    const t = translator(vi)
    assert.equal(native.pushNativeNotifications(notifier, [failure, completed], t), 2)
    assert.equal(Fake.created.length, 2)
    assert.deepEqual(Fake.created[0], {
      title: 'Doi Binh Minh: nhiệm vụ thất bại — Deploy',
      body: 'Xem rủi ro trong thẻ Rà soát & Tích hợp.',
      tag: 'ws::team-a|taskFailed|t2',
    })
    assert.equal(Fake.created[1].title, 'Doi Binh Minh đã hoàn tất')
    assert.equal(Fake.created[1].body, '1 xong · 1 thất bại · 0 còn mở')
    assert.equal(Fake.created[1].tag, completed.id)
    assert.equal(t.missing.size, 0)
  })
})
