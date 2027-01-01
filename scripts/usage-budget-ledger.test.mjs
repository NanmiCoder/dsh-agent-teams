import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const MODULE_PATH = process.env.USAGE_TEST_TARGET === 'lib' ? '../lib/usage-budget-ledger.js' : '../src/usage-budget-ledger.ts'
const MODULE_URL = new URL(MODULE_PATH, import.meta.url).href
const mod = await import(MODULE_URL)
const {
  UsageBudgetLedger,
  UsageBudgetLedgerError,
  USAGE_COST_KIND,
  USAGE_COST_NOTICE,
  USAGE_LEDGER_SCHEMA,
  USAGE_LEDGER_VERSION,
  USAGE_REPORT_SCHEMA,
  USAGE_REPORT_VERSION,
  usageUtcDay,
  validateLedgerConfig,
} = mod

const ROOT = await mkdtemp(join(tmpdir(), 'agent-teams-usage-test-'))
after(async () => {
  await rm(ROOT, { recursive: true, force: true })
})

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0)
const DAY1 = '2026-01-15'
const T1 = Date.UTC(2026, 0, 16, 0, 0, 0)
const DAY2 = '2026-01-16'
const MAX_TIME_MS = 253402300799999
const RATES = {
  'model-a': { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 1.5 },
  'model-b': { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 },
  free: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 },
}

let autoId = 0
function makeEvent(overrides = {}) {
  autoId += 1
  return {
    requestId: 'auto-' + autoId,
    source: 'actual',
    model: 'model-a',
    atMs: T0,
    tokens: { input: 1000 },
    teamId: 'team-a',
    projectId: 'proj-x',
    ...overrides,
  }
}

async function fresh(t, config, options = {}) {
  const dir = await mkdtemp(join(ROOT, 'case-'))
  const filePath = join(dir, 'usage-state.json')
  const openOptions = { filePath, ...options }
  if (config !== undefined) openOptions.config = config
  const ledger = await UsageBudgetLedger.open(openOptions)
  return { dir, filePath, ledger }
}

async function expectError(fn, code, pattern) {
  await assert.rejects(fn, (error) => {
    assert.ok(error instanceof UsageBudgetLedgerError, 'expected UsageBudgetLedgerError, got ' + String(error))
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

function scopeOf(evaluation, scope, scopeId) {
  const found = evaluation.scopes.find((view) => view.scope === scope && view.scopeId === scopeId)
  assert.ok(found, 'missing scope ' + scope + ':' + scopeId)
  return found
}

function actionKinds(actions) {
  return actions.map((action) => action.kind)
}

async function dirEntries(dir) {
  return (await readdir(dir)).sort()
}

test('usage validation: UTC day helper, invalid events, invalid configs and options fail closed', async (t) => {
  assert.equal(usageUtcDay(0), '1970-01-01')
  assert.equal(usageUtcDay(T0), DAY1)
  assert.equal(usageUtcDay(T1 - 1), DAY1)
  assert.equal(usageUtcDay(T1), DAY2)
  assert.equal(usageUtcDay(MAX_TIME_MS), '9999-12-31')
  for (const bad of [-1, 1.5, MAX_TIME_MS + 1, Number.MAX_SAFE_INTEGER, NaN, '1768478400000']) {
    assert.throws(() => usageUtcDay(bad), (error) => error instanceof UsageBudgetLedgerError && error.code === 'invalid_event')
  }

  const config = { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }], modelRates: RATES }
  const { filePath, ledger } = await fresh(t, config)
  const before = await readFile(filePath, 'utf8')

  const missingRequestId = makeEvent(); delete missingRequestId.requestId
  const missingSource = makeEvent(); delete missingSource.source
  const missingModel = makeEvent(); delete missingModel.model
  const missingAtMs = makeEvent(); delete missingAtMs.atMs
  const missingTokens = makeEvent(); delete missingTokens.tokens
  const missingTeam = makeEvent(); delete missingTeam.teamId
  const invalidEvents = [
    null, undefined, 'event', 5, [],
    { ...makeEvent(), extra: true },
    missingRequestId, missingSource, missingModel, missingAtMs, missingTokens, missingTeam,
    makeEvent({ requestId: '' }), makeEvent({ requestId: '  ' }), makeEvent({ requestId: 'a'.repeat(161) }), makeEvent({ requestId: 'bad\nid' }),
    makeEvent({ source: 'estimated' }), makeEvent({ source: '' }),
    makeEvent({ model: '' }), makeEvent({ model: ' m' }), makeEvent({ model: 'm'.repeat(161) }), makeEvent({ model: 'm\u0000' }),
    makeEvent({ atMs: -1 }), makeEvent({ atMs: 1.5 }), makeEvent({ atMs: MAX_TIME_MS + 1 }), makeEvent({ atMs: String(T0) }),
    makeEvent({ teamId: '' }), makeEvent({ teamId: ' team-a' }), makeEvent({ teamId: 't'.repeat(161) }), makeEvent({ teamId: 't\n' }),
    makeEvent({ projectId: '' }), makeEvent({ projectId: ' p' }), makeEvent({ projectId: 7 }), makeEvent({ projectId: 'p'.repeat(161) }),
    makeEvent({ tokens: null }), makeEvent({ tokens: [] }), makeEvent({ tokens: '1' }),
    makeEvent({ tokens: { input: 1, unknown: 2 } }), makeEvent({ tokens: { input: -1 } }), makeEvent({ tokens: { input: 1.5 } }),
    makeEvent({ tokens: { input: NaN } }), makeEvent({ tokens: { input: Infinity } }), makeEvent({ tokens: { output: '4' } }),
    makeEvent({ tokens: { input: Number.MAX_SAFE_INTEGER, output: 1 } }),
  ]
  for (const bad of invalidEvents) {
    await expectError(() => ledger.record(bad), 'invalid_event')
  }
  assert.equal(await readFile(filePath, 'utf8'), before)
  assert.equal((await ledger.report(T0)).totals.requestCount, 0)

  for (const badNow of [-1, 1.5, MAX_TIME_MS + 1, 'now', null]) {
    await expectError(() => ledger.evaluate(badNow), 'invalid_input')
    await expectError(() => ledger.tick(badNow), 'invalid_input')
    await expectError(() => ledger.report(badNow), 'invalid_input')
  }

  const validConfigs = [
    {},
    { budgets: [{ scope: 'day', id: 'default', maxTokens: 1, onWarning: [], onExhausted: [] }], warningRatio: 0.5 },
    { modelRates: { m: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1, maxCostUsd: 0.5, downgradeModel: 'm2', onWarning: ['downgrade_model'], onExhausted: [] }] },
    { budgets: [{ scope: 'project', id: 'a', maxTokens: 5 }] },
  ]
  for (const good of validConfigs) assert.doesNotThrow(() => validateLedgerConfig(good))

  const invalidConfigs = [
    null, undefined, [], 'config', 5, { unknown: true }, new Date(),
    { warningRatio: 0 }, { warningRatio: 1 }, { warningRatio: -0.2 }, { warningRatio: 1.2 }, { warningRatio: NaN }, { warningRatio: '0.8' },
    { modelRates: [] }, { modelRates: null }, { budgets: {} }, { budgets: 'x' },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 10, maxCostUsd: 1 }] },
    { modelRates: { m: { inputUsdPerMillion: 1 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { modelRates: { m: { outputUsdPerMillion: 1 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { modelRates: { m: { inputUsdPerMillion: -1, outputUsdPerMillion: 0 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { modelRates: { m: { inputUsdPerMillion: Infinity, outputUsdPerMillion: 0 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { modelRates: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, extra: 2 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { modelRates: { '': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { modelRates: { ' m': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }, budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }] },
    { budgets: [null] }, { budgets: [{}] }, { budgets: [{ scope: 'team' }] },
    { budgets: [{ scope: 'session', id: 'x', maxTokens: 1 }] },
    { budgets: [{ scope: 'team', id: '', maxTokens: 1 }] }, { budgets: [{ scope: 'team', id: ' x', maxTokens: 1 }] }, { budgets: [{ scope: 'team', id: 'x'.repeat(161), maxTokens: 1 }] },
    { budgets: [{ scope: 'day', id: '2026-02-30', maxTokens: 1 }] }, { budgets: [{ scope: 'day', id: '2026-1-1', maxTokens: 1 }] }, { budgets: [{ scope: 'day', id: 'all', maxTokens: 1 }] },
    { budgets: [{ scope: 'team', id: 'x' }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: null, maxCostUsd: null }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 0 }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: -1 }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: 1.5 }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: Number.MAX_SAFE_INTEGER + 1 }] },
    { modelRates: RATES, budgets: [{ scope: 'team', id: 'x', maxCostUsd: 0 }] }, { modelRates: RATES, budgets: [{ scope: 'team', id: 'x', maxCostUsd: -1 }] }, { modelRates: RATES, budgets: [{ scope: 'team', id: 'x', maxCostUsd: Infinity }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, extra: true }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, onWarning: 'notify' }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, onWarning: ['email'] }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, onWarning: ['notify', 'notify'] }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, onExhausted: ['pause', 'pause'] }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, onExhausted: ['downgrade_model'] }] }, { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, onWarning: ['downgrade_model'], downgradeModel: '' }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 1, downgradeModel: 5 }] },
    { budgets: [{ scope: 'team', id: 'x', maxTokens: 1 }, { scope: 'team', id: 'x', maxTokens: 2 }] },
    { budgets: [{ scope: 'day', id: 'default', maxTokens: 1 }, { scope: 'day', id: 'default', maxTokens: 2 }] },
  ]
  for (const bad of invalidConfigs) {
    assert.throws(() => validateLedgerConfig(bad), (error) => error instanceof UsageBudgetLedgerError && error.code === 'invalid_config', 'expected invalid_config for ' + String(bad))
  }

  const inputRule = { scope: 'team', id: 'team-a', maxTokens: 5, onWarning: ['notify'], onExhausted: ['pause', 'notify'], downgradeModel: 'model-b' }
  const inputSnapshot = JSON.stringify(inputRule)
  validateLedgerConfig({ budgets: [inputRule], modelRates: { 'model-a': RATES['model-a'] } })
  assert.equal(JSON.stringify(inputRule), inputSnapshot)

  const untouchedDir = join(ROOT, 'options-never-created')
  const opt = (name) => join(untouchedDir, name + '.json')
  const invalidOptions = [
    null, [], 'options', {},
    { filePath: '' }, { filePath: '   ' }, { filePath: 5 },
    { filePath: opt('a'), unknown: true },
    { filePath: opt('b'), lockTimeoutMs: -1 }, { filePath: opt('c'), lockTimeoutMs: 1.5 }, { filePath: opt('d'), lockTimeoutMs: '10' },
    { filePath: opt('e'), lockStaleMs: 99 }, { filePath: opt('f'), lockStaleMs: 1.5 }, { filePath: opt('g'), lockStaleMs: 100.5 },
    { filePath: opt('h'), config: { warningRatio: 2 } },
  ]
  for (const bad of invalidOptions) await expectError(() => UsageBudgetLedger.open(bad), 'invalid_config')
  // Option and config validation happen before touching the filesystem, so the parent directory is never created.
  await assert.rejects(stat(untouchedDir), (error) => error.code === 'ENOENT')
})

