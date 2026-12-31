/**
 * Observability UI tests: contract parsers, URL/HTTP helpers, EN/ZH copy, and SSR states.
 * Boundary: synthetic HTTP payloads from scripts/fixtures/observability-fixture.mjs; no live host.
 * Interactive DOM behavior (polling, exports, filters, 390px layout) is exercised by the browser evidence harness.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'
import { DEMO, buildFixture } from './fixtures/observability-fixture.mjs'

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.module.css')) {
      const source = 'export default new Proxy({}, { get: (_, key) => key })'
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const view = await import('../lib/client/observability-view.js')
const { ObservabilityPanel } = await import('../lib/client/Observability.js')
hook.deregister()

const translate = (dict) => (key, values = {}) => {
  assert.ok(Object.hasOwn(dict, key), 'missing locale key ' + key)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en)
const tz = translate(zh)
const scope = { sessionId: DEMO.sessionId, teamId: DEMO.teamId }
const fx = buildFixture()

const isInvalid = (error) => error instanceof view.ObservabilityRequestError && error.code === 'invalid_response'
const jsonResponse = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300, status, headers: new Headers(headers),
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
})
const withTraces = (overview, page, generatedAtMs = overview.generatedAtMs) => ({
  schema: overview.schema, version: overview.version, generatedAtMs, teamId: overview.teamId, stateRoot: overview.stateRoot, traces: page,
})
const render = (props) => renderToStaticMarkup(React.createElement(ObservabilityPanel, { teamId: DEMO.teamId, sessionId: DEMO.sessionId, active: true, t, ...props }))

// ---------------------------------------------------------------------------
// Panel shell / locale / accessibility
// ---------------------------------------------------------------------------

test('panel stays hidden when inactive or missing team/session identity and never fetches', () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw new Error('must not fetch hidden panel') }
  for (const props of [{ active: false }, { teamId: '' }, { sessionId: '' }]) {
    assert.equal(render({ ...props, fetchImpl }), '')
  }
  assert.equal(calls, 0)
})

test('initial SSR renders an accessible loading state in EN and ZH with no raw locale keys', () => {
  for (const [dict, label] of [[en, t], [zh, tz]]) {
    const html = render({ t: label, fetchImpl: async () => { throw new Error('effects do not run in SSR') } })
    assert.match(html, /data-team-observability="true"/)
    assert.match(html, /data-obs-scope="live"/)
    assert.ok(html.includes(dict['obs.title']))
    assert.ok(html.includes(dict['obs.loading']))
    assert.ok(html.includes(dict['obs.trace.loading']))
    assert.ok(html.includes('data-obs-updated="false"'))
    const refreshTag = html.match(/<button[^>]*data-obs-refresh="true"[^>]*>/)
    const traceExportTag = html.match(/<button[^>]*data-obs-export="traces"[^>]*>/)
    assert.ok(refreshTag && refreshTag[0].includes('disabled=""'), 'refresh disabled while loading')
    assert.ok(traceExportTag && traceExportTag[0].includes('disabled=""'), 'trace export disabled until tracing is known enabled')
    assert.ok(!/obs\.[a-z]/i.test(html), 'raw obs.* locale key leaked into markup')
    assert.ok(!/\{\w+\}/.test(html), 'unresolved interpolation leaked into markup')
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]))
    for (const match of html.matchAll(/\baria-(?:labelledby|describedby)="([^"]+)"/g)) {
      for (const id of match[1].split(/\s+/)) assert.ok(ids.has(id), 'dangling aria reference ' + id)
    }
    assert.match(html, /^<section[^>]*aria-labelledby="[^"]+"[^>]*data-team-observability="true"/)
  }
  assert.notEqual(en['obs.title'], zh['obs.title'])
})

test('obs locale keys are complete, non-empty, and keep interpolation placeholders in both languages', () => {
  const keys = Object.keys(en).filter(key => key.startsWith('obs.'))
  assert.ok(keys.length >= 100, 'expected a complete observability dictionary, got ' + keys.length)
  const zhKeys = Object.keys(zh).filter(key => key.startsWith('obs.'))
  assert.deepEqual([...zhKeys].sort(), [...keys].sort())
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  for (const key of keys) {
    assert.equal(typeof en[key], 'string', key)
    assert.equal(typeof zh[key], 'string', key)
    assert.ok(en[key].trim().length > 0, 'empty EN copy for ' + key)
    assert.ok(zh[key].trim().length > 0, 'empty ZH copy for ' + key)
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), 'placeholder mismatch for ' + key)
  }
  // Every literal obs.* key used by the component must exist in the dictionary.
  const source = readFileSync(new URL('../src/client/Observability.tsx', import.meta.url), 'utf8')
  const literalKeys = new Set([...source.matchAll(/['"](obs\.[A-Za-z0-9_.]+)['"]/g)].map(match => match[1]).filter(key => !key.endsWith('.')))
  assert.ok(literalKeys.size >= 20)
  for (const key of literalKeys) {
    assert.ok(Object.hasOwn(en, key), 'component uses missing EN key ' + key)
    assert.ok(Object.hasOwn(zh, key), 'component uses missing ZH key ' + key)
  }
  for (const key of ['traceKindKey', 'traceStatusKey', 'healthStateKey', 'scopeKindKey', 'usageSourceKey', 'budgetReasonKey', 'incompleteReasonKey', 'actionKindKey', 'traceMetaLabelKey', 'traceDetailLabelKey']) {
    assert.equal(typeof view[key], 'function', key)
  }
  for (const kind of ['model', 'tool', 'retry', 'approval', 'task', 'status']) assert.ok(Object.hasOwn(en, view.traceKindKey(kind)))
  for (const state of ['ok', 'error', 'pending', 'cancelled', 'skipped']) assert.ok(Object.hasOwn(en, view.traceStatusKey(state)))
  for (const state of ['ok', 'warning', 'exhausted']) assert.ok(Object.hasOwn(en, view.healthStateKey(state)))
  for (const kind of ['notify', 'pause', 'stop', 'downgrade_model']) assert.ok(Object.hasOwn(en, view.actionKindKey(kind)))
  for (const key of Object.keys(view.OBSERVABILITY_ERROR_KEYS ?? {})) assert.ok(Object.hasOwn(en, view.observabilityErrorKey(key)))
  // Dynamic key families built with string concatenation in the component.
  for (const reason of ['estimated_usage', 'unpriced_tokens', 'no_explicit_rates']) {
    for (const suffix of ['', '.desc']) {
      assert.ok(Object.hasOwn(en, 'obs.budget.incomplete.' + reason + suffix), 'missing EN key for incomplete reason ' + reason + suffix)
      assert.ok(Object.hasOwn(zh, 'obs.budget.incomplete.' + reason + suffix), 'missing ZH key for incomplete reason ' + reason + suffix)
    }
  }
  for (const source of ['actual', 'estimate']) {
    assert.ok(Object.hasOwn(en, view.usageSourceKey(source)))
    assert.ok(Object.hasOwn(zh, view.usageSourceKey(source)))
  }
  for (const kind of ['team', 'project', 'day']) {
    assert.ok(Object.hasOwn(en, view.scopeKindKey(kind)))
    assert.ok(Object.hasOwn(zh, view.scopeKindKey(kind)))
  }
  for (const reason of ['token', 'cost']) {
    assert.ok(Object.hasOwn(en, view.budgetReasonKey(reason)))
    assert.ok(Object.hasOwn(zh, view.budgetReasonKey(reason)))
  }
  for (const key of ['phase', 'usageSource', 'outputChars', 'estimatedInputTokens', 'estimatedOutputTokens', 'errorCode', 'decision', 'toolName', 'retryIndex', 'delayMs', 'maxRetries', 'actionKind', 'budgetScope', 'budgetScopeId', 'budgetRuleId', 'budgetState', 'budgetReasons', 'detail', 'suggestedModel', 'epoch', 'reason', 'taskStatus', 'assignee', 'verdict', 'retryCount', 'retryCode']) {
    const localeKey = view.traceMetaLabelKey(key)
    assert.ok(localeKey !== null, 'no locale mapping for known metadata key ' + key)
    assert.ok(Object.hasOwn(en, localeKey), 'missing EN metadata key ' + localeKey)
    assert.ok(Object.hasOwn(zh, localeKey), 'missing ZH metadata key ' + localeKey)
  }
  assert.equal(view.traceMetaLabelKey('unknownCustomKey'), null)
  for (const key of ['model', 'provider', 'toolName', 'approvalId', 'decision', 'retryIndex', 'errorCode', 'taskAction', 'state']) {
    const localeKey = view.traceDetailLabelKey(key)
    assert.ok(localeKey !== null && Object.hasOwn(en, localeKey) && Object.hasOwn(zh, localeKey), 'missing detail label ' + key)
  }
  for (const key of ['obs.trace.issueFromInvalid', 'obs.trace.issueToInvalid', 'obs.trace.issueRangeInverted', 'obs.trace.issueTextTooLong']) assert.ok(Object.hasOwn(en, key) && Object.hasOwn(zh, key), key)
})

test('Activity panel mounts the live observability panel for active team views', () => {
  const source = readFileSync(new URL('../src/client/ActivityPanel.tsx', import.meta.url), 'utf8')
  assert.match(source, /import \{ ObservabilityPanel \} from '\.\/Observability\.tsx'/)
  assert.match(source, /<ObservabilityPanel\s+teamId=\{team\.teamId\}\s+sessionId=\{team\.captainSessionId\}\s+active=\{!historic && !readOnly\}\s+t=\{t\}\s*\/>/)
  assert.ok(source.indexOf('<ObservabilityPanel') > source.indexOf('<TeamOperations'))
})

// ---------------------------------------------------------------------------
// Contract parsers and redaction
// ---------------------------------------------------------------------------

test('overview parser accepts the synthetic contract payload, redacts secrets, and ignores extra fields', () => {
  const raw = structuredClone(fx.overview)
  raw.unexpectedTopLevel = 'ignored'
  raw.traces.records[0].unexpectedRecordField = 'ignored'
  const parsed = view.parseOverviewResponse(raw)
  assert.equal(parsed.schema, view.OBSERVABILITY_SCHEMA)
  assert.equal(parsed.schema, 'agent-teams-runtime-observability')
  assert.equal(parsed.teamId, DEMO.teamId)
  assert.equal(parsed.stateRoot, DEMO.stateRoot)
  assert.equal(parsed.generatedAtMs, DEMO.now)
  assert.equal(parsed.status.tracing.enabled, true)
  assert.equal(parsed.status.tracing.dir, DEMO.traceDir)
  assert.equal(parsed.status.budgets.running, true)
  assert.equal(parsed.status.budgets.evaluations[DEMO.stateRoot].state, 'warning')
  assert.equal(parsed.status.diagnostics[0].code, 'budget_poll_failed')
  assert.equal(parsed.status.notices[0].kind, 'downgrade_model')
  assert.equal(parsed.traces.records.length, 4)
  assert.equal(parsed.traces.hasMore, true)
  assert.equal(parsed.traces.nextCursor, 'cursor-demo-2')
  assert.deepEqual(parsed.traces.diagnostics, { segmentsScanned: 2, linesScanned: 180, corruptLines: 0, oversizeLines: 0, outOfOrderLines: 0 })
  assert.equal(parsed.budget.enabled, true)
  assert.equal(parsed.budget.report.state, 'warning')
  assert.equal(parsed.budget.report.activeScopes.length, 3)
  assert.equal(parsed.budget.report.totals.totalTokens, 170000)
  assert.equal(parsed.budget.report.models[1].usage.cost.valueUsd, null)
  assert.equal('unexpectedTopLevel' in parsed, false)
  assert.equal('unexpectedRecordField' in parsed.traces.records[0], false)
  const serialized = JSON.stringify(parsed)
  for (const secret of [DEMO.dummySecret, 'demo-secret-value-0001', 'demo-budget-poll-secret-0002', 'demo-budget-poll-secret-0003']) {
    assert.ok(!serialized.includes(secret), 'secret leaked into parsed view model: ' + secret)
  }
  assert.ok(serialized.includes('[redacted-key]'))
  // Overlapping Bearer/authorization rules collapse into one marker instead of duplicating it.
  assert.equal(parsed.status.budgets.lastPollError, 'authorization: [redacted] (upstream policy denied the poll)')
  const tool = parsed.traces.records[1]
  assert.equal(tool.kind, 'tool')
  assert.equal(tool.status, 'error')
  assert.equal(tool.durationMs, 310)
  assert.equal(tool.parentSpanId, 'span-101')
  assert.equal(tool.details.find(item => item.key === 'toolName').value, 'shell')
  assert.ok(tool.metadata.some(item => item.key === 'detail'))
  const page2 = view.parseTracesResponse(withTraces(fx.overview, fx.tracesByCursor['cursor-demo-2'], DEMO.now))
  const budgetStatus = page2.records.find(record => record.seq === 106)
  assert.equal(budgetStatus.kind, 'status')
  assert.equal(budgetStatus.status, 'skipped')
  assert.equal(budgetStatus.details.find(item => item.key === 'state').value, 'budget-downgrade_model')
})

test('trace parser validates every kind/field and rejects malformed records', async () => {
  const parsed = view.parseTracesResponse(withTraces(fx.overview, fx.tracesByCursor['cursor-demo-2'], DEMO.now + 1000))
  assert.equal(parsed.generatedAtMs, DEMO.now + 1000)
  assert.deepEqual(parsed.records.map(record => record.seq), [105, 106, 107])
  assert.equal(parsed.hasMore, false)
  assert.equal(parsed.nextCursor, null)
  const kinds = parsed.records.map(record => record.kind)
  assert.deepEqual(kinds, ['task', 'status', 'status'])
  assert.equal(parsed.records[2].metadata.find(item => item.key === 'optionalNote').value, '—', 'null metadata renders as the explicit unset dash')

  const base = { seq: 1, at: DEMO.now, kind: 'status', status: 'ok', teamId: DEMO.teamId }
  assert.equal(view.parseTraceRecord({ ...base, metadata: { count: 2, enabled: true, nothing: null, label: 'x' } }).metadata.length, 4)
  assert.equal(view.parseTraceRecord({ ...base, label: 'ignored', extra: { nested: true } }).seq, 1)
  const bad = [
    { ...base, kind: 'budget' },
    { ...base, status: 'done' },
    { ...base, seq: -1 },
    { ...base, seq: 1.5 },
    { ...base, at: -5 },
    { ...base, teamId: 123 },
    { ...base, durationMs: -1 },
    { ...base, metadata: { nested: { a: 1 } } },
    { ...base, metadata: { list: [1, 2] } },
    { ...base, metadata: { bad: undefined } },
    { ...base, kind: 'model', model: { name: 'x' } },
    { ...base, kind: 'model', provider: 42 },
    { ...base, kind: 'tool', toolName: [] },
    { ...base, kind: 'approval', decision: 'maybe' },
    { ...base, kind: 'approval', approvalId: { id: 1 } },
    { ...base, kind: 'retry', retryIndex: -1 },
    { ...base, kind: 'retry', retryIndex: 'one' },
    { ...base, kind: 'task', taskAction: { name: 'claim' } },
    { ...base, kind: 'status', state: ['live'] },
    { ...base, durationMs: Infinity },
    null, 'text',
  ]
  for (const raw of bad) assert.throws(() => view.parseTraceRecord(raw), isInvalid, 'accepted invalid record ' + JSON.stringify(raw)?.slice(0, 90))
})

test('overview parser rejects wrong envelopes and invalid nested sections', () => {
  const variants = [
    payload => { payload.schema = 'other' },
    payload => { payload.version = 2 },
    payload => { payload.generatedAtMs = -1 },
    payload => { payload.teamId = 123 },
    payload => { payload.stateRoot = [] },
    payload => { delete payload.status },
    payload => { delete payload.traces },
    payload => { payload.traces.enabled = 'yes' },
    payload => { payload.traces.hasMore = 1 },
    payload => { payload.traces.records[0].kind = 'budget' },
    payload => { payload.traces.records[0].at = 'yesterday' },
    payload => { payload.budget.enabled = 'true' },
    payload => { delete payload.budget.report },
    payload => { payload.budget.report.summary.warning = -1 },
    payload => { payload.budget.report.totals.totalTokens = 1.2 },
    payload => { payload.budget.report.totals.cost.kind = 'billed' },
    payload => { payload.budget.report.totals.cost.isBilled = true },
    payload => { payload.budget.report.totals.cost.currency = 'EUR' },
    payload => { payload.budget.report.activeScopes[0].scope = 'member' },
    payload => { payload.budget.report.activeScopes[0].state = 'unknown' },
    payload => { payload.budget.report.activeScopes[0].budget.warningRatio = 1.5 },
    payload => { payload.budget.report.activeScopes[0].usage.unpricedTokens = -1 },
    payload => { payload.budget.report.days[0].day = 20261231 },
    payload => { payload.budget.report.models[0].model = 123 },
    payload => { payload.budget.report.requests[0].source = 'guess' },
    payload => { payload.budget.report.actions[0].kind = 'delete' },
    payload => { payload.status.budgets.running = 'yes' },
    payload => { payload.status.diagnostics[0].code = 123 },
    payload => { payload.status.notices[0].kind = 'stop_all' },
    payload => { payload.status.notices[0].budgetState = 'ok' },
  ]
  for (const [index, mutate] of variants.entries()) {
    const payload = structuredClone(fx.overview)
    mutate(payload)
    assert.throws(() => view.parseOverviewResponse(payload), isInvalid, 'variant ' + index + ' should be rejected')
  }
  assert.throws(() => view.parseOverviewResponse(null), isInvalid)
  assert.throws(() => view.parseOverviewResponse('{}'), isInvalid)
  assert.throws(() => view.parseOverviewResponse([]), isInvalid)
})

test('budget parser distinguishes disabled budgets from missing reports and keeps report metadata', () => {
  const base = { schema: fx.overview.schema, version: 1, generatedAtMs: DEMO.now, teamId: DEMO.teamId, stateRoot: DEMO.stateRoot }
  const disabled = view.parseBudgetView({ enabled: false })
  assert.deepEqual(disabled, { enabled: false })
  const result = view.parseBudgetResponse({ ...base, budget: fx.overview.budget })
  assert.equal(result.budget.enabled, true)
  assert.equal(result.budget.ledgerFile.length > 0, true)
  assert.equal(result.budget.report.costNotice, fx.overview.budget.report.costNotice)
  assert.throws(() => view.parseBudgetView({ enabled: true }), isInvalid)
  assert.throws(() => view.parseBudgetView({ enabled: true, schema: 'other', version: 1 }), isInvalid)
  assert.throws(() => view.parseBudgetResponse({ ...base, budget: undefined }), isInvalid)
})

// ---------------------------------------------------------------------------
// Filter validation + URL construction
// ---------------------------------------------------------------------------

test('trace filter validation reports each invalid field and canonicalizes valid drafts', () => {
  const draft = { ...view.EMPTY_TRACE_DRAFT, kinds: ['tool', 'model'], statuses: ['error', 'ok'], memberId: '  mem-alice  ', taskId: ' t4 ', fromText: '2026-12-31T10:00:00Z', toText: '2026-12-31T11:00:00Z', requestId: '   ' }
  const result = view.validateTraceDraft(draft)
  assert.equal(result.ok, true)
  assert.deepEqual(result.filter.kinds, ['model', 'tool'])
  assert.deepEqual(result.filter.statuses, ['ok', 'error'])
  assert.equal(result.filter.memberId, 'mem-alice')
  assert.equal(result.filter.taskId, 't4')
  assert.equal(result.filter.requestId, '')
  assert.equal(result.filter.from, Date.parse('2026-12-31T10:00:00Z'))
  assert.equal(result.filter.to, Date.parse('2026-12-31T11:00:00Z'))
  assert.deepEqual(view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, fromText: 'not-a-date' }), { ok: false, issue: 'fromInvalid', field: 'from' })
  assert.deepEqual(view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, toText: '2026-13-45' }), { ok: false, issue: 'toInvalid', field: 'to' })
  assert.deepEqual(view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, fromText: '2026-12-31T12:00:00Z', toText: '2026-12-31T11:00:00Z' }), { ok: false, issue: 'rangeInverted', field: 'to' })
  assert.deepEqual(view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, parentSpanId: 's'.repeat(257) }), { ok: false, issue: 'textTooLong', field: 'parentSpanId' })
  assert.equal(view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, memberId: 'm'.repeat(256) }).ok, true)
  assert.equal(view.parseTimeBound('   '), null)
  assert.equal(view.parseTimeBound('not-a-date'), 'invalid')
  assert.equal(view.parseTimeBound('1969-12-31T23:59:59Z'), 'invalid')
  assert.equal(view.hasActiveTraceFilters(view.EMPTY_TRACE_FILTER), false)
  assert.equal(view.hasActiveTraceFilters({ ...view.EMPTY_TRACE_FILTER, memberId: '   ' }), false)
  assert.equal(view.hasActiveTraceFilters({ ...view.EMPTY_TRACE_FILTER, from: 0 }), true)
  assert.equal(view.hasActiveTraceFilters({ ...view.EMPTY_TRACE_FILTER, statuses: ['error'] }), true)
  const roundTrip = Math.floor((Date.UTC(2026, 11, 31, 12, 34, 56) + 7 * 3_600_000) / 60_000) * 60_000
  const rt = view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, fromText: view.toLocalDateTimeInput(roundTrip) })
  assert.equal(rt.ok, true)
  assert.equal(rt.filter.from, roundTrip)
  assert.equal(view.toLocalDateTimeInput(Number.NaN), '')
  const draftAgain = view.filterToDraft(result.filter)
  assert.deepEqual(view.validateTraceDraft(draftAgain).filter, result.filter)
  assert.deepEqual(view.toggleListValue(['a', 'b'], 'a'), ['b'])
  assert.deepEqual(view.toggleListValue(['a'], 'b'), ['a', 'b'])
})

test('URL builders emit only trace-relevant filters/cursors with canonical query parameters', () => {
  const { filter } = view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, kinds: ['tool', 'model'], statuses: ['error', 'ok'], memberId: ' mem-alice ', requestId: 'req-102', fromText: '2026-12-31T10:00:00Z', toText: '2026-12-31T11:00:00Z' })
  const q = (url) => new URL(url, 'http://fixture.invalid').searchParams
  const overview = q(view.buildObservabilityUrl(scope, 'overview', { filter, cursor: 'cursor-x' }))
  assert.deepEqual([...overview.keys()].sort(), ['sessionId', 'teamId', 'view'])
  assert.equal(overview.get('view'), 'overview')
  assert.equal(view.buildObservabilityUrl(scope, 'budget').includes('http'), false)
  const traces = q(view.buildObservabilityUrl(scope, 'traces', { filter, cursor: 'cursor-demo-2' }))
  assert.equal(traces.get('view'), 'traces')
  assert.equal(traces.get('kinds'), 'model,tool')
  assert.equal(traces.get('statuses'), 'ok,error')
  assert.equal(traces.get('memberId'), 'mem-alice')
  assert.equal(traces.get('taskId'), null)
  assert.equal(traces.get('requestId'), 'req-102')
  assert.equal(traces.get('from'), String(Date.parse('2026-12-31T10:00:00Z')))
  assert.equal(traces.get('to'), String(Date.parse('2026-12-31T11:00:00Z')))
  assert.equal(traces.get('cursor'), 'cursor-demo-2')
  const empty = q(view.buildObservabilityUrl(scope, 'traces', { filter: view.EMPTY_TRACE_FILTER, cursor: '' }))
  assert.deepEqual([...empty.keys()].sort(), ['sessionId', 'teamId', 'view'])
  const exportTraces = q(view.buildObservabilityExportUrl(scope, 'traces', filter))
  assert.equal(exportTraces.get('format'), 'traces')
  assert.equal(exportTraces.get('kinds'), 'model,tool')
  assert.equal(exportTraces.get('memberId'), 'mem-alice')
  const exportBudget = q(view.buildObservabilityExportUrl(scope, 'budget', filter))
  assert.deepEqual([...exportBudget.keys()].sort(), ['format', 'sessionId', 'teamId'])
})

// ---------------------------------------------------------------------------
// HTTP reads, export downloads, errors
// ---------------------------------------------------------------------------

test('fetch helpers use same-origin GET routes, encode filters/cursor, and parse responses', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    const params = new URL(url, 'http://fixture.invalid').searchParams
    if (params.get('view') === 'overview') return jsonResponse(fx.overview)
    if (params.get('view') === 'traces') return jsonResponse(withTraces(fx.overview, params.get('cursor') === 'cursor-demo-2' ? fx.tracesByCursor['cursor-demo-2'] : fx.tracesByCursor[''], DEMO.now + 200))
    throw new Error('unexpected route ' + url)
  }
  const overview = await view.fetchObservabilityOverview({ ...scope, fetchImpl })
  assert.equal(overview.traces.records.length, 4)
  const { filter } = view.validateTraceDraft({ ...view.EMPTY_TRACE_DRAFT, kinds: ['approval'], statuses: ['cancelled'], requestId: 'req 102', fromText: '2026-12-31T10:00:00Z' })
  const page2 = await view.fetchObservabilityTraces({ ...scope, filter, cursor: 'cursor-demo-2', fetchImpl })
  assert.deepEqual(page2.records.map(record => record.seq), [105, 106, 107])
  assert.equal(page2.generatedAtMs, DEMO.now + 200)
  assert.equal(page2.hasMore, false)
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.url.startsWith('/plugins/dsh-agent-teams/observability?'), true)
    assert.deepEqual(call.init, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' })
  }
  const params = new URL(calls[1].url, 'http://fixture.invalid').searchParams
  assert.equal(params.get('sessionId'), DEMO.sessionId)
  assert.equal(params.get('teamId'), DEMO.teamId)
  assert.equal(params.get('view'), 'traces')
  assert.equal(params.get('requestId'), 'req 102')
  assert.equal(params.get('kinds'), 'approval')
  assert.equal(params.get('statuses'), 'cancelled')
  assert.equal(params.get('cursor'), 'cursor-demo-2')
})

test('trace and budget exports carry filename/headers and reject non-JSON responses', async () => {
  const seen = []
  const exportFetch = (body, headers) => async (url, init) => { seen.push({ url, init }); return jsonResponse(body, 200, headers) }
  const traceBundle = await view.fetchTraceBundleExport({ ...scope, fetchImpl: exportFetch(fx.traceExportText, fx.exportHeaders) })
  assert.equal(traceBundle.filename, 'agent-teams-traces-demo.json')
  assert.equal(traceBundle.eventCount, 7)
  assert.equal(traceBundle.schemaVersion, '1')
  assert.equal(traceBundle.text, fx.traceExportText)
  const budget = await view.fetchBudgetReportExport({ ...scope, fetchImpl: exportFetch(fx.budgetExportText, fx.budgetExportHeaders) })
  assert.equal(budget.filename, 'agent-teams-budget-demo.json')
  assert.equal(budget.text, fx.budgetExportText)
  const traceUrl = new URL(seen[0].url, 'http://fixture.invalid')
  assert.equal(traceUrl.pathname, '/plugins/dsh-agent-teams/observability/export')
  assert.equal(traceUrl.searchParams.get('format'), 'traces')
  assert.equal(traceUrl.searchParams.has('cursor'), false)
  const budgetUrl = new URL(seen[1].url, 'http://fixture.invalid')
  assert.equal(budgetUrl.searchParams.get('format'), 'budget')
  assert.equal(budgetUrl.searchParams.has('kinds'), false)
  assert.deepEqual(seen[1].init, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store' })

  const fallbackTrace = await view.fetchTraceBundleExport({ ...scope, fetchImpl: exportFetch(fx.traceExportText, { 'content-disposition': 'attachment; filename="../../evil.json"', 'x-agent-teams-trace-events': 'not-a-number' }) })
  assert.equal(fallbackTrace.filename, 'agent-teams-trace-bundle.json')
  assert.equal(fallbackTrace.eventCount, null)
  assert.equal(fallbackTrace.schemaVersion, null)
  const fallbackBudget = await view.fetchBudgetReportExport({ ...scope, fetchImpl: exportFetch(fx.budgetExportText, { 'content-disposition': 'attachment; filename="..\\evil.json"' }) })
  assert.equal(fallbackBudget.filename, 'agent-teams-budget-report.json')
  for (const response of [jsonResponse('<html>not json</html>'), jsonResponse('')]) {
    await assert.rejects(view.fetchTraceBundleExport({ ...scope, fetchImpl: async () => response }), isInvalid)
    await assert.rejects(view.fetchBudgetReportExport({ ...scope, fetchImpl: async () => response }), isInvalid)
  }
  assert.equal(view.downloadTextFile('agent-teams-budget-demo.json', fx.budgetExportText), false, 'Node has no DOM download sink')
})

test('HTTP failures map to contract error codes; field errors stay actionable and localized', async () => {
  const codeOf = async (fetchImpl) => {
    try { await view.fetchObservabilityOverview({ ...scope, fetchImpl }); assert.fail('expected rejection') } catch (error) { return error.code }
  }
  assert.equal(await codeOf(async () => { throw new TypeError('offline') }), 'network')
  assert.equal(await codeOf(async () => jsonResponse({ error: 'locked', code: 'lock_timeout' }, 503)), 'lock_timeout')
  assert.equal(await codeOf(async () => jsonResponse({ error: 'No team', code: 'team_not_found' }, 404)), 'team_not_found')
  assert.equal(await codeOf(async () => jsonResponse({ code: 'bad code with spaces' }, 400)), 'http_error')
  assert.equal(await codeOf(async () => jsonResponse('gateway down', 502)), 'http_error')
  assert.equal(await codeOf(async () => jsonResponse('{broken', 200)), 'invalid_response')
  assert.equal(await codeOf(async () => jsonResponse('', 200)), 'invalid_response')
  let thrown
  try { await view.fetchObservabilityOverview({ ...scope, fetchImpl: async () => jsonResponse({ code: 'forbidden' }, 403) }) } catch (error) { thrown = error }
  assert.ok(thrown instanceof view.ObservabilityRequestError)
  assert.equal(thrown.name, 'ObservabilityRequestError')
  assert.equal(thrown.code, 'forbidden')
  assert.equal(thrown.status, 403)
  assert.equal(view.observabilityErrorKey('forbidden'), 'obs.error.forbidden')
  assert.equal(view.observabilityErrorKey('made_up_code'), 'obs.error.generic')
  assert.equal(view.formatObservabilityError(t, thrown), t('obs.error.forbidden', { status: '403', code: 'forbidden' }))
  assert.equal(view.asObservabilityError(new Error('x')).code, 'invalid_response')
  for (const lang of [t, tz]) {
    const message = view.formatObservabilityError(lang, { code: 'made_up_code', status: 418 })
    assert.ok(message.length > 0 && !message.includes('obs.error'))
    assert.ok(message.includes('418'))
  }
})

// ---------------------------------------------------------------------------
// Pure view helpers
// ---------------------------------------------------------------------------

test('cost formatting preserves exact decimals, groups thousands, trims zeros, and never shows absent rates as $0', () => {
  assert.equal(view.formatCostEstimate({ valueUsd: 1.2345, exactUsd: '1.234500000' }), '$1.2345')
  assert.equal(view.formatCostEstimate({ valueUsd: 1.2345, exactUsd: null }), '$1.2345')
  assert.equal(view.formatCostEstimate({ valueUsd: null, exactUsd: '1234567.890000' }), '$1,234,567.89')
  assert.equal(view.formatCostEstimate({ valueUsd: 0, exactUsd: '0.000000' }), '$0')
  assert.equal(view.formatCostEstimate({ valueUsd: 0, exactUsd: null }), '$0')
  assert.equal(view.formatCostEstimate({ valueUsd: 0.00000123, exactUsd: null }), '$0.00000123')
  assert.equal(view.formatCostEstimate({ valueUsd: 0.123456789012345, exactUsd: '0.123456789012999' }), '$0.123456789012')
  assert.equal(view.formatCostEstimate({ valueUsd: null, exactUsd: null }), null)
  assert.equal(view.formatCostEstimate({ valueUsd: null, exactUsd: 'not-a-number' }), null)
  assert.equal(view.formatCostEstimate({ valueUsd: Number.NaN, exactUsd: null }), null)
  assert.equal(view.formatCostEstimate({ valueUsd: -1, exactUsd: null }), null)
  assert.equal(view.formatUsdPair(2, '-1'), '$2')
})

test('mergeTraceRecords deduplicates by durable seq, keeps the original record, and returns ascending order', () => {
  const page1 = view.parseTracesResponse(withTraces(fx.overview, fx.tracesByCursor[''], DEMO.now)).records
  const page2 = view.parseTracesResponse(withTraces(fx.overview, fx.tracesByCursor['cursor-demo-2'], DEMO.now)).records
  const merged = view.mergeTraceRecords(page1, page2)
  assert.deepEqual(merged.map(record => record.seq), [101, 102, 103, 104, 105, 106, 107])
  const duplicate = { ...page1[0], status: 'error', durationMs: 999999 }
  const deduped = view.mergeTraceRecords(page1, [duplicate, ...page2.slice().reverse()])
  assert.deepEqual(deduped.map(record => record.seq), [101, 102, 103, 104, 105, 106, 107])
  assert.equal(deduped[0].status, 'ok')
  assert.equal(deduped[0].durationMs, 1250)
  const sorted = view.mergeTraceRecords([page2[2], page2[0]], [page2[1], page2[0]])
  assert.deepEqual(sorted.map(record => record.seq), [105, 106, 107])
  assert.deepEqual(view.mergeTraceRecords([], []), [])
  assert.equal(merged.length, 7)
})