test('estimate is replaced in place by the matching actual without double counting across scopes', async (t) => {
  const config = {
    modelRates: RATES,
    warningRatio: 0.8,
    budgets: [
      { scope: 'day', id: 'default', maxTokens: 10000 },
      { scope: 'project', id: 'proj-x', maxTokens: 10000 },
      { scope: 'team', id: 'team-a', maxTokens: 10000 },
    ],
  }
  const { ledger } = await fresh(t, config)
  const estimate = { requestId: 'req-1', source: 'estimate', model: 'model-a', atMs: T0, tokens: { input: 4000, output: 1000 }, teamId: 'team-a', projectId: 'proj-x' }
  let result = await ledger.record(estimate)
  assert.equal(result.code, 'recorded')
  assert.equal(result.accepted, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.request.source, 'estimate')
  assert.equal(result.request.totalTokens, 5000)
  assert.deepEqual(result.request.tokens, { input: 4000, output: 1000, cacheRead: 0, cacheWrite: 0 })
  assert.equal(result.request.day, DAY1)
  assert.equal(result.request.atMs, T0)
  assert.equal(result.request.updatedAtMs, T0)

  let evaluation = await ledger.evaluate(T0 + 1000)
  assert.deepEqual(evaluation.scopes.map((view) => view.scope + ':' + view.scopeId), ['team:team-a', 'project:proj-x', 'day:' + DAY1])
  assert.equal(evaluation.state, 'ok')
  assert.deepEqual(evaluation.summary, { ok: 3, warning: 0, exhausted: 0 })
  assert.deepEqual(evaluation.actions, [])
  let team = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(team.active, true)
  assert.equal(team.ruleId, 'team-a')
  assert.equal(team.state, 'ok')
  assert.equal(team.usage.requestCount, 1)
  assert.equal(team.usage.estimatedRequestCount, 1)
  assert.equal(team.usage.actualRequestCount, 0)
  assert.equal(team.usage.totalTokens, 5000)
  assert.equal(team.usage.tokensFromEstimate, 5000)
  assert.equal(team.usage.tokensFromActual, 0)
  assert.equal(team.usage.cost.kind, USAGE_COST_KIND)
  assert.equal(team.usage.cost.isBilled, false)
  assert.equal(team.usage.cost.currency, 'USD')
  assert.equal(team.usage.cost.exactUsd, '0.018')
  assert.equal(team.usage.cost.valueUsd, 0.018)
  assert.equal(team.usage.cost.complete, false)
  assert.equal(team.usage.cost.lowerBound, false)
  assert.deepEqual(team.usage.cost.incompleteReasons, ['estimated_usage'])
  assert.equal(scopeOf(evaluation, 'project', 'proj-x').usage.totalTokens, 5000)
  assert.equal(scopeOf(evaluation, 'day', DAY1).usage.totalTokens, 5000)

  result = await ledger.record({ ...estimate, atMs: T0 + 5000 })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['duplicate', false, true])
  assert.equal(result.request.atMs, T0)
  assert.equal((await ledger.report(T0 + 1000)).totals.totalTokens, 5000)

  result = await ledger.record({ ...estimate, tokens: { input: 9000, output: 1000 } })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])
  assert.equal(result.request.totalTokens, 5000)
  assert.equal((await ledger.report(T0 + 1000)).totals.totalTokens, 5000)

  const actual = { ...estimate, source: 'actual', atMs: T0 + 60000, tokens: { input: 1000, output: 10000 } }
  result = await ledger.record(actual)
  assert.equal(result.code, 'reconciled')
  assert.equal(result.accepted, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.request.source, 'actual')
  assert.equal(result.request.model, 'model-a')
  assert.equal(result.request.atMs, T0)
  assert.equal(result.request.updatedAtMs, T0 + 60000)
  assert.equal(result.request.day, DAY1)
  assert.equal(result.request.totalTokens, 11000)

  evaluation = await ledger.evaluate(T0 + 2000)
  assert.equal(evaluation.state, 'exhausted')
  assert.deepEqual(evaluation.summary, { ok: 0, warning: 0, exhausted: 3 })
  for (const [scope, scopeId] of [['team', 'team-a'], ['project', 'proj-x'], ['day', DAY1]]) {
    const view = scopeOf(evaluation, scope, scopeId)
    assert.equal(view.state, 'exhausted')
    assert.deepEqual(view.reasons, ['token'])
    assert.deepEqual(view.exhaustedReasons, ['token'])
    assert.deepEqual(view.warningReasons, [])
    assert.equal(view.usage.requestCount, 1)
    assert.equal(view.usage.actualRequestCount, 1)
    assert.equal(view.usage.estimatedRequestCount, 0)
    assert.equal(view.usage.totalTokens, 11000)
    assert.equal(view.usage.tokensFromActual, 11000)
    assert.equal(view.usage.tokensFromEstimate, 0)
    assert.equal(view.usage.pricedTokens, 11000)
    assert.equal(view.usage.unpricedTokens, 0)
    assert.equal(view.usage.cost.exactUsd, '0.102')
    assert.equal(view.usage.cost.valueUsd, 0.102)
    assert.equal(view.usage.cost.complete, true)
    assert.equal(view.usage.cost.lowerBound, false)
    assert.deepEqual(view.usage.cost.incompleteReasons, [])
    assert.equal(view.usage.cost.isBilled, false)
  }
  team = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(team.ruleId, 'team-a')
  assert.equal(team.usage.cost.kind, 'rate_card_estimate')
  assert.equal(evaluation.actions.length, 6)
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause', 'notify', 'pause', 'notify', 'pause'])
  for (const action of evaluation.actions) {
    assert.equal(action.state, 'exhausted')
    assert.deepEqual(action.reasons, ['token'])
    assert.equal(action.evaluatedAtMs, T0 + 2000)
    assert.equal(action.suggestedModel, null)
    assert.equal(action.id.startsWith('usage-budget:' + action.scope + ':' + action.scopeId + ':' + action.ruleId + ':exhausted:'), true)
  }
  assert.equal(evaluation.actions[0].summary, 'team:team-a exhausted (token): tokens 11000/10000; action notify: notify')
  assert.equal(evaluation.actions[1].summary, 'team:team-a exhausted (token): tokens 11000/10000; action pause: pause scope')

  result = await ledger.record({ ...actual, atMs: T0 + 70000 })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['duplicate', false, true])
  result = await ledger.record({ ...actual, tokens: { input: 2000, output: 10000 }, atMs: T0 + 70000 })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])
  result = await ledger.record({ ...estimate, atMs: T0 + 80000 })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['ignored', false, false])
  assert.match(result.message, /authoritative/)
  assert.equal(result.request.source, 'actual')

  const report = await ledger.report(T0 + 2000)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 11000)
  assert.equal(report.requests.length, 1)
  assert.deepEqual(
    { source: report.requests[0].source, atMs: report.requests[0].atMs, updatedAtMs: report.requests[0].updatedAtMs, day: report.requests[0].day },
    { source: 'actual', atMs: T0, updatedAtMs: T0 + 60000, day: DAY1 },
  )
})

test('actual-first, duplicate, conflict, attribution mismatch and team identity isolation', async (t) => {
  const config = { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 10000000 }, { scope: 'team', id: 'team-b', maxTokens: 10000000 }] }
  const { ledger } = await fresh(t, config)
  const actual = { requestId: 'r1', source: 'actual', model: 'model-b', atMs: T0, tokens: { input: 1000000 }, teamId: 'team-a', projectId: 'proj-x' }

  let result = await ledger.record(actual)
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['recorded', true, false])
  assert.equal(result.request.totalTokens, 1000000)
  let report = await ledger.report(T0)
  assert.equal(report.totals.cost.exactUsd, '0.5')
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.actualRequestCount, 1)
  assert.equal(report.totals.estimatedRequestCount, 0)

  result = await ledger.record({ ...actual, source: 'estimate', model: 'model-a', tokens: { input: 5 }, atMs: T0 + 50 })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['ignored', false, false])
  assert.match(result.message, /authoritative/)
  report = await ledger.report(T0)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 1000000)
  assert.equal(report.totals.cost.exactUsd, '0.5')

  result = await ledger.record({ ...actual, atMs: T0 + 999, tokens: { input: 1000000, output: 0 } })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['duplicate', false, true])
  assert.equal(result.request.atMs, T0)
  assert.equal(result.request.updatedAtMs, T0)
  result = await ledger.record({ ...actual, model: 'model-a' })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])
  result = await ledger.record({ ...actual, tokens: { input: 999999 } })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])
  report = await ledger.report(T0)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 1000000)

  result = await ledger.record({ requestId: 'r1', source: 'actual', model: 'free', atMs: T0, tokens: { input: 10 }, teamId: 'team-b', projectId: 'proj-y' })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['recorded', true, false])
  report = await ledger.report(T0)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.totals.totalTokens, 1000010)

  result = await ledger.record({ ...actual, projectId: 'proj-y' })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])
  assert.match(result.message, /projectId/)
  assert.equal(result.request.projectId, 'proj-x')

  const estimate2 = { requestId: 'r2', source: 'estimate', model: 'model-a', atMs: T0 + 1, tokens: { input: 5 }, teamId: 'team-a', projectId: 'proj-x' }
  result = await ledger.record(estimate2)
  assert.equal(result.code, 'recorded')
  result = await ledger.record({ ...estimate2, source: 'actual', projectId: 'proj-y', tokens: { input: 9 } })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])
  assert.match(result.message, /projectId/)
  assert.equal(result.request.source, 'estimate')
  assert.equal(result.request.projectId, 'proj-x')

  result = await ledger.record({ ...estimate2, requestId: 'r3', projectId: null, tokens: { input: 7 } })
  assert.equal(result.code, 'recorded')
  assert.equal(result.request.projectId, null)
  result = await ledger.record({ ...estimate2, requestId: 'r3', source: 'actual', projectId: null, tokens: { input: 9 }, atMs: T0 + 10 })
  assert.equal(result.code, 'reconciled')
  assert.equal(result.request.projectId, null)
  assert.equal(result.request.totalTokens, 9)
  assert.equal(result.request.updatedAtMs, T0 + 10)

  result = await ledger.record({ requestId: 'r4', source: 'actual', model: 'model-a', atMs: T0 + 2, tokens: { input: 3 }, teamId: 'team-a' })
  assert.equal(result.code, 'recorded')
  assert.equal(result.request.projectId, null)
  result = await ledger.record({ requestId: 'r4', source: 'actual', model: 'model-a', atMs: T0 + 2, tokens: { input: 3 }, teamId: 'team-a', projectId: 'proj-z' })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['conflict', false, false])

  report = await ledger.report(T0)
  assert.equal(report.totals.requestCount, 5)
  assert.equal(report.totals.totalTokens, 1000010 + 5 + 9 + 3)
  const byId = (id) => report.requests.find((request) => request.requestId === id)
  assert.equal(byId('r2').source, 'estimate')
  assert.equal(byId('r2').projectId, 'proj-x')
  assert.equal(byId('r3').source, 'actual')
  assert.equal(byId('r3').projectId, null)
  assert.equal(byId('r4').projectId, null)
})

test('fixed-point USD uses only explicit rates and labels estimate, unpriced and no-rate usage honestly', async (t) => {
  const { ledger } = await fresh(t, { modelRates: RATES })
  let report = await ledger.report(T0)
  assert.deepEqual(report.activeScopes, [])
  assert.equal(report.state, 'ok')
  assert.deepEqual(report.actions, [])
  // Explicit model rates are configured even while the ledger is empty: zero usage costs exactly zero.
  assert.deepEqual(report.totals.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0, exactUsd: '0', ratesConfigured: true, complete: true, lowerBound: false,
    incompleteReasons: [], unpricedTokens: 0, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 0,
  })

  await ledger.record({ requestId: 'r1', source: 'actual', model: 'model-a', atMs: T0, tokens: { input: 300000, output: 100000, cacheRead: 200000, cacheWrite: 100000 }, teamId: 'team-a', projectId: 'proj-1' })
  report = await ledger.report(T0)
  assert.equal(report.totals.totalTokens, 700000)
  assert.deepEqual(report.totals.tokensByCategory, { input: 300000, output: 100000, cacheRead: 200000, cacheWrite: 100000 })
  assert.equal(report.totals.unpricedTokens, 0)
  assert.equal(report.totals.pricedTokens, 700000)
  assert.equal(report.totals.cost.kind, USAGE_COST_KIND)
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(report.totals.cost.currency, 'USD')
  assert.equal(report.totals.cost.exactUsd, '1.85')
  assert.equal(report.totals.cost.valueUsd, 1.85)
  assert.equal(report.totals.cost.ratesConfigured, true)
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.cost.lowerBound, false)
  assert.deepEqual(report.totals.cost.incompleteReasons, [])
  assert.equal(report.costNotice, USAGE_COST_NOTICE)
  assert.match(report.costNotice, /never billed amounts/)
  assert.deepEqual(report.models.map((entry) => entry.model), ['model-a'])
  assert.equal(report.models[0].usage.cost.exactUsd, '1.85')

  await ledger.record({ requestId: 'r2', source: 'actual', model: 'free', atMs: T0 + 1, tokens: { input: 1000, output: 2000 }, teamId: 'team-a', projectId: 'proj-1' })
  report = await ledger.report(T0)
  assert.equal(report.totals.totalTokens, 703000)
  assert.equal(report.totals.pricedTokens, 703000)
  assert.equal(report.totals.cost.exactUsd, '1.85')
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.cost.lowerBound, false)
  assert.deepEqual(report.models.map((entry) => entry.model), ['free', 'model-a'])
  const freeModel = report.models.find((entry) => entry.model === 'free')
  assert.equal(freeModel.usage.cost.exactUsd, '0')
  assert.equal(freeModel.usage.cost.valueUsd, 0)
  assert.equal(freeModel.usage.cost.complete, true)
  assert.deepEqual(freeModel.usage.cost.incompleteReasons, [])
  assert.equal(freeModel.usage.unpricedTokens, 0)

  await ledger.record({ requestId: 'r3', source: 'actual', model: 'model-b', atMs: T0 + 2, tokens: { input: 100000, output: 50000, cacheRead: 10000 }, teamId: 'team-a', projectId: 'proj-1' })
  report = await ledger.report(T0)
  assert.equal(report.totals.totalTokens, 863000)
  assert.equal(report.totals.tokensFromActual, 863000)
  assert.equal(report.totals.tokensFromEstimate, 0)
  assert.equal(report.totals.actualRequestCount, 3)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.equal(report.totals.pricedTokens, 853000)
  assert.equal(report.totals.unpricedTokens, 10000)
  assert.equal(report.totals.cost.exactUsd, '2')
  assert.equal(report.totals.cost.valueUsd, 2)
  assert.equal(report.totals.cost.complete, false)
  assert.equal(report.totals.cost.lowerBound, true)
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(report.totals.cost.kind, 'rate_card_estimate')
  assert.deepEqual(report.totals.cost.incompleteReasons, ['unpriced_tokens'])
  assert.equal(report.totals.cost.unpricedTokens, 10000)
  assert.equal(report.totals.cost.pricedTokens, 853000)
  assert.equal(report.totals.cost.estimatedRequestCount, 0)
  assert.equal(report.totals.cost.actualRequestCount, 3)
  const modelB = report.models.find((entry) => entry.model === 'model-b')
  assert.equal(modelB.usage.cost.exactUsd, '0.15')
  assert.equal(modelB.usage.cost.valueUsd, 0.15)
  assert.equal(modelB.usage.cost.complete, false)
  assert.equal(modelB.usage.cost.lowerBound, true)
  assert.deepEqual(modelB.usage.cost.incompleteReasons, ['unpriced_tokens'])
  assert.equal(modelB.usage.unpricedTokens, 10000)
  assert.equal(modelB.usage.pricedTokens, 150000)

  await ledger.record({ requestId: 'r4', source: 'estimate', model: 'model-a', atMs: T0 + 3, tokens: { input: 1000 }, teamId: 'team-a', projectId: 'proj-1' })
  report = await ledger.report(T0)
  assert.equal(report.totals.totalTokens, 864000)
  assert.equal(report.totals.actualRequestCount, 3)
  assert.equal(report.totals.estimatedRequestCount, 1)
  assert.equal(report.totals.tokensFromActual, 863000)
  assert.equal(report.totals.tokensFromEstimate, 1000)
  assert.equal(report.totals.pricedTokens, 854000)
  assert.equal(report.totals.unpricedTokens, 10000)
  assert.equal(report.totals.cost.exactUsd, '2.002')
  assert.equal(report.totals.cost.valueUsd, 2.002)
  assert.equal(report.totals.cost.complete, false)
  assert.equal(report.totals.cost.lowerBound, true)
  assert.deepEqual(report.totals.cost.incompleteReasons, ['estimated_usage', 'unpriced_tokens'])
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(report.totals.cost.estimatedRequestCount, 1)
  assert.equal(report.totals.cost.actualRequestCount, 3)
  assert.deepEqual(report.models.map((entry) => entry.model), ['free', 'model-a', 'model-b'])
  const modelA = report.models.find((entry) => entry.model === 'model-a')
  assert.equal(modelA.usage.totalTokens, 701000)
  assert.equal(modelA.usage.tokensFromActual, 700000)
  assert.equal(modelA.usage.tokensFromEstimate, 1000)
  assert.equal(modelA.usage.estimatedRequestCount, 1)
  assert.equal(modelA.usage.actualRequestCount, 1)
  assert.equal(modelA.usage.cost.exactUsd, '1.852')
  assert.equal(modelA.usage.cost.complete, false)
  assert.equal(modelA.usage.cost.lowerBound, false)
  assert.deepEqual(modelA.usage.cost.incompleteReasons, ['estimated_usage'])
  assert.equal(modelA.usage.cost.isBilled, false)
  const raw = JSON.stringify(report)
  assert.ok(!raw.includes('"isBilled":true'))
  assert.ok(!raw.includes('"billedUsd"'))
  assert.ok(!raw.includes('"totalBilled'))
  assert.equal((raw.match(/"isBilled":false/g) || []).length, 5)

  const noRates = await fresh(t, {})
  report = await noRates.ledger.report(T0)
  assert.equal(report.totals.requestCount, 0)
  assert.deepEqual(report.totals.cost.incompleteReasons, ['no_explicit_rates'])
  assert.equal(report.totals.cost.exactUsd, null)
  assert.equal(report.totals.cost.valueUsd, null)
  assert.equal(report.totals.cost.lowerBound, false)
  assert.equal(report.totals.cost.complete, false)
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(report.totals.cost.ratesConfigured, false)
  await noRates.ledger.record({ requestId: 'nr1', source: 'actual', model: 'model-x', atMs: T0, tokens: { input: 1000 }, teamId: 'team-a' })
  report = await noRates.ledger.report(T0)
  assert.equal(report.totals.totalTokens, 1000)
  assert.equal(report.totals.unpricedTokens, 1000)
  assert.equal(report.totals.pricedTokens, 0)
  assert.equal(report.totals.cost.exactUsd, null)
  assert.equal(report.totals.cost.valueUsd, null)
  assert.equal(report.totals.cost.lowerBound, true)
  assert.equal(report.totals.cost.complete, false)
  assert.deepEqual(report.totals.cost.incompleteReasons, ['no_explicit_rates'])
  assert.equal(report.totals.cost.ratesConfigured, false)
  assert.equal(report.totals.cost.isBilled, false)
  await noRates.ledger.record({ requestId: 'nr2', source: 'estimate', model: 'model-y', atMs: T0 + 1, tokens: { input: 5 }, teamId: 'team-a' })
  report = await noRates.ledger.report(T0)
  assert.equal(report.totals.totalTokens, 1005)
  assert.equal(report.totals.unpricedTokens, 1005)
  assert.equal(report.totals.estimatedRequestCount, 1)
  assert.equal(report.totals.actualRequestCount, 1)
  assert.deepEqual(report.totals.cost.incompleteReasons, ['estimated_usage', 'no_explicit_rates'])
  assert.equal(report.totals.cost.lowerBound, true)
  assert.equal(report.totals.cost.exactUsd, null)
  assert.equal(report.totals.cost.valueUsd, null)
  assert.equal(report.totals.cost.complete, false)
  for (const entry of report.models) {
    assert.equal(entry.usage.cost.exactUsd, null)
    assert.equal(entry.usage.cost.lowerBound, true)
    assert.equal(entry.usage.cost.isBilled, false)
    assert.ok(entry.usage.cost.incompleteReasons.includes('no_explicit_rates'))
  }
})

test('an actual that changes model and tokens replaces the estimate and clears estimate/unpriced labels', async (t) => {
  const { ledger } = await fresh(t, { modelRates: RATES })
  let result = await ledger.record({ requestId: 'swap', source: 'estimate', model: 'model-b', atMs: T0, tokens: { input: 10, cacheRead: 5000 }, teamId: 'team-a', projectId: 'proj-1' })
  assert.equal(result.code, 'recorded')
  let report = await ledger.report(T0)
  assert.equal(report.totals.totalTokens, 5010)
  assert.equal(report.totals.unpricedTokens, 5000)
  assert.equal(report.totals.pricedTokens, 10)
  assert.equal(report.totals.cost.exactUsd, '0.000005')
  assert.equal(report.totals.cost.complete, false)
  assert.equal(report.totals.cost.lowerBound, true)
  assert.deepEqual(report.totals.cost.incompleteReasons, ['estimated_usage', 'unpriced_tokens'])
  assert.equal(report.totals.tokensFromEstimate, 5010)
  assert.equal(report.totals.estimatedRequestCount, 1)
  assert.deepEqual(report.models.map((entry) => entry.model), ['model-b'])

  result = await ledger.record({ requestId: 'swap', source: 'actual', model: 'model-a', atMs: T0 + 100, tokens: { input: 100 }, teamId: 'team-a', projectId: 'proj-1' })
  assert.equal(result.code, 'reconciled')
  assert.equal(result.request.model, 'model-a')
  assert.equal(result.request.tokens.cacheRead, 0)
  assert.equal(result.request.totalTokens, 100)
  report = await ledger.report(T0)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 100)
  assert.equal(report.totals.actualRequestCount, 1)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.equal(report.totals.tokensFromActual, 100)
  assert.equal(report.totals.tokensFromEstimate, 0)
  assert.equal(report.totals.unpricedTokens, 0)
  assert.equal(report.totals.pricedTokens, 100)
  assert.equal(report.totals.cost.exactUsd, '0.0002')
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.cost.lowerBound, false)
  assert.deepEqual(report.totals.cost.incompleteReasons, [])
  assert.deepEqual(report.models.map((entry) => entry.model), ['model-a'])
})

test('cost caps use exact fixed-point lower-bound arithmetic and unpriced tokens alone never exhaust', async (t) => {
  const rates = { 'model-a': RATES['model-a'], 'model-b': RATES['model-b'], tiny: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0 } }
  const config = { modelRates: rates, budgets: [{ scope: 'team', id: 'team-cost', maxCostUsd: 0.001 }, { scope: 'team', id: 'team-tiny', maxCostUsd: 0.0000003 }] }
  const { ledger } = await fresh(t, config)

  let result = await ledger.record({ requestId: 'c1', source: 'actual', model: 'model-b', atMs: T0, tokens: { cacheRead: 10000000 }, teamId: 'team-cost', projectId: 'p1' })
  assert.equal(result.code, 'recorded')
  let evaluation = await ledger.evaluate(T0)
  let costScope = scopeOf(evaluation, 'team', 'team-cost')
  assert.equal(costScope.state, 'ok')
  assert.deepEqual(costScope.reasons, [])
  assert.equal(costScope.usage.totalTokens, 10000000)
  assert.equal(costScope.usage.unpricedTokens, 10000000)
  assert.equal(costScope.usage.pricedTokens, 0)
  assert.equal(costScope.usage.cost.exactUsd, '0')
  assert.equal(costScope.usage.cost.valueUsd, 0)
  assert.equal(costScope.usage.cost.complete, false)
  assert.equal(costScope.usage.cost.lowerBound, true)
  assert.deepEqual(costScope.usage.cost.incompleteReasons, ['unpriced_tokens'])
  assert.equal(costScope.budget.maxCostUsd, 0.001)
  assert.equal(costScope.budget.maxCostUsdExact, '0.001')
  assert.equal(costScope.budget.warningRatio, 0.8)
  assert.equal(costScope.budget.maxTokens, null)
  assert.deepEqual(evaluation.actions, [])
  assert.equal(evaluation.summary.ok, 2)

  await ledger.record({ requestId: 'c2', source: 'actual', model: 'model-a', atMs: T0 + 1, tokens: { output: 40 }, teamId: 'team-cost', projectId: 'p1' })
  evaluation = await ledger.evaluate(T0)
  costScope = scopeOf(evaluation, 'team', 'team-cost')
  assert.equal(costScope.state, 'ok')
  assert.equal(costScope.usage.cost.exactUsd, '0.0004')
  assert.equal(costScope.usage.cost.valueUsd, 0.0004)
  assert.equal(costScope.usage.unpricedTokens, 10000000)
  assert.equal(costScope.usage.pricedTokens, 40)
  assert.equal(costScope.usage.cost.lowerBound, true)

  await ledger.record({ requestId: 'c3', source: 'actual', model: 'model-a', atMs: T0 + 2, tokens: { output: 40 }, teamId: 'team-cost', projectId: 'p1' })
  evaluation = await ledger.evaluate(T0 + 10)
  costScope = scopeOf(evaluation, 'team', 'team-cost')
  assert.equal(costScope.state, 'warning')
  assert.deepEqual(costScope.reasons, ['cost'])
  assert.deepEqual(costScope.warningReasons, ['cost'])
  assert.deepEqual(costScope.exhaustedReasons, [])
  assert.equal(costScope.usage.cost.exactUsd, '0.0008')
  assert.equal(evaluation.actions.length, 1)
  let action = evaluation.actions[0]
  assert.equal(action.kind, 'notify')
  assert.equal(action.scope, 'team')
  assert.equal(action.scopeId, 'team-cost')
  assert.equal(action.ruleId, 'team-cost')
  assert.equal(action.state, 'warning')
  assert.deepEqual(action.reasons, ['cost'])
  assert.equal(action.evaluatedAtMs, T0 + 10)
  assert.equal(action.suggestedModel, null)
  assert.equal(action.summary, 'team:team-cost warning (cost): rate-card USD lower bound 0.0008/0.001; action notify: notify')
  assert.equal(action.id, 'usage-budget:team:team-cost:team-cost:warning:notify')
  assert.ok(!action.summary.includes('billed'))

  await ledger.record({ requestId: 'c4', source: 'actual', model: 'model-a', atMs: T0 + 3, tokens: { output: 19 }, teamId: 'team-cost', projectId: 'p1' })
  evaluation = await ledger.evaluate(T0)
  costScope = scopeOf(evaluation, 'team', 'team-cost')
  assert.equal(costScope.state, 'warning')
  assert.equal(costScope.usage.cost.exactUsd, '0.00099')
  assert.equal(evaluation.actions.length, 1)

  await ledger.record({ requestId: 'c5', source: 'actual', model: 'model-a', atMs: T0 + 4, tokens: { output: 1 }, teamId: 'team-cost', projectId: 'p1' })
  evaluation = await ledger.evaluate(T0 + 20)
  costScope = scopeOf(evaluation, 'team', 'team-cost')
  assert.equal(costScope.state, 'exhausted')
  assert.deepEqual(costScope.reasons, ['cost'])
  assert.deepEqual(costScope.exhaustedReasons, ['cost'])
  assert.deepEqual(costScope.warningReasons, [])
  assert.equal(costScope.usage.cost.exactUsd, '0.001')
  assert.equal(costScope.usage.cost.valueUsd, 0.001)
  assert.equal(costScope.usage.cost.lowerBound, true)
  assert.equal(costScope.usage.cost.isBilled, false)
  assert.equal(evaluation.state, 'exhausted')
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause'])
  for (const exhaustedAction of evaluation.actions) {
    assert.equal(exhaustedAction.state, 'exhausted')
    assert.equal(exhaustedAction.scopeId, 'team-cost')
    assert.deepEqual(exhaustedAction.reasons, ['cost'])
    assert.equal(exhaustedAction.evaluatedAtMs, T0 + 20)
    assert.match(exhaustedAction.summary, /^team:team-cost exhausted \(cost\): rate-card USD lower bound 0\.001\/0\.001; action /)
    assert.ok(!exhaustedAction.summary.includes('billed'))
  }

  // Fixed-point precision: 0.1 USD/M * 2 tokens = 0.0000002; warning edge 0.00000024; cap 0.0000003 at 3 tokens.
  await ledger.record({ requestId: 't1', source: 'actual', model: 'tiny', atMs: T0 + 5, tokens: { input: 2 }, teamId: 'team-tiny', projectId: 'p-tiny' })
  evaluation = await ledger.evaluate(T0)
  let tiny = scopeOf(evaluation, 'team', 'team-tiny')
  assert.equal(tiny.state, 'ok')
  assert.equal(tiny.usage.cost.exactUsd, '0.0000002')
  assert.equal(tiny.usage.cost.valueUsd, 0.0000002)
  assert.equal(tiny.usage.cost.complete, true)
  assert.equal(tiny.usage.cost.lowerBound, false)
  assert.equal(tiny.budget.maxCostUsdExact, '0.0000003')
  await ledger.record({ requestId: 't2', source: 'actual', model: 'tiny', atMs: T0 + 6, tokens: { input: 1 }, teamId: 'team-tiny', projectId: 'p-tiny' })
  evaluation = await ledger.evaluate(T0 + 30)
  tiny = scopeOf(evaluation, 'team', 'team-tiny')
  assert.equal(tiny.state, 'exhausted')
  assert.deepEqual(tiny.reasons, ['cost'])
  assert.equal(tiny.usage.cost.exactUsd, '0.0000003')
  assert.equal(tiny.usage.cost.complete, true)
  assert.equal(tiny.usage.cost.isBilled, false)
  assert.equal(tiny.usage.pricedTokens, 3)
  assert.equal(tiny.usage.unpricedTokens, 0)
  const tinyActions = evaluation.actions.filter((entry) => entry.scopeId === 'team-tiny')
  assert.deepEqual(actionKinds(tinyActions), ['notify', 'pause'])
  assert.match(tinyActions[0].summary, /rate-card USD estimate 0\.0000003\/0\.0000003/)
  assert.equal(tinyActions[0].id, 'usage-budget:team:team-tiny:team-tiny:exhausted:notify')
})

test('token warning and exhaustion boundaries are exact and combine reasons in canonical order', async (t) => {
  const config = {
    modelRates: { 'model-x': { inputUsdPerMillion: 1, outputUsdPerMillion: 0 } },
    budgets: [{ scope: 'team', id: 'team-a', maxTokens: 100, maxCostUsd: 0.0001 }],
  }
  const { ledger } = await fresh(t, config)
  const add = (id, count, offset) => ledger.record({ requestId: id, source: 'actual', model: 'model-x', atMs: T0 + offset, tokens: { input: count }, teamId: 'team-a', projectId: 'p1' })

  await add('a1', 79, 0)
  let evaluation = await ledger.evaluate(T0 + 100)
  let scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'ok')
  assert.deepEqual(scope.reasons, [])
  assert.deepEqual(evaluation.actions, [])
  assert.equal(scope.usage.cost.exactUsd, '0.000079')

  await add('a2', 1, 1)
  evaluation = await ledger.evaluate(T0 + 101)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'warning')
  assert.deepEqual(scope.reasons, ['token', 'cost'])
  assert.deepEqual(scope.warningReasons, ['token', 'cost'])
  assert.deepEqual(scope.exhaustedReasons, [])
  assert.equal(scope.usage.cost.exactUsd, '0.00008')
  assert.equal(scope.usage.cost.complete, true)
  assert.equal(scope.usage.cost.lowerBound, false)
  assert.deepEqual(actionKinds(evaluation.actions), ['notify'])
  assert.deepEqual(evaluation.actions[0].reasons, ['token', 'cost'])
  assert.equal(evaluation.actions[0].summary, 'team:team-a warning (token+cost): tokens 80/100, rate-card USD estimate 0.00008/0.0001; action notify: notify')

  await add('a3', 19, 2)
  evaluation = await ledger.evaluate(T0 + 102)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'warning')
  assert.equal(scope.usage.totalTokens, 99)
  assert.equal(scope.usage.cost.exactUsd, '0.000099')
  assert.deepEqual(actionKinds(evaluation.actions), ['notify'])

  await add('a4', 1, 3)
  evaluation = await ledger.evaluate(T0 + 103)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'exhausted')
  assert.deepEqual(scope.reasons, ['token', 'cost'])
  assert.deepEqual(scope.exhaustedReasons, ['token', 'cost'])
  assert.deepEqual(scope.warningReasons, [])
  assert.equal(scope.usage.totalTokens, 100)
  assert.equal(scope.usage.cost.exactUsd, '0.0001')
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause'])
  assert.equal(evaluation.actions[0].summary, 'team:team-a exhausted (token+cost): tokens 100/100, rate-card USD estimate 0.0001/0.0001; action notify: notify')
  assert.equal(evaluation.actions[1].summary, 'team:team-a exhausted (token+cost): tokens 100/100, rate-card USD estimate 0.0001/0.0001; action pause: pause scope')

  await add('a5', 1, 4)
  evaluation = await ledger.evaluate(T0 + 104)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'exhausted')
  assert.equal(scope.usage.totalTokens, 101)
  assert.deepEqual(scope.reasons, ['token', 'cost'])

  const tokenOnly = await fresh(t, { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 100 }], warningRatio: 0.5 })
  const add2 = (id, count, offset) => tokenOnly.ledger.record({ requestId: id, source: 'actual', model: 'any-model', atMs: T0 + offset, tokens: { input: count }, teamId: 'team-a', projectId: 'p1' })
  await add2('b1', 49, 0)
  evaluation = await tokenOnly.ledger.evaluate(T0 + 10)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'ok')
  assert.deepEqual(scope.reasons, [])
  assert.equal(scope.usage.cost.exactUsd, null)
  await add2('b2', 1, 1)
  evaluation = await tokenOnly.ledger.evaluate(T0 + 11)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'warning')
  assert.deepEqual(scope.reasons, ['token'])
  assert.deepEqual(scope.warningReasons, ['token'])
  assert.deepEqual(scope.usage.cost.incompleteReasons, ['no_explicit_rates'])
  assert.equal(scope.usage.cost.lowerBound, true)
  assert.deepEqual(actionKinds(evaluation.actions), ['notify'])
  assert.equal(evaluation.actions[0].summary, 'team:team-a warning (token): tokens 50/100; action notify: notify')
  await add2('b3', 49, 2)
  evaluation = await tokenOnly.ledger.evaluate(T0 + 12)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'warning')
  assert.equal(scope.usage.totalTokens, 99)
  await add2('b4', 1, 3)
  evaluation = await tokenOnly.ledger.evaluate(T0 + 13)
  scope = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(scope.state, 'exhausted')
  assert.deepEqual(scope.reasons, ['token'])
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause'])
  assert.equal(evaluation.actions[0].summary, 'team:team-a exhausted (token): tokens 100/100; action notify: notify')
})

test('action policy is configurable, canonically ordered and the downgrade hook only suggests a model', async (t) => {
  const config = {
    modelRates: RATES,
    budgets: [
      { scope: 'project', id: 'proj-silent', maxTokens: 10, onWarning: [], onExhausted: [] },
      { scope: 'team', id: 'team-a', maxTokens: 10, downgradeModel: 'model-b', onWarning: ['notify'], onExhausted: ['stop', 'notify', 'downgrade_model', 'pause'] },
      { scope: 'day', id: 'default', maxTokens: 100 },
    ],
  }
  const { ledger } = await fresh(t, config)
  const add = (id, count, offset) => ledger.record({ requestId: id, source: 'actual', model: 'model-a', atMs: T0 + offset, tokens: { input: count }, teamId: 'team-a', projectId: 'proj-silent' })
  await add('w1', 4, 0)
  await add('w2', 4, 1)

  let evaluation = await ledger.evaluate(T0 + 2)
  assert.deepEqual(evaluation.scopes.map((view) => view.scope + ':' + view.scopeId), ['team:team-a', 'project:proj-silent', 'day:' + DAY1])
  assert.deepEqual(evaluation.summary, { ok: 1, warning: 2, exhausted: 0 })
  assert.equal(evaluation.state, 'warning')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').state, 'warning')
  assert.equal(scopeOf(evaluation, 'project', 'proj-silent').state, 'warning')
  assert.equal(scopeOf(evaluation, 'project', 'proj-silent').ruleId, 'proj-silent')
  assert.equal(scopeOf(evaluation, 'day', DAY1).state, 'ok')
  assert.equal(evaluation.actions.length, 1)
  let action = evaluation.actions[0]
  assert.equal(action.id, 'usage-budget:team:team-a:team-a:warning:notify')
  assert.equal(action.kind, 'notify')
  assert.equal(action.state, 'warning')
  assert.deepEqual(action.reasons, ['token'])
  assert.equal(action.suggestedModel, null)
  assert.equal(action.evaluatedAtMs, T0 + 2)
  assert.equal(action.summary, 'team:team-a warning (token): tokens 8/10; action notify: notify')

  await add('w3', 2, 3)
  evaluation = await ledger.evaluate(T0 + 4)
  assert.deepEqual(evaluation.summary, { ok: 1, warning: 0, exhausted: 2 })
  assert.equal(evaluation.state, 'exhausted')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').state, 'exhausted')
  assert.equal(scopeOf(evaluation, 'project', 'proj-silent').state, 'exhausted')
  assert.equal(scopeOf(evaluation, 'day', DAY1).state, 'ok')
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause', 'stop', 'downgrade_model'])
  assert.deepEqual(evaluation.actions.map((entry) => entry.suggestedModel), [null, null, null, 'model-b'])
  assert.deepEqual(evaluation.actions.map((entry) => entry.id), [
    'usage-budget:team:team-a:team-a:exhausted:notify',
    'usage-budget:team:team-a:team-a:exhausted:pause',
    'usage-budget:team:team-a:team-a:exhausted:stop',
    'usage-budget:team:team-a:team-a:exhausted:downgrade_model',
  ])
  for (const entry of evaluation.actions) {
    assert.equal(entry.state, 'exhausted')
    assert.deepEqual(entry.reasons, ['token'])
    assert.equal(entry.scope, 'team')
    assert.equal(entry.scopeId, 'team-a')
    assert.equal(entry.ruleId, 'team-a')
    assert.equal(entry.evaluatedAtMs, T0 + 4)
  }
  assert.equal(evaluation.actions[0].summary, 'team:team-a exhausted (token): tokens 10/10; action notify: notify')
  assert.equal(evaluation.actions[1].summary, 'team:team-a exhausted (token): tokens 10/10; action pause: pause scope')
  assert.equal(evaluation.actions[2].summary, 'team:team-a exhausted (token): tokens 10/10; action stop: stop scope')
  assert.equal(evaluation.actions[3].summary, 'team:team-a exhausted (token): tokens 10/10; action downgrade_model: downgrade model to model-b')

  const ticked = await ledger.tick(T0 + 10)
  assert.equal(ticked.nowMs, T0 + 10)
  assert.deepEqual(ticked.actions.map((entry) => entry.id), evaluation.actions.map((entry) => entry.id))
  assert.deepEqual(ticked.actions.map((entry) => entry.suggestedModel), [null, null, null, 'model-b'])
  for (const entry of ticked.actions) assert.equal(entry.evaluatedAtMs, T0 + 10)
  const later = await ledger.evaluate(T0 + 20)
  assert.deepEqual(later.actions.map((entry) => entry.id), evaluation.actions.map((entry) => entry.id))
  for (const entry of later.actions) assert.equal(entry.evaluatedAtMs, T0 + 20)

  // Advisory only: the ledger never switches a model or mutates usage on its own.
  const report = await ledger.report(T0 + 20)
  assert.equal(report.totals.requestCount, 3)
  assert.equal(report.totals.totalTokens, 10)
  assert.equal(report.totals.cost.exactUsd, '0.00002')
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.cost.lowerBound, false)
  assert.equal(report.requests.every((request) => request.model === 'model-a'), true)
  assert.equal(report.requests.every((request) => request.tokens.input <= 4), true)
  assert.deepEqual(report.models.map((entry) => entry.model), ['model-a'])
  assert.deepEqual(report.actions.map((entry) => entry.id), evaluation.actions.map((entry) => entry.id))
})

test('multi-scope aggregation covers team, project and day rules with specific-day override', async (t) => {
  const config = {
    budgets: [
      { scope: 'day', id: 'default', maxTokens: 700 },
      { scope: 'project', id: 'p2', maxTokens: 250 },
      { scope: 'team', id: 'beta', maxTokens: 500 },
      { scope: 'day', id: '2026-01-16', maxTokens: 250 },
      { scope: 'project', id: 'p1', maxTokens: 900 },
      { scope: 'team', id: 'alpha', maxTokens: 1000 },
    ],
  }
  const { ledger } = await fresh(t, config)
  const add = (requestId, teamId, projectId, atMs, input) => ledger.record({ requestId, source: 'actual', model: 'm', atMs, tokens: { input }, teamId, projectId })
  assert.equal((await add('m1', 'alpha', 'p1', T0, 300)).code, 'recorded')
  assert.equal((await add('m2', 'alpha', 'p2', T0 + 1, 200)).code, 'recorded')
  assert.equal((await add('m3', 'beta', 'p1', T0 + 2, 150)).code, 'recorded')
  assert.equal((await add('m4', 'beta', 'p1', T1, 160)).code, 'recorded')
  assert.equal((await add('m5', 'alpha', 'p1', T1 + 5, 100)).code, 'recorded')

  const day1Now = T0 + 100
  let evaluation = await ledger.evaluate(day1Now)
  assert.equal(evaluation.activeDay, DAY1)
  assert.deepEqual(evaluation.scopes.map((view) => view.scope + ':' + view.scopeId), ['team:alpha', 'team:beta', 'project:p1', 'project:p2', 'day:' + DAY1])
  const alpha = scopeOf(evaluation, 'team', 'alpha')
  const beta = scopeOf(evaluation, 'team', 'beta')
  const p1 = scopeOf(evaluation, 'project', 'p1')
  const p2 = scopeOf(evaluation, 'project', 'p2')
  const day1 = scopeOf(evaluation, 'day', DAY1)
  assert.deepEqual([alpha.usage.totalTokens, alpha.state, alpha.reasons], [600, 'ok', []])
  assert.equal(alpha.ruleId, 'alpha')
  assert.deepEqual([beta.usage.totalTokens, beta.state, beta.reasons], [310, 'ok', []])
  assert.deepEqual([p1.usage.totalTokens, p1.state, p1.reasons], [710, 'ok', []])
  assert.deepEqual([p2.usage.totalTokens, p2.state, p2.reasons], [200, 'warning', ['token']])
  assert.deepEqual(p2.warningReasons, ['token'])
  assert.deepEqual(p2.exhaustedReasons, [])
  assert.equal(p1.usage.requestCount, 4)
  assert.equal(p1.usage.actualRequestCount, 4)
  assert.equal(p2.usage.requestCount, 1)
  assert.deepEqual([day1.usage.totalTokens, day1.ruleId, day1.state, day1.reasons], [650, 'default', 'warning', ['token']])
  assert.equal(day1.usage.requestCount, 3)
  assert.equal(day1.active, true)
  assert.equal(alpha.active, true)
  for (const view of evaluation.scopes) {
    assert.equal(view.usage.unpricedTokens, view.usage.totalTokens)
    assert.equal(view.usage.pricedTokens, 0)
    assert.equal(view.usage.cost.exactUsd, null)
    assert.equal(view.usage.cost.lowerBound, true)
    assert.deepEqual(view.usage.cost.incompleteReasons, ['no_explicit_rates'])
    assert.equal(view.usage.cost.isBilled, false)
  }
  assert.deepEqual(evaluation.summary, { ok: 3, warning: 2, exhausted: 0 })
  assert.equal(evaluation.state, 'warning')
  assert.deepEqual(evaluation.actions.map((entry) => entry.id), ['usage-budget:project:p2:p2:warning:notify', 'usage-budget:day:' + DAY1 + ':default:warning:notify'])
  assert.deepEqual(evaluation.actions.map((entry) => entry.scope + ':' + entry.scopeId), ['project:p2', 'day:' + DAY1])
  assert.equal(evaluation.actions[0].summary, 'project:p2 warning (token): tokens 200/250; action notify: notify')
  assert.equal(evaluation.actions[1].summary, 'day:' + DAY1 + ' warning (token): tokens 650/700; action notify: notify')
  for (const entry of evaluation.actions) {
    assert.equal(entry.evaluatedAtMs, day1Now)
    assert.equal(entry.state, 'warning')
    assert.deepEqual(entry.reasons, ['token'])
    assert.equal(entry.suggestedModel, null)
  }

  const day2Now = T1 + 1000
  evaluation = await ledger.evaluate(day2Now)
  assert.equal(evaluation.activeDay, DAY2)
  assert.deepEqual(evaluation.scopes.map((view) => view.scope + ':' + view.scopeId), ['team:alpha', 'team:beta', 'project:p1', 'project:p2', 'day:' + DAY2])
  assert.deepEqual([scopeOf(evaluation, 'team', 'alpha').usage.totalTokens, scopeOf(evaluation, 'team', 'alpha').state], [600, 'ok'])
  assert.deepEqual([scopeOf(evaluation, 'team', 'beta').usage.totalTokens, scopeOf(evaluation, 'team', 'beta').state], [310, 'ok'])
  assert.deepEqual([scopeOf(evaluation, 'project', 'p1').usage.totalTokens, scopeOf(evaluation, 'project', 'p1').state], [710, 'ok'])
  assert.deepEqual([scopeOf(evaluation, 'project', 'p2').usage.totalTokens, scopeOf(evaluation, 'project', 'p2').state, scopeOf(evaluation, 'project', 'p2').reasons], [200, 'warning', ['token']])
  const day2 = scopeOf(evaluation, 'day', DAY2)
  assert.equal(day2.ruleId, '2026-01-16')
  assert.deepEqual([day2.usage.totalTokens, day2.state, day2.reasons], [260, 'exhausted', ['token']])
  assert.deepEqual(day2.exhaustedReasons, ['token'])
  assert.deepEqual(day2.warningReasons, [])
  assert.equal(day2.usage.requestCount, 2)
  assert.deepEqual(evaluation.summary, { ok: 3, warning: 1, exhausted: 1 })
  assert.equal(evaluation.state, 'exhausted')
  assert.deepEqual(evaluation.actions.map((entry) => entry.id), [
    'usage-budget:project:p2:p2:warning:notify',
    'usage-budget:day:' + DAY2 + ':2026-01-16:exhausted:notify',
    'usage-budget:day:' + DAY2 + ':2026-01-16:exhausted:pause',
  ])
  assert.deepEqual(evaluation.actions.map((entry) => entry.kind), ['notify', 'notify', 'pause'])
  assert.deepEqual(evaluation.actions.map((entry) => entry.state), ['warning', 'exhausted', 'exhausted'])
  assert.equal(evaluation.actions[1].summary, 'day:' + DAY2 + ' exhausted (token): tokens 260/250; action notify: notify')
  assert.equal(evaluation.actions[2].summary, 'day:' + DAY2 + ' exhausted (token): tokens 260/250; action pause: pause scope')
  for (const entry of evaluation.actions) {
    assert.equal(entry.evaluatedAtMs, day2Now)
    assert.equal(entry.suggestedModel, null)
  }

  const report = await ledger.report(day2Now)
  assert.equal(report.generatedAtMs, day2Now)
  assert.equal(report.activeDay, DAY2)
  assert.deepEqual(report.days.map((entry) => entry.day), [DAY1, DAY2])
  assert.deepEqual(report.days.map((entry) => entry.active), [false, true])
  const reportDay1 = report.days[0]
  const reportDay2 = report.days[1]
  assert.equal(reportDay1.usage.totalTokens, 650)
  assert.equal(reportDay1.usage.requestCount, 3)
  assert.equal(reportDay1.budget.scope, 'day')
  assert.equal(reportDay1.budget.scopeId, DAY1)
  assert.equal(reportDay1.budget.ruleId, 'default')
  assert.equal(reportDay1.budget.active, false)
  assert.equal(reportDay1.budget.state, 'warning')
  assert.deepEqual(reportDay1.budget.reasons, ['token'])
  assert.equal(reportDay2.usage.totalTokens, 260)
  assert.equal(reportDay2.usage.requestCount, 2)
  assert.equal(reportDay2.budget.scopeId, DAY2)
  assert.equal(reportDay2.budget.ruleId, '2026-01-16')
  assert.equal(reportDay2.budget.active, true)
  assert.equal(reportDay2.budget.state, 'exhausted')
  assert.deepEqual(reportDay2.budget.reasons, ['token'])
  assert.deepEqual(report.activeScopes, evaluation.scopes)
  assert.deepEqual(report.actions, evaluation.actions)
  assert.equal(report.state, 'exhausted')
  assert.deepEqual(report.summary, { ok: 3, warning: 1, exhausted: 1 })
  assert.equal(report.totals.requestCount, 5)
  assert.equal(report.totals.totalTokens, 910)
  assert.equal(report.totals.actualRequestCount, 5)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.deepEqual(report.totals.tokensByCategory, { input: 910, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.totals.unpricedTokens, 910)
  assert.equal(report.totals.pricedTokens, 0)
  assert.equal(report.totals.cost.exactUsd, null)
  assert.equal(report.totals.cost.lowerBound, true)
  assert.equal(report.totals.cost.complete, false)
  assert.equal(report.totals.cost.isBilled, false)
  assert.deepEqual(report.models.map((entry) => entry.model), ['m'])
  assert.equal(report.models[0].usage.totalTokens, 910)
  assert.deepEqual(report.requests.map((entry) => entry.requestId), ['m1', 'm2', 'm3', 'm4', 'm5'])
  assert.deepEqual(report.requests.map((entry) => entry.day), [DAY1, DAY1, DAY1, DAY2, DAY2])
})

test('UTC day boundary rolls day scopes over and the logical clock is monotonic', async (t) => {
  const { ledger, filePath } = await fresh(t, { budgets: [{ scope: 'day', id: 'default', maxTokens: 100 }] })
  const endOfDay1 = T1 - 1
  assert.equal((await ledger.record({ requestId: 'd1', source: 'actual', model: 'm', atMs: endOfDay1, tokens: { input: 100 }, teamId: 'team-a' })).code, 'recorded')
  assert.equal((await ledger.record({ requestId: 'd2', source: 'actual', model: 'm', atMs: T1, tokens: { input: 1 }, teamId: 'team-z' })).code, 'recorded')

  let evaluation = await ledger.evaluate(endOfDay1)
  assert.deepEqual([evaluation.requestedNowMs, evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted, evaluation.activeDay], [endOfDay1, 0, endOfDay1, false, DAY1])
  assert.equal(evaluation.scopes.length, 1)
  let day = evaluation.scopes[0]
  assert.deepEqual([day.scope, day.scopeId, day.ruleId, day.state, day.reasons], ['day', DAY1, 'default', 'exhausted', ['token']])
  assert.equal(day.usage.totalTokens, 100)
  assert.equal(day.usage.requestCount, 1)
  assert.deepEqual(evaluation.summary, { ok: 0, warning: 0, exhausted: 1 })
  assert.equal(evaluation.state, 'exhausted')
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause'])
  assert.deepEqual(evaluation.actions.map((entry) => entry.id), ['usage-budget:day:' + DAY1 + ':default:exhausted:notify', 'usage-budget:day:' + DAY1 + ':default:exhausted:pause'])
  for (const entry of evaluation.actions) assert.equal(entry.evaluatedAtMs, endOfDay1)
  const bytesAfterEvaluate = await readFile(filePath, 'utf8')
  assert.equal(JSON.parse(bytesAfterEvaluate).state.clockMs, 0)

  let report = await ledger.report(endOfDay1)
  assert.equal(report.generatedAtMs, endOfDay1)
  assert.equal(report.clockAdjusted, false)
  assert.equal(report.activeDay, DAY1)

  // Tick at exact UTC midnight: the previous day's exhausted scope is no longer active and needs no action.
  evaluation = await ledger.tick(T1)
  assert.deepEqual([evaluation.requestedNowMs, evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted, evaluation.activeDay], [T1, 0, T1, false, DAY2])
  assert.equal(evaluation.scopes.length, 1)
  day = evaluation.scopes[0]
  assert.deepEqual([day.scopeId, day.ruleId, day.state, day.reasons], [DAY2, 'default', 'ok', []])
  assert.equal(day.usage.totalTokens, 1)
  assert.equal(day.usage.requestCount, 1)
  assert.deepEqual(evaluation.summary, { ok: 1, warning: 0, exhausted: 0 })
  assert.deepEqual(evaluation.actions, [])
  assert.equal(evaluation.state, 'ok')
  assert.equal(JSON.parse(await readFile(filePath, 'utf8')).state.clockMs, T1)

  // A backwards tick is clamped to the persisted high-water mark.
  const bytesAtClock = await readFile(filePath, 'utf8')
  evaluation = await ledger.tick(endOfDay1)
  assert.deepEqual([evaluation.requestedNowMs, evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted, evaluation.activeDay], [endOfDay1, T1, T1, true, DAY2])
  assert.deepEqual(evaluation.actions, [])
  assert.equal(evaluation.scopes[0].usage.totalTokens, 1)
  assert.equal(await readFile(filePath, 'utf8'), bytesAtClock)

  // evaluate is read-only: a future evaluation never advances the persisted clock.
  evaluation = await ledger.evaluate(T1 + 1000)
  assert.deepEqual([evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted], [T1, T1 + 1000, false])
  report = await ledger.report(T1)
  assert.equal(report.generatedAtMs, T1)
  assert.equal(report.requestedNowMs, T1)
  assert.equal(report.clockAdjusted, false)
  assert.equal(await readFile(filePath, 'utf8'), bytesAtClock)

  evaluation = await ledger.evaluate(endOfDay1)
  assert.deepEqual([evaluation.requestedNowMs, evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted, evaluation.activeDay], [endOfDay1, T1, T1, true, DAY2])
  assert.deepEqual(actionKinds(evaluation.actions), [])
  assert.equal(evaluation.state, 'ok')

  report = await ledger.report(endOfDay1)
  assert.equal(report.generatedAtMs, T1)
  assert.equal(report.requestedNowMs, endOfDay1)
  assert.equal(report.clockAdjusted, true)
  assert.equal(report.activeDay, DAY2)
  assert.equal(report.state, 'ok')
  assert.deepEqual(report.actions, [])
  assert.deepEqual(report.days.map((entry) => entry.day), [DAY1, DAY2])
  assert.deepEqual(report.days.map((entry) => entry.active), [false, true])
  assert.equal(report.days[0].usage.totalTokens, 100)
  assert.equal(report.days[0].budget.state, 'exhausted')
  assert.equal(report.days[0].budget.active, false)
  assert.equal(report.days[0].budget.scopeId, DAY1)
  assert.equal(report.days[1].usage.totalTokens, 1)
  assert.equal(report.days[1].budget.state, 'ok')
  assert.equal(report.days[1].budget.active, true)
  assert.equal(report.days[1].budget.scopeId, DAY2)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.totals.totalTokens, 101)

  evaluation = await ledger.tick(T1 + 1000)
  assert.deepEqual([evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted], [T1, T1 + 1000, false])
  report = await ledger.report(T1)
  assert.equal(report.generatedAtMs, T1 + 1000)
  assert.equal(report.requestedNowMs, T1)
  assert.equal(report.clockAdjusted, true)
})

test('a late actual is pinned to the estimate accounting day so totals never cross day boundaries', async (t) => {
  const { ledger } = await fresh(t, { budgets: [{ scope: 'day', id: 'default', maxTokens: 100 }] })
  const estimateAt = T1 - 10_000
  const actualAt = T1 + 10_000
  assert.equal(usageUtcDay(estimateAt), DAY1)
  assert.equal(usageUtcDay(actualAt), DAY2)
  let result = await ledger.record({ requestId: 'late', source: 'estimate', model: 'm', atMs: estimateAt, tokens: { input: 60 }, teamId: 'team-a' })
  assert.equal(result.code, 'recorded')
  result = await ledger.record({ requestId: 'late', source: 'actual', model: 'm', atMs: actualAt, tokens: { input: 120 }, teamId: 'team-a' })
  assert.equal(result.code, 'reconciled')
  assert.equal(result.request.source, 'actual')
  assert.equal(result.request.atMs, estimateAt)
  assert.equal(result.request.updatedAtMs, actualAt)
  assert.equal(result.request.day, DAY1)
  assert.equal(result.request.totalTokens, 120)

  const evaluation = await ledger.evaluate(actualAt)
  assert.equal(evaluation.activeDay, DAY2)
  assert.equal(evaluation.scopes.length, 1)
  assert.equal(evaluation.scopes[0].scopeId, DAY2)
  assert.equal(evaluation.scopes[0].usage.totalTokens, 0)
  assert.equal(evaluation.scopes[0].state, 'ok')
  assert.deepEqual(evaluation.actions, [])
  const report = await ledger.report(actualAt)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 120)
  assert.equal(report.totals.tokensFromActual, 120)
  assert.equal(report.totals.tokensFromEstimate, 0)
  assert.deepEqual(report.days.map((entry) => entry.day), [DAY1, DAY2])
  assert.equal(report.days[0].active, false)
  assert.equal(report.days[0].usage.totalTokens, 120)
  assert.equal(report.days[0].budget.state, 'exhausted')
  assert.deepEqual(report.days[0].budget.reasons, ['token'])
  assert.equal(report.days[1].active, true)
  assert.equal(report.days[1].usage.totalTokens, 0)
  assert.equal(report.days[1].budget.state, 'ok')
})

test('restart and resume preserve caps, logical clock, source replacement and deterministic reports; config mismatch refuses reset', async (t) => {
  const config = { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 100 }], modelRates: RATES, warningRatio: 0.8 }
  const { filePath, ledger } = await fresh(t, config)
  let result = await ledger.record({ requestId: 'r1', source: 'actual', model: 'model-a', atMs: T0, tokens: { input: 79 }, teamId: 'team-a', projectId: 'proj-x' })
  assert.equal(result.code, 'recorded')
  let evaluation = await ledger.evaluate(T0)
  assert.equal(evaluation.state, 'ok')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').usage.totalTokens, 79)

  const resumedOnce = await UsageBudgetLedger.open({ filePath })
  assert.equal(resumedOnce.filePath, ledger.filePath)
  assert.deepEqual(await resumedOnce.evaluate(T0), evaluation)

  result = await resumedOnce.record({ requestId: 'r2', source: 'actual', model: 'model-a', atMs: T0 + 1, tokens: { input: 1 }, teamId: 'team-a', projectId: 'proj-x' })
  assert.equal(result.code, 'recorded')
  evaluation = await resumedOnce.evaluate(T0 + 1)
  assert.equal(evaluation.state, 'warning')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').usage.totalTokens, 80)
  assert.deepEqual(scopeOf(evaluation, 'team', 'team-a').reasons, ['token'])
  assert.deepEqual(evaluation.summary, { ok: 0, warning: 1, exhausted: 0 })
  const ticked = await resumedOnce.tick(T0 + 10)
  assert.equal(ticked.nowMs, T0 + 10)
  assert.deepEqual(actionKinds(ticked.actions), ['notify'])
  assert.equal(ticked.actions[0].id, 'usage-budget:team:team-a:team-a:warning:notify')

  const resumedTwice = await UsageBudgetLedger.open({ filePath })
  evaluation = await resumedTwice.evaluate(T0 + 10)
  assert.deepEqual([evaluation.requestedNowMs, evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted], [T0 + 10, T0 + 10, T0 + 10, false])
  assert.equal(evaluation.state, 'warning')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').usage.totalTokens, 80)
  assert.deepEqual(evaluation.actions, ticked.actions)
  assert.equal(evaluation.actions[0].evaluatedAtMs, T0 + 10)

  result = await resumedTwice.record({ requestId: 'r3', source: 'actual', model: 'model-a', atMs: T0 + 20, tokens: { input: 20 }, teamId: 'team-a', projectId: 'proj-x' })
  assert.equal(result.code, 'recorded')
  const resumedThird = await UsageBudgetLedger.open({ filePath })
  result = await resumedThird.record({ requestId: 'r3', source: 'actual', model: 'model-a', atMs: T0 + 30, tokens: { input: 20 }, teamId: 'team-a', projectId: 'proj-x' })
  assert.deepEqual([result.code, result.accepted, result.duplicate], ['duplicate', false, true])
  assert.equal(result.request.updatedAtMs, T0 + 20)

  // Caps are not reset by restart or by replaying retries; a backwards clock request is clamped.
  evaluation = await resumedThird.evaluate(T0 + 5)
  assert.deepEqual([evaluation.requestedNowMs, evaluation.previousNowMs, evaluation.nowMs, evaluation.clockAdjusted], [T0 + 5, T0 + 10, T0 + 10, true])
  assert.equal(evaluation.state, 'exhausted')
  assert.equal(evaluation.activeDay, DAY1)
  assert.equal(evaluation.scopes.length, 1)
  const team = scopeOf(evaluation, 'team', 'team-a')
  assert.equal(team.usage.requestCount, 3)
  assert.equal(team.usage.totalTokens, 100)
  assert.equal(team.usage.actualRequestCount, 3)
  assert.equal(team.usage.estimatedRequestCount, 0)
  assert.deepEqual(team.reasons, ['token'])
  assert.equal(team.usage.cost.exactUsd, '0.0002')
  assert.equal(team.usage.cost.complete, true)
  assert.deepEqual(evaluation.summary, { ok: 0, warning: 0, exhausted: 1 })
  assert.deepEqual(actionKinds(evaluation.actions), ['notify', 'pause'])
  for (const entry of evaluation.actions) {
    assert.equal(entry.state, 'exhausted')
    assert.equal(entry.evaluatedAtMs, T0 + 10)
    assert.deepEqual(entry.reasons, ['token'])
  }
  const stateBeforeBackwardsTick = await readFile(filePath, 'utf8')
  const clampedTick = await resumedThird.tick(T0 + 5)
  assert.deepEqual([clampedTick.requestedNowMs, clampedTick.previousNowMs, clampedTick.nowMs, clampedTick.clockAdjusted, clampedTick.state], [T0 + 5, T0 + 10, T0 + 10, true, 'exhausted'])
  assert.equal(await readFile(filePath, 'utf8'), stateBeforeBackwardsTick)

  const exportedAtT30 = await resumedThird.exportReport(T0 + 30)
  const resumedFourth = await UsageBudgetLedger.open({ filePath })
  const exportedAfterReopen = await resumedFourth.exportReport(T0 + 30)
  assert.equal(exportedAfterReopen, exportedAtT30)
  assert.ok(exportedAtT30.endsWith('\n'))
  assert.equal(exportedAtT30.indexOf('\n'), exportedAtT30.length - 1)
  assert.equal(exportedAtT30, JSON.stringify(await resumedFourth.report(T0 + 30)) + '\n')
  const report = JSON.parse(exportedAtT30)
  assert.equal(report.generatedAtMs, T0 + 30)
  assert.equal(report.previousNowMs, undefined)
  assert.equal(report.state, 'exhausted')
  assert.equal(report.totals.requestCount, 3)
  assert.equal(report.totals.totalTokens, 100)
  assert.deepEqual(report.requests.map((entry) => entry.requestId), ['r1', 'r2', 'r3'])
  assert.deepEqual(report.requests.map((entry) => entry.source), ['actual', 'actual', 'actual'])
  assert.deepEqual(report.requests.map((entry) => entry.atMs), [T0, T0 + 1, T0 + 20])
  assert.deepEqual(report.requests.map((entry) => entry.updatedAtMs), [T0, T0 + 1, T0 + 20])
  assert.equal(report.totals.cost.exactUsd, '0.0002')
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(report.requests[0].day, DAY1)
  assert.deepEqual(report.actions.map((entry) => entry.id), ['usage-budget:team:team-a:team-a:exhausted:notify', 'usage-budget:team:team-a:team-a:exhausted:pause'])

  const stateBytes = await readFile(filePath, 'utf8')
  const raisedCap = { ...config, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }
  await expectError(() => UsageBudgetLedger.open({ filePath, config: raisedCap }), 'config_mismatch', /caps are not reset/)
  await expectError(() => UsageBudgetLedger.open({ filePath, config: { ...config, warningRatio: 0.81 } }), 'config_mismatch')
  await expectError(() => UsageBudgetLedger.open({ filePath, config: { ...config, budgets: [] } }), 'config_mismatch')
  assert.equal(await readFile(filePath, 'utf8'), stateBytes)

  const stillExhausted = await UsageBudgetLedger.open({ filePath })
  evaluation = await stillExhausted.evaluate(T0 + 30)
  assert.equal(evaluation.state, 'exhausted')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').usage.totalTokens, 100)
  assert.equal(scopeOf(evaluation, 'team', 'team-a').budget.maxTokens, 100)

  // Semantically equal configs with different key/field insertion order are accepted on reopen.
  const equivalent = {
    warningRatio: 0.8,
    modelRates: {
      free: { outputUsdPerMillion: 0, inputUsdPerMillion: 0, cacheWriteUsdPerMillion: 0, cacheReadUsdPerMillion: 0 },
      'model-b': { outputUsdPerMillion: 2, inputUsdPerMillion: 0.5 },
      'model-a': { cacheWriteUsdPerMillion: 1.5, inputUsdPerMillion: 2, cacheReadUsdPerMillion: 0.5, outputUsdPerMillion: 10 },
    },
    budgets: [{ onExhausted: ['pause', 'notify'], scope: 'team', maxTokens: 100, id: 'team-a' }],
  }
  const reopenedEquivalent = await UsageBudgetLedger.open({ filePath, config: equivalent })
  evaluation = await reopenedEquivalent.evaluate(T0 + 30)
  assert.equal(evaluation.state, 'exhausted')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').usage.totalTokens, 100)
  assert.equal(await reopenedEquivalent.exportReport(T0 + 30), exportedAtT30)
})

test('corrupt, tampered or structurally invalid stores fail closed and are never overwritten', async (t) => {
  const { ledger, filePath } = await fresh(t, { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }], modelRates: RATES })
  assert.equal((await ledger.record({ requestId: 'r1', source: 'actual', model: 'model-a', atMs: T0, tokens: { input: 100 }, teamId: 'team-a', projectId: 'proj-x' })).code, 'recorded')
  await ledger.tick(T0 + 10)
  const goodText = await readFile(filePath, 'utf8')
  const envelope = JSON.parse(goodText)
  assert.equal(envelope.schema, USAGE_LEDGER_SCHEMA)
  assert.equal(envelope.version, USAGE_LEDGER_VERSION)
  assert.equal(envelope.checksum.algorithm, 'sha256')
  assert.match(envelope.checksum.value, /^[0-9a-f]{64}$/)
  assert.equal(envelope.state.clockMs, T0 + 10)

  const clone = () => JSON.parse(goodText)
  const resign = (parsedEnvelope, stateObject) => {
    const value = createHash('sha256').update(JSON.stringify(stateObject), 'utf8').digest('hex')
    return JSON.stringify({ ...parsedEnvelope, checksum: { algorithm: 'sha256', value }, state: stateObject })
  }
  const badCases = []
  const addBad = (label, text, pattern) => badCases.push({ label, text, pattern })

  addBad('empty file', '', /not valid JSON/)
  addBad('whitespace only', '   \n', /not valid JSON/)
  addBad('non-JSON garbage', 'not json at all', /not valid JSON/)
  addBad('truncated JSON', goodText.slice(0, goodText.length - 10), /not valid JSON/)
  addBad('trailing garbage', goodText + 'x', /not valid JSON/)
  addBad('JSON array', '[]', /plain object/)
  addBad('JSON null', 'null', /plain object/)
  {
    const p = clone(); p.schema = 'other-schema'; addBad('wrong schema', JSON.stringify(p), /schema mismatch/)
  }
  {
    const p = clone(); p.version = 2; addBad('unsupported version', JSON.stringify(p), /unsupported/)
  }
  {
    const p = clone(); p.extra = true; addBad('unknown envelope field', JSON.stringify(p), /envelope/)
  }
  {
    const p = clone(); delete p.checksum; addBad('missing checksum', JSON.stringify(p), /envelope/)
  }
  {
    const p = clone(); p.checksum = { algorithm: 'md5', value: p.checksum.value }; addBad('bad checksum algorithm', JSON.stringify(p), /checksum is malformed/)
  }
  {
    const p = clone(); p.checksum.value = 'xyz'; addBad('malformed checksum value', JSON.stringify(p), /checksum is malformed/)
  }
  {
    const p = clone(); p.checksum.value = '0'.repeat(64); addBad('wrong checksum', JSON.stringify(p), /checksum mismatch/)
  }
  {
    const p = clone(); p.state.requests[0].tokens.input += 1; addBad('tampered token count', JSON.stringify(p), /checksum mismatch/)
  }
  {
    const p = clone(); p.state.clockMs += 1; addBad('tampered clock', JSON.stringify(p), /checksum mismatch/)
  }
  {
    const p = clone(); p.state.config.warningRatio = 0.5; addBad('tampered persisted config', JSON.stringify(p), /checksum mismatch/)
  }
  {
    const p = clone(); p.state.extra = true; const text = resign(p, p.state); addBad('unknown state field with valid checksum', text, /state has missing or unknown fields/)
  }
  {
    const p = clone(); const r = p.state.requests[0]; p.state.requests = [r, { ...r }]; const text = resign(p, p.state); addBad('duplicate stored request with valid checksum', text, /duplicate stored request/)
  }
  {
    const p = clone(); const r = p.state.requests[0]; p.state.requests = [{ ...r, tokens: { ...r.tokens, input: -1 } }]; const text = resign(p, p.state); addBad('negative stored token with valid checksum', text, /non-negative|token/)
  }
  {
    const p = clone(); p.state.requests[0].source = 'estimated'; const text = resign(p, p.state); addBad('invalid stored source with valid checksum', text, /estimate|source/)
  }
  {
    const p = clone(); p.state.requests[0].extra = true; const text = resign(p, p.state); addBad('unknown stored request field with valid checksum', text, /unknown/)
  }
  {
    const p = clone(); p.state.config.warningRatio = 2; const text = resign(p, p.state); addBad('invalid persisted config with valid checksum', text, /persisted configuration is invalid/)
  }
  {
    const p = clone(); p.state.requests = 'none'; const text = resign(p, p.state); addBad('non-array requests with valid checksum', text, /requests must be an array/)
  }

  for (const { label, text, pattern } of badCases) {
    await writeFile(filePath, text, 'utf8')
    await expectError(() => UsageBudgetLedger.open({ filePath }), 'invalid_state', pattern)
    await expectError(() => UsageBudgetLedger.open({ filePath, config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }], modelRates: RATES } }), 'invalid_state', pattern)
    await expectError(() => ledger.record(makeEvent({ requestId: 'probe-' + label })), 'invalid_state', pattern)
    await expectError(() => ledger.evaluate(T0 + 100), 'invalid_state', pattern)
    await expectError(() => ledger.tick(T0 + 100), 'invalid_state', pattern)
    await expectError(() => ledger.report(T0 + 100), 'invalid_state', pattern)
    await expectError(() => ledger.exportReport(T0 + 100), 'invalid_state', pattern)
    assert.equal(await readFile(filePath, 'utf8'), text, 'failed operations must not rewrite the corrupt store: ' + label)
  }

  // Restoring the exact valid bytes recovers the original caps and request; failed probes left no partial state.
  await writeFile(filePath, goodText, 'utf8')
  let report = await ledger.report(T0 + 100)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 100)
  assert.equal(report.generatedAtMs, T0 + 100)
  let result = await ledger.record(makeEvent({ requestId: 'after-restore', atMs: T0 + 101, tokens: { input: 1 } }))
  assert.equal(result.code, 'recorded')
  report = await ledger.report(T0 + 100)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.totals.totalTokens, 101)

  // Atomic-write debris is ignored; successful writes leave exactly one state file and remove their temp/lock files.
  const debris = '.usage-state.json.999999.deadbeef.tmp'
  await writeFile(join(dirname(filePath), debris), '{ partial garbage', 'utf8')
  const reopened = await UsageBudgetLedger.open({ filePath })
  report = await reopened.report(T0 + 100)
  assert.equal(report.totals.requestCount, 2)
  await reopened.record(makeEvent({ requestId: 'after-debris', atMs: T0 + 102, tokens: { input: 2 } }))
  assert.deepEqual(await dirEntries(dirname(filePath)), [debris, basename(filePath)].sort())
  assert.equal(await readFile(join(dirname(filePath), debris), 'utf8'), '{ partial garbage')

  // A store deleted after open is never silently recreated or reset by the existing handle.
  await unlink(filePath)
  await expectError(() => reopened.record(makeEvent({ requestId: 'missing-store' })), 'invalid_state', /missing/)
  await expectError(() => reopened.evaluate(T0 + 200), 'invalid_state', /missing/)
  await expectError(() => reopened.report(T0 + 200), 'invalid_state', /missing/)
  await expectError(() => reopened.tick(T0 + 200), 'invalid_state', /missing/)
  await assert.rejects(stat(filePath), (error) => error.code === 'ENOENT')
})

test('in-process concurrency across two handles serializes every record, deduplicates retries and ticks deterministically', async (t) => {
  const config = { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 100000 }], modelRates: RATES }
  const { dir, filePath, ledger: a } = await fresh(t, config)
  const b = await UsageBudgetLedger.open({ filePath })
  assert.notEqual(a, b)

  const records = []
  for (let i = 0; i < 40; i += 1) {
    records.push({
      requestId: 'conc-' + i,
      source: 'actual',
      model: i % 3 === 0 ? 'model-b' : 'model-a',
      atMs: T0 + i,
      tokens: { input: 10 + i, output: i % 7 },
      teamId: 'team-a',
      projectId: i % 2 === 0 ? 'proj-even' : 'proj-odd',
    })
  }
  const results = await Promise.all(records.map((event, i) => (i % 2 === 0 ? a : b).record(event)))
  for (const result of results) {
    assert.equal(result.code, 'recorded')
    assert.equal(result.accepted, true)
    assert.equal(result.duplicate, false)
  }
  assert.equal(new Set(results.map((result) => result.request.requestId)).size, 40)
  let report = await a.report(T0 + 1000)
  assert.equal(report.totals.requestCount, 40)
  assert.equal(report.totals.actualRequestCount, 40)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.equal(report.totals.totalTokens, 1295)
  assert.deepEqual(report.totals.tokensByCategory, { input: 1180, output: 115, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.totals.unpricedTokens, 0)
  assert.equal(report.totals.pricedTokens, 1295)
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.cost.lowerBound, false)
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(new Set(report.requests.map((request) => request.requestId)).size, 40)
  assert.deepEqual(report.totals, (await b.report(T0 + 1000)).totals)
  assert.deepEqual(report.requests, (await b.report(T0 + 1000)).requests)

  const racePayload = { requestId: 'race-same', source: 'actual', model: 'model-a', atMs: T0 + 50, tokens: { input: 7 }, teamId: 'team-a', projectId: 'proj-race' }
  const raceResults = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? a : b).record({ ...racePayload })))
  assert.equal(raceResults.filter((result) => result.code === 'recorded' && result.accepted === true).length, 1)
  assert.equal(raceResults.filter((result) => result.code === 'duplicate' && result.duplicate === true && result.accepted === false).length, 7)
  report = await a.report(T0 + 1000)
  assert.equal(report.totals.requestCount, 41)
  assert.equal(report.totals.totalTokens, 1302)
  assert.equal(report.requests.filter((request) => request.requestId === 'race-same').length, 1)
  assert.equal(report.requests.find((request) => request.requestId === 'race-same').totalTokens, 7)
  assert.equal(report.totals.cost.isBilled, false)

  const [evaluated, tickedA] = await Promise.all([a.evaluate(T0 + 100), b.tick(T0 + 200)])
  assert.equal(evaluated.state, 'ok')
  assert.equal(evaluated.summary.ok, 1)
  assert.equal(tickedA.nowMs, T0 + 200)
  assert.equal(tickedA.state, 'ok')
  assert.equal(tickedA.actions.length, 0)
  const tickedB = await b.tick(T0 + 100)
  assert.deepEqual([tickedB.requestedNowMs, tickedB.previousNowMs, tickedB.nowMs, tickedB.clockAdjusted], [T0 + 100, T0 + 200, T0 + 200, true])
  const backA = await a.report(T0 + 50)
  const backB = await b.report(T0 + 50)
  assert.equal(backA.generatedAtMs, T0 + 200)
  assert.equal(backA.clockAdjusted, true)
  assert.deepEqual(backA, backB)
  assert.equal(await a.exportReport(T0 + 50), await b.exportReport(T0 + 50))
  assert.equal(backA.totals.requestCount, 41)
  assert.equal(backA.totals.totalTokens, 1302)

  await expectError(() => a.record({ ...racePayload, requestId: 'invalid-concurrent', tokens: { input: -5 } }), 'invalid_event')
  report = await b.report(T0 + 300)
  assert.equal(report.totals.requestCount, 41)
  assert.deepEqual(await dirEntries(dir), [basename(filePath)])
})

const workerSource = [
  "const mod = await import(process.env.USAGE_LEDGER_MODULE_URL)",
  "const ledger = await mod.UsageBudgetLedger.open({ filePath: process.argv[2], lockTimeoutMs: 20000, lockStaleMs: 30000 })",
  "const workerId = process.argv[3]",
  "const count = Number(process.argv[4])",
  "const anchor = Number(process.argv[5])",
  "const codes = []",
  "for (let i = 0; i < count; i += 1) {",
  "  const result = await ledger.record({ requestId: 'p' + workerId + '-' + i, source: 'actual', model: 'model-a', atMs: anchor + i, tokens: { input: 10, output: i % 3 }, teamId: 'team-a', projectId: 'proj-' + (i % 2) })",
  "  codes.push(result.code)",
  "}",
  "process.stdout.write(JSON.stringify(codes))",
  "",
].join('\n')

function runWorker(workerPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath, ...args], {
      env: { ...process.env, USAGE_LEDGER_MODULE_URL: MODULE_URL },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

test('separate processes serialize through the lock file and preserve every request', async (t) => {
  const config = { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }], modelRates: RATES }
  const { dir, filePath, ledger } = await fresh(t, config)
  const workerPath = join(ROOT, 'usage-worker.mjs')
  await writeFile(workerPath, workerSource, 'utf8')
  const workers = ['w1', 'w2', 'w3']
  const outcomes = await Promise.all(workers.map((name) => runWorker(workerPath, [filePath, name, '12', String(T0)])))
  for (let i = 0; i < outcomes.length; i += 1) {
    const outcome = outcomes[i]
    assert.equal(outcome.code, 0, workers[i] + ' worker failed: ' + outcome.stderr)
    const codes = JSON.parse(outcome.stdout)
    assert.equal(codes.length, 12)
    assert.deepEqual(codes, Array(12).fill('recorded'))
  }
  const report = await ledger.report(T0 + 100)
  assert.equal(report.totals.requestCount, 36)
  assert.equal(report.totals.actualRequestCount, 36)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.equal(report.totals.totalTokens, 396)
  assert.deepEqual(report.totals.tokensByCategory, { input: 360, output: 36, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.totals.cost.complete, true)
  assert.equal(report.totals.cost.exactUsd, '0.00108')
  assert.equal(report.totals.cost.isBilled, false)
  assert.equal(report.totals.cost.kind, 'rate_card_estimate')
  assert.equal(report.requests.length, 36)
  assert.equal(new Set(report.requests.map((request) => request.requestId)).size, 36)
  for (const name of workers) {
    for (let i = 0; i < 12; i += 1) {
      assert.ok(report.requests.some((request) => request.requestId === 'p' + name + '-' + i), 'missing p' + name + '-' + i)
    }
  }
  assert.equal(report.state, 'ok')
  for (const view of report.activeScopes) assert.equal(view.state, 'ok')
  assert.deepEqual(report.actions, [])
  assert.deepEqual(await dirEntries(dir), [basename(filePath)])
})

test('lock contention times out with lock_timeout and stale locks are recovered without losing data', async (t) => {
  const { dir, filePath, ledger } = await fresh(t, { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 100 }] })
  const lockPath = join(dir, '.' + basename(filePath) + '.lock')
  await assert.rejects(stat(lockPath), (error) => error.code === 'ENOENT')
  const impatient = await UsageBudgetLedger.open({ filePath, lockTimeoutMs: 300, lockStaleMs: 60000 })

  const foreignLock = JSON.stringify({ pid: process.pid, token: 'foreign-fresh', at: Date.now() })
  await writeFile(lockPath, foreignLock, 'utf8')
  const started = Date.now()
  await expectError(() => impatient.record(makeEvent({ requestId: 'blocked-record' })), 'lock_timeout')
  assert.ok(Date.now() - started < 5000)
  await expectError(() => impatient.evaluate(T0), 'lock_timeout')
  await expectError(() => impatient.report(T0), 'lock_timeout')
  await expectError(() => UsageBudgetLedger.open({ filePath, lockTimeoutMs: 100 }), 'lock_timeout')
  // A fresh foreign lock is left in place; its owner (not this process) releases it.
  assert.equal(await readFile(lockPath, 'utf8'), foreignLock)
  await unlink(lockPath)
  assert.equal((await ledger.report(T0)).totals.requestCount, 0)

  // Stale locks (old mtime, replacing a crashed owner) are removed and the operation succeeds.
  const fast = await UsageBudgetLedger.open({ filePath, lockTimeoutMs: 2000, lockStaleMs: 200 })
  const staleLock = JSON.stringify({ pid: 999999, token: 'foreign-stale', at: Date.now() - 10000 })
  await writeFile(lockPath, staleLock, 'utf8')
  const past = new Date(Date.now() - 10000)
  await utimes(lockPath, past, past)
  const first = await fast.record(makeEvent({ requestId: 'after-stale', atMs: T0, tokens: { input: 1 } }))
  assert.equal(first.code, 'recorded')
  await assert.rejects(stat(lockPath), (error) => error.code === 'ENOENT')

  // A stale malformed lock is treated the same way once its mtime is old enough.
  await writeFile(lockPath, 'not a lock', 'utf8')
  await utimes(lockPath, past, past)
  const second = await fast.record(makeEvent({ requestId: 'after-malformed-stale', atMs: T0 + 1, tokens: { input: 2 } }))
  assert.equal(second.code, 'recorded')
  await assert.rejects(stat(lockPath), (error) => error.code === 'ENOENT')
  assert.deepEqual(await dirEntries(dir), [basename(filePath)])

  const report = await fast.report(T0 + 10)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.totals.totalTokens, 3)
  assert.equal(report.totals.tokensByCategory.input, 3)
  assert.equal(report.generatedAtMs, T0 + 10)
})

test('report and export are byte-deterministic across insertion order, location and reopen, and never claim billed amounts', async (t) => {
  const config = { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 5000 }], modelRates: RATES, warningRatio: 0.8 }
  const first = await fresh(t, config)
  const second = await fresh(t, config)
  const e1 = { requestId: 'req-a', source: 'actual', model: 'model-a', atMs: T0 + 100, tokens: { input: 100, output: 50 }, teamId: 'team-a', projectId: 'proj-1' }
  const e2 = { requestId: 'req-b', source: 'estimate', model: 'model-b', atMs: T0 + 200, tokens: { cacheRead: 1000 }, teamId: 'team-a', projectId: 'proj-1' }
  const e3 = { requestId: 'req-c', source: 'actual', model: 'model-a', atMs: T0 + 300, tokens: { input: 5 }, teamId: 'team-a', projectId: 'proj-2' }
  for (const event of [e1, e2, e3]) assert.equal((await first.ledger.record(event)).code, 'recorded')
  for (const event of [e3, e2, e1]) assert.equal((await second.ledger.record(event)).code, 'recorded')

  const now = T0 + 1000
  const reportA = await first.ledger.report(now)
  const reportB = await second.ledger.report(now)
  assert.deepEqual(reportA, reportB)
  const exportA = await first.ledger.exportReport(now)
  const exportB = await second.ledger.exportReport(now)
  assert.equal(exportA, exportB)
  assert.equal(exportA, JSON.stringify(reportA) + '\n')
  assert.equal(exportA.indexOf('\n'), exportA.length - 1)
  assert.equal(await first.ledger.exportReport(now), exportA)

  assert.equal(reportA.schema, USAGE_REPORT_SCHEMA)
  assert.equal(reportA.version, USAGE_REPORT_VERSION)
  assert.equal(reportA.generatedAtMs, now)
  assert.equal(reportA.requestedNowMs, now)
  assert.equal(reportA.clockAdjusted, false)
  assert.equal(reportA.activeDay, DAY1)
  assert.equal(reportA.state, 'ok')
  assert.deepEqual(reportA.summary, { ok: 1, warning: 0, exhausted: 0 })
  assert.equal(reportA.costNotice, USAGE_COST_NOTICE)
  assert.equal(reportA.costNotice, 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.')
  assert.equal(reportA.actions.length, 0)
  assert.equal(reportA.activeScopes.length, 1)
  const scope = reportA.activeScopes[0]
  assert.deepEqual([scope.scope, scope.scopeId, scope.ruleId, scope.active, scope.state, scope.reasons], ['team', 'team-a', 'team-a', true, 'ok', []])
  assert.deepEqual(scope.budget, { maxTokens: 5000, maxCostUsd: null, maxCostUsdExact: null, warningRatio: 0.8 })
  assert.equal(scope.usage.totalTokens, 1155)

  const totals = reportA.totals
  assert.equal(totals.requestCount, 3)
  assert.equal(totals.actualRequestCount, 2)
  assert.equal(totals.estimatedRequestCount, 1)
  assert.equal(totals.totalTokens, 1155)
  assert.deepEqual(totals.tokensByCategory, { input: 105, output: 50, cacheRead: 1000, cacheWrite: 0 })
  assert.equal(totals.tokensFromActual, 155)
  assert.equal(totals.tokensFromEstimate, 1000)
  assert.equal(totals.unpricedTokens, 1000)
  assert.equal(totals.pricedTokens, 155)
  assert.deepEqual(totals.cost, {
    kind: 'rate_card_estimate',
    isBilled: false,
    currency: 'USD',
    valueUsd: 0.00071,
    exactUsd: '0.00071',
    ratesConfigured: true,
    complete: false,
    lowerBound: true,
    incompleteReasons: ['estimated_usage', 'unpriced_tokens'],
    unpricedTokens: 1000,
    pricedTokens: 155,
    estimatedRequestCount: 1,
    actualRequestCount: 2,
  })

  assert.deepEqual(reportA.requests.map((request) => request.requestId), ['req-a', 'req-b', 'req-c'])
  assert.deepEqual(reportA.requests.map((request) => request.atMs), [T0 + 100, T0 + 200, T0 + 300])
  assert.deepEqual(reportA.requests.map((request) => request.source), ['actual', 'estimate', 'actual'])
  assert.deepEqual(reportA.requests.map((request) => request.day), [DAY1, DAY1, DAY1])
  assert.deepEqual(reportA.requests.map((request) => request.totalTokens), [150, 1000, 5])
  assert.deepEqual(reportA.requests[1].tokens, { input: 0, output: 0, cacheRead: 1000, cacheWrite: 0 })
  assert.equal(reportA.requests[1].updatedAtMs, T0 + 200)

  assert.deepEqual(reportA.models.map((entry) => entry.model), ['model-a', 'model-b'])
  const modelA = reportA.models[0].usage
  assert.equal(modelA.requestCount, 2)
  assert.equal(modelA.actualRequestCount, 2)
  assert.equal(modelA.estimatedRequestCount, 0)
  assert.equal(modelA.totalTokens, 155)
  assert.deepEqual(modelA.tokensByCategory, { input: 105, output: 50, cacheRead: 0, cacheWrite: 0 })
  assert.equal(modelA.tokensFromActual, 155)
  assert.equal(modelA.tokensFromEstimate, 0)
  assert.equal(modelA.unpricedTokens, 0)
  assert.equal(modelA.pricedTokens, 155)
  assert.deepEqual(modelA.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0.00071, exactUsd: '0.00071', ratesConfigured: true, complete: true, lowerBound: false,
    incompleteReasons: [], unpricedTokens: 0, pricedTokens: 155, estimatedRequestCount: 0, actualRequestCount: 2,
  })
  const modelB = reportA.models[1].usage
  assert.equal(modelB.requestCount, 1)
  assert.equal(modelB.actualRequestCount, 0)
  assert.equal(modelB.estimatedRequestCount, 1)
  assert.equal(modelB.totalTokens, 1000)
  assert.deepEqual(modelB.tokensByCategory, { input: 0, output: 0, cacheRead: 1000, cacheWrite: 0 })
  assert.equal(modelB.tokensFromActual, 0)
  assert.equal(modelB.tokensFromEstimate, 1000)
  assert.equal(modelB.unpricedTokens, 1000)
  assert.equal(modelB.pricedTokens, 0)
  assert.deepEqual(modelB.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0, exactUsd: '0', ratesConfigured: true, complete: false, lowerBound: true,
    incompleteReasons: ['estimated_usage', 'unpriced_tokens'], unpricedTokens: 1000, pricedTokens: 0, estimatedRequestCount: 1, actualRequestCount: 0,
  })

  assert.deepEqual(reportA.days.map((entry) => entry.day), [DAY1])
  assert.equal(reportA.days[0].active, true)
  assert.equal(reportA.days[0].budget, null)
  assert.deepEqual(reportA.days[0].usage, reportA.totals)

  // No path, PID, temp name or random value leaks into the portable report; every cost value is labelled not billed.
  const raw = JSON.stringify(reportA)
  assert.ok(!raw.includes(first.dir))
  assert.ok(!raw.includes(second.dir))
  assert.ok(!raw.includes('usage-state'))
  assert.ok(!raw.includes('.tmp'))
  assert.ok(!raw.includes('"isBilled":true'))
  assert.ok(!raw.includes('"billedUsd"'))
  assert.ok(!raw.includes('"totalBilled'))
  assert.equal((raw.match(/"isBilled":false/g) || []).length, 5)
  assert.equal((raw.match(/"kind":"rate_card_estimate"/g) || []).length, 5)
  assert.equal((raw.match(/"isBilled":true/g) || []).length, 0)
  for (const cost of [totals.cost, scope.usage.cost, reportA.days[0].usage.cost, modelA.cost, modelB.cost]) {
    assert.equal(cost.isBilled, false)
    assert.equal(cost.kind, 'rate_card_estimate')
    assert.equal(cost.currency, 'USD')
  }
  assert.ok(reportA.days[0].usage.cost.isBilled === false)
  for (const entry of [...reportA.activeScopes.map((view) => view.usage.cost), ...reportA.days.map((entry) => entry.usage.cost), ...reportA.models.map((entry) => entry.usage.cost)]) {
    assert.equal(entry.isBilled, false)
  }

  // Read-only evaluate/report do not advance the logical clock or change bytes.
  const evaluation = await first.ledger.evaluate(now + 5000)
  assert.equal(evaluation.nowMs, now + 5000)
  assert.equal(evaluation.state, 'ok')
  assert.equal(scopeOf(evaluation, 'team', 'team-a').usage.totalTokens, 1155)
  assert.equal(await first.ledger.exportReport(now), exportA)
  assert.equal(await second.ledger.exportReport(now), exportA)

  const reopened = await UsageBudgetLedger.open({ filePath: first.filePath })
  assert.equal(await reopened.exportReport(now), exportA)
  const laterNow = T0 + 2000
  const tickedA = await first.ledger.tick(laterNow)
  const tickedB = await second.ledger.tick(laterNow)
  assert.equal(tickedA.nowMs, laterNow)
  assert.equal(tickedB.nowMs, laterNow)
  const exportLaterA = await first.ledger.exportReport(laterNow)
  const exportLaterB = await reopened.exportReport(laterNow)
  assert.equal(exportLaterA, exportLaterB)
  assert.notEqual(exportLaterA, exportA)
  assert.equal(JSON.parse(exportLaterA).generatedAtMs, laterNow)
  assert.equal(JSON.parse(exportLaterA).previousNowMs, undefined)
  const clampedA = await reopened.exportReport(now)
  const clampedB = await second.ledger.exportReport(now)
  assert.equal(clampedA, clampedB)
  assert.equal(JSON.parse(clampedA).generatedAtMs, laterNow)
  assert.equal(JSON.parse(clampedA).requestedNowMs, now)
  assert.equal(JSON.parse(clampedA).clockAdjusted, true)
  assert.equal(JSON.parse(exportA).generatedAtMs, now)
  assert.equal((await reopened.report(T0 + 2001)).generatedAtMs, T0 + 2001)
})
