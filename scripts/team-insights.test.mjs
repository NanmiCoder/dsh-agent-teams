import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, mkdtemp, rm, readdir, stat, utimes, unlink, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const TARGET = process.env.INSIGHTS_TEST_TARGET === 'lib' ? '../lib/team-insights.js' : '../src/team-insights.ts'
const MODULE_URL = new URL(TARGET, import.meta.url).href
const {
  InsightsError, InsightsStore, buildTeamInsights, parseInsightsRecord, serializeInsightsRecord,
  INSIGHTS_SCHEMA, INSIGHTS_VERSION, INSIGHTS_RECORD_SCHEMA, INSIGHTS_RECORD_VERSION,
  INSIGHTS_DEFAULT_MIN_SAMPLES, INSIGHTS_RECOMMENDATION_THRESHOLDS, INSIGHTS_MAX_TIME_MS,
} = await import(MODULE_URL)

const T0 = Date.UTC(2026, 0, 1)
const RATES = {
  'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
  'model-b': { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 },
}
let teamSeq = 0

function makeTeam(options = {}) {
  const id = options.id ?? 'team-raw-' + (++teamSeq)
  const createdAt = options.createdAt ?? T0
  const members = options.members ?? []
  const tasks = options.tasks ?? []
  const raw = {
    name: 'PRIVATE_TEAM_NAME',
    id,
    description: 'PRIVATE_TEAM_DESCRIPTION',
    captainSessionId: 'PRIVATE_CAPTAIN_SESSION',
    createdAt,
    profile: {
      name: options.template ?? 'alpha',
      description: 'PRIVATE_PROFILE_DESCRIPTION',
      protocol: 'PRIVATE_PROTOCOL',
      executionPrompt: 'PRIVATE_EXECUTION_PROMPT',
    },
    members,
    tasks,
    taskSeq: tasks.length,
  }
  if (options.phase !== undefined) raw.phase = options.phase
  if (options.extra) Object.assign(raw, options.extra)
  return options.archived ? { team: raw, archived: true } : raw
}

function member(id, role, model, status = 'idle', extra = {}) {
  return {
    id, name: 'PRIVATE_MEMBER_NAME', role, model, status, joinedAt: T0,
    executionPrompt: 'PRIVATE_MEMBER_PROMPT', lastError: 'PRIVATE_MEMBER_ERROR', ...extra,
  }
}

function task(id, status, createdAt = T0, updatedAt = createdAt + 60_000, extra = {}) {
  return {
    id, subject: 'PRIVATE_TASK_SUBJECT', description: 'PRIVATE_TASK_DESCRIPTION', status,
    assignee: 'PRIVATE_ASSIGNEE', dependencies: [], createdAt, updatedAt,
    output: 'PRIVATE_TASK_OUTPUT', acceptance: 'PRIVATE_ACCEPTANCE', ...extra,
  }
}

function tokens(input = 0, output = 0, cacheRead = 0, cacheWrite = 0) {
  return { input, output, cacheRead, cacheWrite }
}

function req(teamId, requestId, model, source = 'actual', t = tokens(), atMs = T0) {
  const tk = { input: t.input ?? 0, output: t.output ?? 0, cacheRead: t.cacheRead ?? 0, cacheWrite: t.cacheWrite ?? 0 }
  const totalTokens = tk.input + tk.output + tk.cacheRead + tk.cacheWrite
  return {
    teamId, projectId: 'PRIVATE_PROJECT_ID', requestId, source, model, atMs, updatedAtMs: atMs,
    day: '2026-01-01', tokens: tk, totalTokens, privateExtra: 'PRIVATE_REQUEST_EXTRA',
  }
}

function usageReport(requests, extra = {}) {
  return { schema: 'agent-teams-usage-budget-report', version: 1, generatedAtMs: T0, requests, ...extra }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InsightsError, 'expected InsightsError, got ' + String(error))
    assert.equal(error.code, code)
    return true
  })
}

test('one completed run: correlation, exact pricing, trace classification and honest incomplete labels', () => {
  const raw = makeTeam({
    id: 'team-one',
    createdAt: T0,
    archived: true,
    template: 'release',
    members: [member('lead-id', 'lead', 'model-a', 'idle'), member('dev-id', 'developer', 'model-b', 'removed')],
    tasks: [
      task('task-one', 'completed', T0, T0 + 60_000, { retryCount: 2, retryCode: 'ECONNRESET token=PRIVATE_RETRY_SECRET' }),
      task('task-two', 'completed', T0 + 60_000, T0 + 120_000),
    ],
  })
  const traces = [
    { seq: 1, kind: 'retry', teamId: 'team-one', at: T0 + 10, status: 'error', errorCode: '429 rate limit PRIVATE_RATE_SECRET', metadata: { raw: 'PRIVATE_TRACE_METADATA' } },
    { seq: 2, kind: 'approval', teamId: 'team-one', at: T0 + 11, status: 'ok', decision: 'approved', approvalId: 'PRIVATE_APPROVAL_ID' },
    { seq: 3, kind: 'approval', teamId: 'team-one', at: T0 + 12, status: 'error', decision: 'denied' },
    { seq: 4, kind: 'approval', teamId: 'team-one', at: T0 + 13, status: 'error', decision: 'expired' },
    { seq: 5, kind: 'approval', teamId: 'team-one', at: T0 + 14, status: 'pending' },
    { seq: 6, kind: 'model', teamId: 'team-one', at: T0 + 15, status: 'error', errorCode: 'PRIVATE_PROVIDER_CODE' },
    { seq: 7, kind: 'tool', teamId: 'team-one', at: T0 + 16, status: 'error', errorCode: 'ETIMEDOUT_PRIVATE' },
    { seq: 8, kind: 'status', teamId: 'team-one', at: T0 + 17, status: 'ok' },
    { seq: 9, kind: 'bogus_PRIVATE_KIND', teamId: 'team-one', at: T0 + 18, status: 'ok' },
    { seq: 10, kind: 'retry', teamId: 'someone-else', at: T0 + 19, status: 'error' },
  ]
  const requests = [
    req('team-one', 'r1', 'model-a', 'actual', tokens(1_000_000, 500_000)),
    req('team-one', 'r2', 'model-a', 'actual', tokens(100_000, 0)),
    req('team-one', 'r3', 'model-b', 'estimate', tokens(200_000, 100_000)),
  ]
  const before = JSON.stringify({ raw, traces, requests })
  const minSamples = INSIGHTS_DEFAULT_MIN_SAMPLES
  assert.equal(minSamples, 5)
  const report = buildTeamInsights({ snapshots: [raw], traces, usage: usageReport(requests), modelRates: RATES, generatedAtMs: T0 + 999 })
  assert.equal(JSON.stringify({ raw, traces, requests }), before, 'input must not be mutated')

  assert.equal(report.schema, INSIGHTS_SCHEMA)
  assert.equal(report.version, INSIGHTS_VERSION)
  assert.equal(report.generatedAtMs, T0 + 999)
  assert.equal(report.readOnly, true)
  assert.equal(report.advisoryOnly, true)
  assert.deepEqual(report.config, { minSamples: 5 })
  const s = report.summary
  assert.equal(s.snapshotsSeen, 1)
  assert.equal(s.snapshotsIncluded, 1)
  assert.deepEqual(s.excluded, { stagedOrEmpty: 0, inFlight: 0, malformed: 0, duplicateTeam: 0 })
  assert.deepEqual(s.outcomes, { completed: 1, failed: 0, cancelled: 0, incomplete: 0 })
  assert.equal(s.runs, 1)
  assert.equal(s.completionRate, null)
  assert.deepEqual(s.tasks, { total: 2, completed: 2, failed: 0, cancelled: 0, open: 0 })
  assert.equal(s.taskCompletionRate, null)
  assert.deepEqual(s.wallMs, { totalMs: 120_000, meanMs: null, medianMs: null })
  assert.deepEqual(s.retries, { traceRetryEvents: 1, snapshotRetrySignals: 2, observedRetrySignals: 3, retriesPerRun: null })
  assert.deepEqual(s.approvals, { approved: 1, denied: 1, expired: 1, pending: 1, other: 0 })
  assert.deepEqual(s.failureKinds, [
    { kind: 'approval_denied', count: 1 },
    { kind: 'approval_expired', count: 1 },
    { kind: 'model_error', count: 1 },
    { kind: 'network', count: 1 },
    { kind: 'rate_limit', count: 1 },
    { kind: 'timeout', count: 1 },
  ])
  assert.deepEqual(s.evidence.trace, { seen: 10, countedForIncludedRuns: 8, ignoredUnmatchedOrExcluded: 1, rejected: 1, runsWithoutTrace: 0 })
  assert.deepEqual(s.evidence.usage, {
    provided: true, requestsSeen: 3, requestsIncluded: 3, ignoredUnmatchedOrExcluded: 0, rejected: 0,
    duplicateRequests: 0, runsWithoutUsage: 0, roleAttributedRequests: 3, roleUnattributedRequests: 0,
  })

  const t = s.tokens
  assert.equal(t.requestCount, 3)
  assert.equal(t.actualRequestCount, 2)
  assert.equal(t.estimatedRequestCount, 1)
  assert.deepEqual(t.tokensByCategory, { input: 1_300_000, output: 600_000, cacheRead: 0, cacheWrite: 0 })
  assert.equal(t.tokensFromActual, 1_600_000)
  assert.equal(t.tokensFromEstimate, 300_000)
  assert.equal(t.totalTokens, 1_900_000)
  assert.equal(t.pricedTokens, 1_900_000)
  assert.equal(t.unpricedTokens, 0)
  assert.deepEqual(t.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 2.3, exactUsd: '2.3',
    ratesConfigured: true, complete: false, lowerBound: false, incompleteReasons: ['estimated_usage'],
    unpricedTokens: 0, pricedTokens: 1_900_000, estimatedRequestCount: 1, actualRequestCount: 2,
  })

  assert.deepEqual(report.runs.map((run) => [run.template, run.origin, run.outcome, run.success, run.wallMs, run.traceEventCount, run.usageRequestCount]), [['release', 'archived', 'completed', true, 120_000, 8, 3]])
  assert.match(report.runs[0].runId, /^run-[0-9a-f]{16}$/)
  assert.equal(report.runs[0].timestampSkew, false)

  assert.deepEqual(report.cohorts.templates.map((c) => c.template), ['release'])
  assert.deepEqual(report.cohorts.roles.map((c) => c.role), ['developer', 'lead'])
  assert.deepEqual(report.cohorts.models.map((c) => c.model), ['model-a', 'model-b'])
  const release = report.cohorts.templates[0]
  assert.equal(release.runs, 1)
  assert.equal(release.meetsMinSamples, false)
  assert.equal(release.completionRate, null)
  assert.ok(release.caveats.includes('small_samples'))
  assert.ok(release.caveats.includes('estimated_usage_present'))
  assert.ok(release.caveats.includes('cost_incomplete_or_unpriced'))
  const [developer, lead] = report.cohorts.roles
  assert.deepEqual(developer.members, { observations: 1, idle: 0, working: 0, removed: 1 })
  assert.equal(developer.tokens.totalTokens, 300_000)
  assert.equal(developer.tokens.cost.exactUsd, '0.2')
  assert.equal(developer.tokens.cost.complete, false)
  assert.deepEqual(developer.usageAttribution, { attributedRequests: 1, unattributedTeamRequests: 2 })
  assert.equal(lead.tokens.totalTokens, 1_600_000)
  assert.equal(lead.tokens.cost.exactUsd, '2.1')
  assert.equal(lead.tokens.cost.complete, true)
  assert.deepEqual(lead.tokens.cost.incompleteReasons, [])
  assert.deepEqual(lead.usageAttribution, { attributedRequests: 2, unattributedTeamRequests: 1 })
  const [modelA, modelB] = report.cohorts.models
  assert.equal(modelA.runs, 1)
  assert.equal(modelA.tokens.cost.complete, true)
  assert.equal(modelA.tokens.cost.exactUsd, '2.1')
  assert.equal(modelB.runs, 1)
  assert.equal(modelB.tokens.cost.complete, false)
  assert.equal(modelB.tokens.cost.lowerBound, false)
  assert.deepEqual(modelB.tokens.cost.incompleteReasons, ['estimated_usage'])
  assert.deepEqual(modelB.tokens.cost.estimatedRequestCount, 1)
  assert.deepEqual(modelB.tokens.cost.actualRequestCount, 0)
  assert.deepEqual(modelB.tokens.cost.exactUsd, '0.2')

  assert.deepEqual(report.caveats.map((c) => c.code), [
    'small_samples', 'estimated_usage_present', 'cost_incomplete_or_unpriced',
    'cohorts_overlap_not_additive', 'retry_sources_may_overlap', 'observational_not_causal',
  ])
  for (const caveat of report.caveats) assert.ok(caveat.message.length > 10)
  const serialized = JSON.stringify(report)
  assert.ok(!serialized.includes('PRIVATE_'))
  assert.ok(!serialized.includes('team-one'))
  assert.ok(!serialized.includes('PRIVATE_RETRY_SECRET'))

  // Lowering the minimum sample threshold unlocks derived rates without changing raw totals.
  const small = buildTeamInsights({ snapshots: [raw], traces, usage: usageReport(requests), modelRates: RATES, minSamples: 1, generatedAtMs: T0 + 999 })
  assert.equal(small.summary.completionRate, 1)
  assert.equal(small.summary.taskCompletionRate, 1)
  assert.deepEqual(small.summary.wallMs, { totalMs: 120_000, meanMs: 120_000, medianMs: 120_000 })
  assert.equal(small.summary.retries.retriesPerRun, 3)
  assert.equal(small.cohorts.templates[0].meetsMinSamples, true)
  // A concrete denied+expired approval signal is enough for an advisory gate review even at one run when minSamples=1.
  assert.deepEqual(small.recommendations.map((r) => [r.kind, r.priority, r.target.dimension, r.target.label]), [['gate_review', 'medium', 'template', 'release']])
  assert.deepEqual(small.recommendations[0].evidence, { runs: 1, completionRate: 1, deniedApprovals: 1, expiredApprovals: 1 })
  assert.equal(small.recommendations[0].advisory, true)
  assert.equal(small.recommendations[0].requiresReview, true)
  assert.deepEqual(small.recommendations[0].caveats, ['observational_not_causal'])
  assert.match(small.recommendations[0].id, /^ins_[0-9a-f]{16}$/)
})

test('skewed clocks, archived non-success outcomes, missing evidence and excluded snapshots', () => {
  const liveDone = makeTeam({ id: 'live-done', template: 'mixed', tasks: [task('ld', 'completed', T0, T0 + 30_000)] })
  const incomplete = makeTeam({ id: 'arch-incomplete', archived: true, template: 'mixed', tasks: [task('ai1', 'completed', T0, T0 + 50_000), task('ai2', 'pending', T0 + 50_000, T0 + 80_000)] })
  const failed = makeTeam({ id: 'arch-failed', archived: true, template: 'mixed', tasks: [task('af1', 'completed', T0, T0 + 40_000), task('af2', 'failed', T0, T0 + 100_000), task('af3', 'cancelled', T0 + 40_000, T0 + 90_000)] })
  const cancelled = makeTeam({ id: 'arch-cancelled', archived: true, template: 'mixed', tasks: [task('ac', 'cancelled', T0, T0 + 20_000)] })
  const skew = makeTeam({ id: 'arch-skew', archived: true, template: 'mixed', createdAt: T0 + 1_000_000, tasks: [task('as', 'completed', T0 + 1_000_000, T0 + 500_000)] })
  const duplicateLive = makeTeam({ id: 'dup-team', template: 'mixed', tasks: [task('dl', 'completed', T0, T0 + 10_000)] })
  const duplicateArchived = makeTeam({ id: 'dup-team', archived: true, template: 'mixed', members: [member('dup-member', 'builder', 'model-a')], tasks: [task('da', 'failed', T0, T0 + 50_000)] })
  const inFlight = makeTeam({ id: 'live-running', tasks: [task('lr1', 'completed'), task('lr2', 'in_progress', T0 + 10_000, T0 + 20_000)] })
  const staged = makeTeam({ id: 'live-staged', phase: 'staged', tasks: [task('ls', 'completed')] })
  const empty = makeTeam({ id: 'live-empty', tasks: [] })
  const malformed = [
    null,
    {},
    { team: 'not-an-object' },
    makeTeam({ id: 'bad-member', tasks: [task('bm', 'completed')], members: [{ id: 'm', role: 'x', status: 'mystery' }] }),
    makeTeam({ id: 'dup-tasks', tasks: [task('same', 'completed'), task('same', 'failed')] }),
    makeTeam({ id: 'bad-task-status', tasks: [task('x', 'mystery')] }),
  ]
  const snapshots = [liveDone, incomplete, failed, cancelled, skew, duplicateLive, duplicateArchived, inFlight, staged, empty, ...malformed]
  const traces = [
    { kind: 'retry', teamId: 'dup-team', status: 'error', at: T0 + 10 },
    { kind: 'retry', teamId: 'live-running', status: 'error', at: T0 + 11 },
  ]
  const requests = [
    req('dup-team', 'r1', 'model-a', 'actual', tokens(1000, 0)),
    req('live-running', 'r2', 'model-a', 'actual', tokens(500, 0)),
    req('not-a-team', 'r3', 'model-a', 'actual', tokens(500, 0)),
  ]
  const report = buildTeamInsights({ snapshots, traces, usage: usageReport(requests), generatedAtMs: T0 })
  const s = report.summary
  assert.equal(s.snapshotsSeen, snapshots.length)
  assert.equal(s.snapshotsSeen, 16)
  assert.equal(s.snapshotsIncluded, 6)
  assert.deepEqual(s.excluded, { stagedOrEmpty: 2, inFlight: 1, malformed: 6, duplicateTeam: 1 })
  assert.deepEqual(s.outcomes, { completed: 2, failed: 2, cancelled: 1, incomplete: 1 })
  assert.equal(s.runs, 6)
  // Six eligible runs meet the default summary threshold of five even though the builder-only role/model cohorts are too small.
  assert.equal(s.completionRate, 0.333333)
  assert.deepEqual(s.tasks, { total: 9, completed: 4, failed: 2, cancelled: 2, open: 1 })
  assert.equal(s.taskCompletionRate, 0.444444)
  assert.deepEqual(s.wallMs, { totalMs: 280_000, meanMs: 46_666.667, medianMs: 40_000 })
  assert.deepEqual(s.retries, { traceRetryEvents: 1, snapshotRetrySignals: 0, observedRetrySignals: 1, retriesPerRun: 0.166667 })
  assert.deepEqual(s.approvals, { approved: 0, denied: 0, expired: 0, pending: 0, other: 0 })
  assert.deepEqual(s.failureKinds, [{ kind: 'task_cancelled', count: 2 }, { kind: 'task_failed', count: 2 }])
  assert.deepEqual(s.evidence.trace, { seen: 2, countedForIncludedRuns: 1, ignoredUnmatchedOrExcluded: 1, rejected: 0, runsWithoutTrace: 5 })
  assert.deepEqual(s.evidence.usage, {
    provided: true, requestsSeen: 3, requestsIncluded: 1, ignoredUnmatchedOrExcluded: 2, rejected: 0,
    duplicateRequests: 0, runsWithoutUsage: 5, roleAttributedRequests: 1, roleUnattributedRequests: 0,
  })

  const t = s.tokens
  assert.equal(t.requestCount, 1)
  assert.equal(t.totalTokens, 1000)
  assert.deepEqual(t.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null,
    ratesConfigured: false, complete: false, lowerBound: true, incompleteReasons: ['no_explicit_rates'],
    unpricedTokens: 1000, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 1,
  })
  assert.deepEqual(report.caveats.map((c) => c.code), [
    'small_samples', 'archived_incomplete_included', 'missing_trace_evidence', 'missing_usage_evidence',
    'cost_incomplete_or_unpriced', 'cohorts_overlap_not_additive', 'timestamp_skew_clamped', 'observational_not_causal',
  ])

  const byId = new Map(report.runs.map((run) => [run.runId, run]))
  assert.equal(byId.size, 6, 'each raw team gets one opaque run id')
  const onlyLive = report.runs.filter((run) => run.origin === 'live')
  assert.equal(onlyLive.length, 1)
  assert.equal(onlyLive[0].template, 'mixed')
  assert.equal(onlyLive[0].outcome, 'completed')
  assert.equal(onlyLive[0].wallMs, 30_000)
  const skewRun = report.runs.find((run) => run.timestampSkew)
  assert.ok(skewRun)
  assert.equal(skewRun.wallMs, 0)
  assert.equal(skewRun.outcome, 'completed')
  assert.ok(skewRun.caveats.includes('timestamp_skew_clamped'))
  assert.ok(skewRun.caveats.includes('missing_trace_evidence'))
  assert.ok(skewRun.caveats.includes('missing_usage_evidence'))
  const incompleteRun = report.runs.find((run) => run.outcome === 'incomplete')
  assert.ok(incompleteRun)
  assert.equal(incompleteRun.success, false)
  assert.deepEqual(incompleteRun.tasks, { total: 2, completed: 1, failed: 0, cancelled: 0, open: 1 })
  assert.equal(incompleteRun.wallMs, 80_000)
  const cancelledRun = report.runs.find((run) => run.outcome === 'cancelled')
  assert.ok(cancelledRun)
  assert.equal(cancelledRun.success, false)
  // The duplicate raw id resolves to the archived snapshot; the live copy's trace and usage do not leak into another run.
  const dupRun = report.runs.find((run) => run.traceEventCount === 1)
  assert.ok(dupRun)
  assert.equal(dupRun.origin, 'archived')
  assert.equal(dupRun.outcome, 'failed')
  assert.equal(dupRun.wallMs, 50_000)
  assert.equal(dupRun.usageRequestCount, 1)
  assert.equal(dupRun.tokens.totalTokens, 1000)
  assert.deepEqual(report.cohorts.templates.map((c) => c.template), ['mixed'])
  assert.equal(report.cohorts.templates[0].runs, 6)
  assert.deepEqual(report.cohorts.roles.map((c) => c.role), ['builder'])
  assert.equal(report.cohorts.roles[0].tokens.totalTokens, 1000)
  assert.deepEqual(report.cohorts.models.map((c) => c.model), ['model-a'])
  assert.equal(report.cohorts.models[0].runs, 1)
  const json = JSON.stringify(report)
  for (const rawId of ['live-done', 'arch-incomplete', 'arch-failed', 'arch-cancelled', 'arch-skew', 'dup-team', 'live-running']) {
    assert.ok(!json.includes(rawId), 'raw team id must not leak: ' + rawId)
  }
})

test('benchmarks: derived rates only at minSamples; deterministic cohorts and all four advisory recommendation kinds', () => {
  function makeBenchmark() {
    const snapshots = []
    const traces = []
    const requests = []
    for (let i = 0; i < 5; i += 1) {
      const id = 'fast-team-' + i
      const created = T0 + i * 86_400_000
      snapshots.push(makeTeam({ id, archived: true, template: 'fast-alpha', createdAt: created, members: [member('lead-' + i, 'lead', 'model-a')], tasks: [task('ft-' + i, 'completed', created, created + 600_000)] }))
      traces.push({ kind: 'model', teamId: id, status: 'ok', model: 'model-a', at: created + 1000 })
      requests.push(req(id, 'r-' + i, 'model-a', 'actual', tokens(100_000, 50_000), created + 2000))
    }
    for (let i = 0; i < 5; i += 1) {
      const id = 'slow-team-' + i
      const created = T0 + i * 86_400_000 + 1_000_000
      const duration = 2_400_000
      let tasks
      if (i < 2) tasks = [task('st-' + i, 'completed', created, created + duration)]
      else if (i < 4) tasks = [
        task('st-' + i, 'completed', created, created + duration - 1000),
        task('sf-' + i, 'failed', created + 1000, created + duration, { retryCount: 1, retryCode: 'rate_limit temporary' }),
      ]
      else tasks = [task('sc-' + i, 'cancelled', created, created + duration)]
      snapshots.push(makeTeam({ id, archived: true, template: 'slow-beta', createdAt: created, members: [member('builder-' + i, 'builder', 'model-b', 'working')], tasks, ...(i >= 2 && i < 4 ? { extra: { notes: 'PRIVATE_BENCHMARK_NOTE' } } : {}) }))
      traces.push({ kind: 'model', teamId: id, status: 'ok', model: 'model-b', at: created + 1000 })
      requests.push(req(id, 'r-' + i, 'model-b', 'actual', tokens(200_000, 100_000), created + 2000))
    }
    traces.push(
      { kind: 'retry', teamId: 'slow-team-2', status: 'error', at: T0 + 10, errorCode: '429' },
      { kind: 'retry', teamId: 'slow-team-3', status: 'error', at: T0 + 11, errorCode: '429' },
      { kind: 'approval', teamId: 'slow-team-2', status: 'error', decision: 'denied', at: T0 + 12 },
      { kind: 'approval', teamId: 'slow-team-3', status: 'error', decision: 'expired', at: T0 + 13 },
    )
    return { snapshots, traces, usage: usageReport(requests), modelRates: RATES, generatedAtMs: T0 + 777 }
  }
  const input = makeBenchmark()
  const baseline = JSON.stringify(input)
  const report = buildTeamInsights(input)
  assert.equal(JSON.stringify(input), baseline, 'benchmark inputs stay untouched')
  assert.equal(report.readOnly, true)
  assert.equal(report.advisoryOnly, true)
  const s = report.summary
  assert.equal(s.runs, 10)
  assert.deepEqual(s.outcomes, { completed: 7, failed: 2, cancelled: 1, incomplete: 0 })
  assert.equal(s.completionRate, 0.7)
  assert.deepEqual(s.tasks, { total: 12, completed: 9, failed: 2, cancelled: 1, open: 0 })
  assert.equal(s.taskCompletionRate, 0.75)
  assert.deepEqual(s.wallMs, { totalMs: 15_000_000, meanMs: 1_500_000, medianMs: 1_500_000 })
  assert.deepEqual(s.retries, { traceRetryEvents: 2, snapshotRetrySignals: 2, observedRetrySignals: 4, retriesPerRun: 0.4 })
  assert.deepEqual(s.approvals, { approved: 0, denied: 1, expired: 1, pending: 0, other: 0 })
  assert.deepEqual(s.failureKinds, [
    { kind: 'rate_limit', count: 4 },
    { kind: 'task_failed', count: 2 },
    { kind: 'approval_denied', count: 1 },
    { kind: 'approval_expired', count: 1 },
    { kind: 'task_cancelled', count: 1 },
  ])
  assert.deepEqual(s.tokens.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 2, exactUsd: '2',
    ratesConfigured: true, complete: true, lowerBound: false, incompleteReasons: [],
    unpricedTokens: 0, pricedTokens: 2_250_000, estimatedRequestCount: 0, actualRequestCount: 10,
  })
  assert.deepEqual(s.evidence.trace, { seen: 14, countedForIncludedRuns: 14, ignoredUnmatchedOrExcluded: 0, rejected: 0, runsWithoutTrace: 0 })
  assert.equal(s.evidence.usage.roleAttributedRequests, 10)
  assert.equal(s.evidence.usage.roleUnattributedRequests, 0)

  assert.deepEqual(report.cohorts.templates.map((c) => [c.template, c.runs, c.completionRate, c.wallMs.meanMs, c.tasks.failed, c.tasks.cancelled]), [
    ['fast-alpha', 5, 1, 600_000, 0, 0],
    ['slow-beta', 5, 0.4, 2_400_000, 2, 1],
  ])
  assert.deepEqual(report.cohorts.roles.map((c) => [c.role, c.runs, c.completionRate, c.tokens.cost.exactUsd]), [
    ['builder', 5, 0.4, '1'],
    ['lead', 5, 1, '1'],
  ])
  assert.deepEqual(report.cohorts.models.map((c) => [c.model, c.runs, c.completionRate, c.retries.observedRetrySignals, c.tokens.cost.exactUsd]), [
    ['model-a', 5, 1, 0, '1'],
    ['model-b', 5, 0.4, 4, '1'],
  ])
  for (const cohort of [...report.cohorts.templates, ...report.cohorts.roles, ...report.cohorts.models]) {
    assert.equal(cohort.meetsMinSamples, true)
    assert.equal(cohort.tokens.cost.complete, true)
    assert.ok(!cohort.caveats.includes('small_samples'))
  }
  assert.ok(report.caveats.some((c) => c.code === 'observational_not_causal'))
  assert.ok(report.cohorts.roles.every((role) => role.caveats.includes('role_usage_attributed_only')))
  assert.ok(INSIGHTS_RECOMMENDATION_THRESHOLDS.modelCompletionGap === 0.2)
  assert.ok(INSIGHTS_RECOMMENDATION_THRESHOLDS.lowRoleCompletionRate === 0.75)
  assert.ok(INSIGHTS_RECOMMENDATION_THRESHOLDS.longRunMeanMs === 1_800_000)

  const recs = report.recommendations
  assert.deepEqual(recs.map((r) => [r.kind, r.priority, r.target.dimension, r.target.label]), [
    ['model_switch', 'high', 'model', 'model-b'],
    ['role_staffing', 'high', 'role', 'builder'],
    ['gate_review', 'medium', 'template', 'slow-beta'],
    ['task_split', 'low', 'template', 'slow-beta'],
  ])
  for (const rec of recs) {
    assert.match(rec.id, /^ins_[0-9a-f]{16}$/)
    assert.equal(rec.advisory, true)
    assert.equal(rec.requiresReview, true)
    assert.ok(rec.summary.length > 30)
    assert.ok(rec.caveats.includes('observational_not_causal'))
  }
  assert.equal(new Set(recs.map((r) => r.id)).size, 4)
  assert.deepEqual(recs[0].evidence, { runs: 5, completionRate: 0.4, other: { label: 'model-a', runs: 5, completionRate: 1 }, retries: 4 })
  assert.ok(!recs[0].caveats.includes('cost_incomplete_or_unpriced'))
  assert.deepEqual(recs[1].evidence, { runs: 5, completionRate: 0.4, retries: 4, failedTasks: 2, cancelledTasks: 1 })
  assert.deepEqual(recs[2].evidence, { runs: 5, completionRate: 0.4, deniedApprovals: 1, expiredApprovals: 1 })
  assert.deepEqual(recs[3].evidence, { runs: 5, completionRate: 0.4, meanWallMs: 2_400_000, retries: 4, failedTasks: 2, cancelledTasks: 1 })
  assert.ok(report.caveats.map((c) => c.code).includes('retry_sources_may_overlap'))
  assert.ok(!JSON.stringify(report).includes('PRIVATE_'))

  // Repeated and order-reversed inputs produce byte-identical reports and stable ids.
  const repeated = buildTeamInsights(makeBenchmark())
  assert.equal(JSON.stringify(repeated), JSON.stringify(report))
  const reversedInput = makeBenchmark()
  reversedInput.snapshots.reverse()
  reversedInput.traces.reverse()
  reversedInput.usage.requests.reverse()
  const reversed = buildTeamInsights(reversedInput)
  assert.equal(JSON.stringify(reversed), JSON.stringify(report))
  assert.deepEqual(reversed.recommendations.map((r) => r.id), recs.map((r) => (r.id)))

  // Raising the threshold above every cohort suppresses per-cohort rates, means and every recommendation.
  // The overall summary still has ten eligible runs, so its own derived statistics remain available (10 >= 6).
  const suppressed = buildTeamInsights({ ...makeBenchmark(), minSamples: 6 })
  assert.deepEqual(suppressed.config, { minSamples: 6 })
  assert.equal(suppressed.summary.runs, 10)
  assert.deepEqual(suppressed.summary.outcomes, { completed: 7, failed: 2, cancelled: 1, incomplete: 0 })
  assert.equal(suppressed.summary.completionRate, 0.7)
  assert.equal(suppressed.summary.taskCompletionRate, 0.75)
  assert.deepEqual(suppressed.summary.wallMs, { totalMs: 15_000_000, meanMs: 1_500_000, medianMs: 1_500_000 })
  assert.equal(suppressed.summary.retries.retriesPerRun, 0.4)
  assert.equal(suppressed.summary.retries.observedRetrySignals, 4)
  for (const cohort of [...suppressed.cohorts.templates, ...suppressed.cohorts.roles, ...suppressed.cohorts.models]) {
    assert.equal(cohort.meetsMinSamples, false)
    assert.equal(cohort.completionRate, null)
    assert.equal(cohort.taskCompletionRate, null)
    assert.equal(cohort.wallMs.meanMs, null)
    assert.equal(cohort.wallMs.medianMs, null)
    assert.equal(cohort.retries.retriesPerRun, null)
    assert.ok(cohort.caveats.includes('small_samples'))
  }
  assert.deepEqual(suppressed.recommendations, [])
  assert.ok(suppressed.caveats.some((c) => c.code === 'small_samples'))
})
test('cost honesty: missing rates, partially priced requests, estimates and zero-usage scopes are labeled separately', () => {
  const rates = {
    'model-priced': { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    'model-partial': { inputUsdPerMillion: 1, outputUsdPerMillion: 0 },
  }
  const u1 = makeTeam({ id: 'cost-1', archived: true, template: 'cost', members: [member('m1', 'dev', 'model-priced')], tasks: [task('c1', 'completed')] })
  const u2 = makeTeam({ id: 'cost-2', archived: true, template: 'cost', tasks: [task('c2', 'completed')] })
  const u3 = makeTeam({ id: 'cost-3', archived: true, template: 'cost', tasks: [task('c3', 'completed')] })
  const u4 = makeTeam({ id: 'cost-4', archived: true, template: 'cost', members: [member('m4', 'dev', 'model-priced')], tasks: [task('c4', 'completed')] })
  const requests = [
    req('cost-2', 'r2', 'model-unpriced', 'actual', tokens(1000, 500)),
    req('cost-3', 'r3', 'model-partial', 'actual', tokens(1_000_000, 0, 500_000, 0)),
    req('cost-4', 'r4', 'model-priced', 'estimate', tokens(1_000_000, 0)),
  ]
  const report = buildTeamInsights({ snapshots: [u1, u2, u3, u4], usage: usageReport(requests), modelRates: rates, minSamples: 1, generatedAtMs: T0 })
  const tokensAll = report.summary.tokens
  assert.equal(tokensAll.requestCount, 3)
  assert.equal(tokensAll.actualRequestCount, 2)
  assert.equal(tokensAll.estimatedRequestCount, 1)
  assert.equal(tokensAll.tokensFromActual, 1_501_500)
  assert.equal(tokensAll.tokensFromEstimate, 1_000_000)
  assert.equal(tokensAll.totalTokens, 2_501_500)
  assert.equal(tokensAll.tokensByCategory.input, 2_001_000)
  assert.equal(tokensAll.tokensByCategory.output, 500)
  assert.equal(tokensAll.tokensByCategory.cacheRead, 500_000)
  assert.equal(tokensAll.pricedTokens, 2_000_000)
  assert.equal(tokensAll.unpricedTokens, 501_500)
  assert.deepEqual(tokensAll.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 2, exactUsd: '2',
    ratesConfigured: true, complete: false, lowerBound: true,
    incompleteReasons: ['estimated_usage', 'unpriced_tokens'],
    unpricedTokens: 501_500, pricedTokens: 2_000_000, estimatedRequestCount: 1, actualRequestCount: 2,
  })
  assert.deepEqual(report.cohorts.models.map((c) => c.model), ['model-partial', 'model-priced', 'model-unpriced'])
  const [partial, priced, unpriced] = report.cohorts.models

  // Partly priced actual request: priced input contributes exactly; unpriced cache tokens keep it a lower bound.
  assert.equal(partial.runs, 1)
  assert.equal(partial.tokens.pricedTokens, 1_000_000)
  assert.equal(partial.tokens.unpricedTokens, 500_000)
  assert.equal(partial.tokens.estimatedRequestCount, 0)
  assert.deepEqual(partial.tokens.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 1, exactUsd: '1',
    ratesConfigured: true, complete: false, lowerBound: true, incompleteReasons: ['unpriced_tokens'],
    unpricedTokens: 500_000, pricedTokens: 1_000_000, estimatedRequestCount: 0, actualRequestCount: 1,
  })
  assert.ok(partial.caveats.includes('cost_incomplete_or_unpriced'))
  assert.ok(partial.caveats.includes('estimated_usage_present') === false)

  // No requests at all for a configured rate card: exact zero USD, complete, not a lower bound.
  assert.equal(priced.runs, 2)
  assert.equal(priced.tokens.requestCount, 1)
  assert.equal(priced.tokens.estimatedRequestCount, 1)
  assert.equal(priced.tokens.actualRequestCount, 0)
  assert.deepEqual(priced.tokens.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 1, exactUsd: '1',
    ratesConfigured: true, complete: false, lowerBound: false, incompleteReasons: ['estimated_usage'],
    unpricedTokens: 0, pricedTokens: 1_000_000, estimatedRequestCount: 1, actualRequestCount: 0,
  })
  assert.ok(priced.caveats.includes('estimated_usage_present'))
  assert.ok(priced.caveats.includes('cost_incomplete_or_unpriced'))
  assert.ok(priced.caveats.includes('missing_usage_evidence'))

  // Entirely unpriced actual usage is a lower bound whose priced subtotal happens to be zero.
  assert.equal(unpriced.runs, 1)
  assert.equal(unpriced.tokens.totalTokens, 1500)
  assert.equal(unpriced.tokens.pricedTokens, 0)
  assert.equal(unpriced.tokens.unpricedTokens, 1500)
  assert.deepEqual(unpriced.tokens.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0, exactUsd: '0',
    ratesConfigured: true, complete: false, lowerBound: true, incompleteReasons: ['unpriced_tokens'],
    unpricedTokens: 1500, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 1,
  })
  assert.equal(unpriced.tokens.cost.isBilled, false)
  assert.ok(unpriced.caveats.includes('cost_incomplete_or_unpriced'))

  // The single role sees only its unambiguous estimate; all other team requests stay outside its token/cost scope.
  assert.deepEqual(report.cohorts.roles.map((c) => c.role), ['dev'])
  assert.equal(report.cohorts.roles[0].tokens.totalTokens, 1_000_000)
  assert.equal(report.cohorts.roles[0].tokens.cost.exactUsd, '1')
  assert.deepEqual(report.cohorts.roles[0].usageAttribution, { attributedRequests: 1, unattributedTeamRequests: 0 })
  assert.equal(report.summary.evidence.usage.roleAttributedRequests, 1)
  assert.equal(report.summary.evidence.usage.roleUnattributedRequests, 2)
  assert.ok(report.caveats.some((c) => c.code === 'role_usage_unattributed'))

  // No explicit rates: no numeric USD claim is invented, not even by reusing the ledger's global totals.
  const noRates = buildTeamInsights({
    snapshots: [u4], usage: usageReport([req('cost-4', 'r4', 'model-priced', 'actual', tokens(1_000_000, 0))]), minSamples: 1, generatedAtMs: T0,
  })
  const bare = noRates.summary.tokens
  assert.equal(bare.totalTokens, 1_000_000)
  assert.equal(bare.pricedTokens, 0)
  assert.equal(bare.unpricedTokens, 1_000_000)
  assert.deepEqual(bare.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null,
    ratesConfigured: false, complete: false, lowerBound: true, incompleteReasons: ['no_explicit_rates'],
    unpricedTokens: 1_000_000, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 1,
  })
  assert.deepEqual(noRates.cohorts.templates[0].tokens.cost, bare.cost)
  assert.deepEqual(noRates.cohorts.models[0].tokens.cost, bare.cost)
  assert.deepEqual(noRates.cohorts.roles[0].tokens.cost, bare.cost)
  assert.ok(noRates.caveats.some((c) => c.code === 'cost_incomplete_or_unpriced'))

  // No runs and no rates: still no numeric claim; lowerBound is false because there are no tokens at all.
  const empty = buildTeamInsights({ snapshots: [], generatedAtMs: T0 })
  assert.equal(empty.summary.runs, 0)
  assert.equal(empty.summary.completionRate, null)
  assert.deepEqual(empty.summary.tokens, {
    requestCount: 0, actualRequestCount: 0, estimatedRequestCount: 0, totalTokens: 0,
    tokensByCategory: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, tokensFromActual: 0, tokensFromEstimate: 0,
    unpricedTokens: 0, pricedTokens: 0,
    cost: {
      kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null,
      ratesConfigured: false, complete: false, lowerBound: false, incompleteReasons: ['no_explicit_rates'],
      unpricedTokens: 0, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 0,
    },
  })
  assert.deepEqual(empty.cohorts, { templates: [], roles: [], models: [] })
  assert.deepEqual(empty.runs, [])
  assert.deepEqual(empty.recommendations, [])
  assert.deepEqual(empty.caveats.map((c) => c.code), ['no_eligible_runs'])
})

test('privacy: only redacted labels, fixed failure kinds and opaque identifiers leave the pure builder', () => {
  const rawModel = 'model-x api_key=MODEL_SECRET_BETA'
  const rawRole = 'reviewer token=ROLE_SECRET_ALPHA'
  const rawTemplate = 'template-Z Authorization: Bearer TEMPLATE_SECRET_GAMMA'
  const raw = makeTeam({
    id: 'team-private-id-sentinel', archived: true, template: rawTemplate,
    members: [
      member('member-private-id-sentinel-1', rawRole, rawModel, 'idle', { reasoningEffort: 'PRIVATE_REASONING', toolPolicy: 'PRIVATE_TOOL_POLICY' }),
      member('member-private-id-sentinel-2', 'r'.repeat(120), 'm'.repeat(120)),
    ],
    tasks: [
      task('task-private-id-sentinel-1', 'completed', T0, T0 + 60_000, { retryCount: 1, retryCode: 'auth_failed PASSWORD=RETRY_SECRET_DELTA', output: 'PRIVATE_TASK_OUTPUT_SENTINEL' }),
      task('task-private-id-sentinel-2', 'completed', T0 + 60_000, T0 + 120_000),
    ],
  })
  const traces = [
    { kind: 'retry', teamId: 'team-private-id-sentinel', status: 'error', errorCode: 'rate_limit TOKEN=TRACE_SECRET_EPSILON', metadata: { password: 'PRIVATE_METADATA_PASSWORD' } },
    { kind: 'approval', teamId: 'team-private-id-sentinel', status: 'error', decision: 'denied', approvalId: 'PRIVATE_APPROVAL_ID' },
    { kind: 'model', teamId: 'team-private-id-sentinel', status: 'error', model: rawModel, errorCode: 'provider_error code=TRACE_ERROR_SECRET_ZETA' },
    { kind: 'tool', teamId: 'team-private-id-sentinel', status: 'error', errorCode: 'secret tool error TRACE_TOOL_TEXT', toolName: 'PRIVATE_TOOL_NAME' },
    { kind: 'status', teamId: 'team-private-id-sentinel', status: 'ok', state: 'PRIVATE_STATUS_STATE' },
  ]
  const requests = [req('team-private-id-sentinel', 'request-private-id-sentinel', rawModel, 'actual', tokens(1000, 200))]
  requests[0].metadata = { authorization: 'Bearer USAGE_SECRET_ETA' }
  const report = buildTeamInsights({ snapshots: [raw], traces, usage: usageReport(requests), minSamples: 1, generatedAtMs: T0 })
  assert.equal(report.summary.runs, 1)
  assert.equal(report.summary.retries.observedRetrySignals, 2)
  assert.equal(report.summary.retries.traceRetryEvents, 1)
  assert.equal(report.summary.retries.snapshotRetrySignals, 1)
  assert.deepEqual(report.summary.approvals, { approved: 0, denied: 1, expired: 0, pending: 0, other: 0 })
  assert.deepEqual(report.summary.failureKinds, [
    { kind: 'approval_denied', count: 1 }, { kind: 'auth', count: 1 }, { kind: 'model_error', count: 1 },
    { kind: 'rate_limit', count: 1 }, { kind: 'tool_error', count: 1 },
  ])
  assert.deepEqual(report.summary.evidence.trace, { seen: 5, countedForIncludedRuns: 5, ignoredUnmatchedOrExcluded: 0, rejected: 0, runsWithoutTrace: 0 })
  assert.equal(report.summary.tokens.totalTokens, 1200)
  assert.equal(report.summary.tokens.cost.exactUsd, null)
  assert.equal(report.summary.tokens.cost.valueUsd, null)

  const template = report.cohorts.templates[0].template
  assert.ok(template.includes('[REDACTED]'))
  assert.ok(!template.includes('TEMPLATE_SECRET_GAMMA'))
  assert.ok(template.length <= 64)
  const reviewer = report.cohorts.roles.find((role) => role.role.startsWith('reviewer'))
  assert.ok(reviewer)
  assert.ok(reviewer.role.includes('[REDACTED]'))
  assert.ok(!reviewer.role.includes('ROLE_SECRET_ALPHA'))
  assert.ok(reviewer.role.length <= 64)
  assert.equal(reviewer.tokens.totalTokens, 1200)
  assert.deepEqual(reviewer.members, { observations: 1, idle: 1, working: 0, removed: 0 })
  const longRole = report.cohorts.roles.find((role) => role.role.startsWith('rrr'))
  assert.ok(longRole)
  assert.equal(Array.from(longRole.role).length, 64)
  assert.ok(longRole.role.endsWith('...'))
  assert.equal(longRole.tokens.totalTokens, 0)
  const model = report.cohorts.models.find((entry) => entry.model.startsWith('model-x'))
  assert.ok(model)
  assert.ok(model.model.includes('[REDACTED]'))
  assert.ok(!model.model.includes('MODEL_SECRET_BETA'))
  assert.ok(model.model.length <= 80)
  assert.equal(model.tokens.totalTokens, 1200)
  const longModel = report.cohorts.models.find((entry) => entry.model.startsWith('mmm'))
  assert.ok(longModel)
  assert.equal(Array.from(longModel.model).length, 80)
  assert.ok(longModel.model.endsWith('...'))
  const run = report.runs[0]
  assert.match(run.runId, /^run-[0-9a-f]{16}$/)
  assert.equal(run.template, template)

  const json = JSON.stringify(report)
  const forbidden = [
    'PRIVATE_', 'ROLE_SECRET_ALPHA', 'MODEL_SECRET_BETA', 'TEMPLATE_SECRET_GAMMA', 'RETRY_SECRET_DELTA',
    'TRACE_SECRET_EPSILON', 'TRACE_ERROR_SECRET_ZETA', 'USAGE_SECRET_ETA', 'TRACE_TOOL_TEXT',
    'authorization', 'reasoningEffort', 'toolPolicy', 'executionPrompt',
    'team-private-id-sentinel', 'member-private-id-sentinel', 'task-private-id-sentinel', 'request-private-id-sentinel',
    'PRIVATE_APPROVAL_ID', 'PRIVATE_TOOL_NAME', 'PRIVATE_STATUS_STATE', 'PRIVATE_METADATA_PASSWORD',
  ]
  for (const needle of forbidden) assert.ok(!json.includes(needle), 'report leaked forbidden text: ' + needle)
  // Failure kinds and caveats are fixed vocabulary, not caller-supplied error text.
  for (const entry of report.summary.failureKinds) assert.match(entry.kind, /^(approval_denied|approval_expired|auth|network|cancelled|timeout|validation|rate_limit|tool_error|model_error|other_error|task_failed|task_cancelled)$/)
  // Even hashing the raw id does not produce an invertible or raw identifier in output.
  assert.equal(run.runId, 'run-' + sha256('agent-teams-insights-run-v1\u0000' + 'team-private-id-sentinel').slice(0, 16))
})

test('role attribution is conservative for shared models, aliases and unknown models; usage hygiene is auditable', () => {
  const rawTeam = makeTeam({
    id: 'team-attribution', archived: true, template: 'attribution',
    members: [
      member('w', 'writer', 'shared-model'), member('e', 'editor', 'shared-model'), member('s', 'solo', 'solo-model'),
      member('d', 'developer', 'legacy-model', 'idle', { activeModel: 'new-model' }),
    ],
    tasks: [task('at', 'completed', T0, T0 + 1000)],
  })
  const r2 = req('team-attribution', 'r2', 'solo-model', 'actual', tokens(200, 0))
  const badSum = req('team-attribution', 'bad-sum', 'solo-model', 'actual', tokens(5, 0))
  badSum.totalTokens = 99
  const badNegative = req('team-attribution', 'bad-negative', 'solo-model', 'actual', tokens(-1, 0))
  const badSource = req('team-attribution', 'bad-source', 'solo-model', 'actual', tokens(5, 0))
  badSource.source = 'manual'
  const requests = [
    req('team-attribution', 'r1', 'shared-model', 'actual', tokens(100, 0)),
    r2,
    { ...r2 },
    req('team-attribution', 'r3', 'legacy-model', 'actual', tokens(300, 0)),
    req('team-attribution', 'r3', 'legacy-model', 'actual', tokens(999, 0)),
    req('team-attribution', 'r4', 'new-model', 'actual', tokens(400, 0)),
    req('team-attribution', 'r5', 'unknown-model', 'estimate', tokens(0, 500)),
    req('other-team', 'r-other', 'solo-model', 'actual', tokens(50, 0)),
    null,
    badSum,
    badNegative,
    badSource,
  ]
  const traces = [
    { kind: 'bogus', teamId: 'team-attribution', status: 'ok' },
    { kind: 'retry', teamId: 'team-attribution', status: 'error', errorCode: 'rate_limit' },
    { kind: 'retry', teamId: 'other-team', status: 'error', errorCode: 'rate_limit' },
    { kind: 'retry', teamId: 'team-attribution', status: 'error', errorCode: 'auth token=PRIVATE_TRACE_TOKEN' },
  ]
  const report = buildTeamInsights({ snapshots: [rawTeam], traces, usage: usageReport(requests), minSamples: 1, generatedAtMs: T0 })
  const s = report.summary
  assert.equal(s.runs, 1)
  assert.equal(s.tokens.requestCount, 4)
  assert.equal(s.tokens.actualRequestCount, 3)
  assert.equal(s.tokens.estimatedRequestCount, 1)
  assert.equal(s.tokens.tokensFromActual, 700)
  assert.equal(s.tokens.tokensFromEstimate, 500)
  assert.equal(s.tokens.totalTokens, 1200)
  assert.equal(s.tokens.cost.exactUsd, null)
  assert.equal(s.tokens.cost.lowerBound, true)
  assert.deepEqual(s.tokens.cost.incompleteReasons, ['estimated_usage', 'no_explicit_rates'])
  assert.deepEqual(s.retries, { traceRetryEvents: 2, snapshotRetrySignals: 0, observedRetrySignals: 2, retriesPerRun: 2 })
  assert.deepEqual(s.failureKinds, [{ kind: 'auth', count: 1 }, { kind: 'rate_limit', count: 1 }])
  assert.deepEqual(s.evidence.trace, { seen: 4, countedForIncludedRuns: 2, ignoredUnmatchedOrExcluded: 1, rejected: 1, runsWithoutTrace: 0 })
  assert.deepEqual(s.evidence.usage, {
    provided: true, requestsSeen: 12, requestsIncluded: 4, ignoredUnmatchedOrExcluded: 1, rejected: 5,
    duplicateRequests: 2, runsWithoutUsage: 0, roleAttributedRequests: 2, roleUnattributedRequests: 2,
  })
  assert.deepEqual(report.cohorts.roles.map((c) => c.role), ['developer', 'editor', 'solo', 'writer'])
  const byRole = new Map(report.cohorts.roles.map((c) => [c.role, c]))
  const developer = byRole.get('developer')
  assert.equal(developer.tokens.requestCount, 1)
  assert.equal(developer.tokens.totalTokens, 400)
  assert.equal(developer.tokens.tokensFromActual, 400)
  assert.equal(developer.tokens.tokensFromEstimate, 0)
  assert.deepEqual(developer.usageAttribution, { attributedRequests: 1, unattributedTeamRequests: 3 })
  assert.deepEqual(developer.members, { observations: 1, idle: 1, working: 0, removed: 0 })
  const solo = byRole.get('solo')
  assert.equal(solo.tokens.requestCount, 1)
  assert.equal(solo.tokens.totalTokens, 200)
  assert.deepEqual(solo.usageAttribution, { attributedRequests: 1, unattributedTeamRequests: 3 })
  for (const role of ['writer', 'editor']) {
    const cohort = byRole.get(role)
    assert.equal(cohort.runs, 1)
    assert.equal(cohort.tokens.requestCount, 0)
    assert.equal(cohort.tokens.totalTokens, 0)
    assert.equal(cohort.tokens.cost.complete, false)
    assert.deepEqual(cohort.usageAttribution, { attributedRequests: 0, unattributedTeamRequests: 4 })
    assert.ok(cohort.caveats.includes('role_usage_attributed_only'))
  }
  for (const cohort of report.cohorts.roles) assert.ok(cohort.caveats.includes('role_usage_attributed_only'))
  assert.ok(report.caveats.map((c) => c.code).includes('role_usage_unattributed'))

  // Model cohorts include configured, observed and usage-only model names; each counts only its own requests.
  assert.deepEqual(report.cohorts.models.map((c) => [c.model, c.runs, c.tokens.requestCount, c.tokens.totalTokens, c.tokens.estimatedRequestCount]), [
    ['legacy-model', 1, 0, 0, 0],
    ['new-model', 1, 1, 400, 0],
    ['shared-model', 1, 1, 100, 0],
    ['solo-model', 1, 1, 200, 0],
    ['unknown-model', 1, 1, 500, 1],
  ])
  const longModel = report.cohorts.models.find((c) => c.model === 'unknown-model')
  assert.equal(longModel.tokens.cost.lowerBound, true)
  assert.ok(longModel.caveats.includes('estimated_usage_present'))
  assert.ok(report.caveats.some((c) => c.code === 'cohorts_overlap_not_additive'))
  const json = JSON.stringify(report)
  assert.ok(!json.includes('PRIVATE_'))
  assert.ok(!json.includes('other-team'))
})

test('input and configuration validation rejects malformed envelopes and invalid numeric bounds', () => {
  assert.ok(new InsightsError('invalid_input', 'x') instanceof Error)
  for (const input of [
    null, undefined, [], 'x', 42, {},
    { snapshots: 'not-an-array' }, { snapshots: [] , traces: 'bad' }, { snapshots: [], traces: {} },
    { snapshots: [], minSamples: 0 }, { snapshots: [], minSamples: -1 }, { snapshots: [], minSamples: 1.5 },
    { snapshots: [], minSamples: NaN }, { snapshots: [], minSamples: Infinity }, { snapshots: [], minSamples: '5' },
    { snapshots: [], minSamples: Number.MAX_SAFE_INTEGER + 1 },
    { snapshots: [], generatedAtMs: -1 }, { snapshots: [], generatedAtMs: 1.5 }, { snapshots: [], generatedAtMs: NaN },
    { snapshots: [], generatedAtMs: Infinity }, { snapshots: [], generatedAtMs: INSIGHTS_MAX_TIME_MS + 1 }, { snapshots: [], generatedAtMs: '0' },
  ]) expectCode(() => buildTeamInsights(input), 'invalid_input')
  const maxTimeReport = buildTeamInsights({ snapshots: [], generatedAtMs: INSIGHTS_MAX_TIME_MS })
  assert.equal(maxTimeReport.generatedAtMs, INSIGHTS_MAX_TIME_MS)
  assert.equal(maxTimeReport.summary.runs, 0)

  const goodRate = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 }
  for (const modelRates of [
    [], 'rates', { '': goodRate }, { m: 'not-a-rate' }, { m: { inputUsdPerMillion: 1 } },
    { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, extra: 3 } },
    { m: { inputUsdPerMillion: -1, outputUsdPerMillion: 2 } }, { m: { inputUsdPerMillion: NaN, outputUsdPerMillion: 2 } },
    { m: { inputUsdPerMillion: 1, outputUsdPerMillion: Infinity } }, { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: -0.1 } },
    { m: { inputUsdPerMillion: '1', outputUsdPerMillion: 2 } },
  ]) expectCode(() => buildTeamInsights({ snapshots: [], modelRates }), 'invalid_input')

  for (const usage of [
    [], 'usage', {}, { schema: 'wrong', version: 1, requests: [] }, { schema: 'agent-teams-usage-budget-report', version: 2, requests: [] },
    { schema: 'agent-teams-usage-budget-report', version: 1, requests: {} }, { schema: 'agent-teams-usage-budget-report', version: 1 },
  ]) expectCode(() => buildTeamInsights({ snapshots: [], usage }), 'invalid_input')

  for (const options of [
    null, undefined, [], 'x', {},
    { dir: '' }, { dir: 42 }, { dir: 'x', maxRecordBytes: 0 }, { dir: 'x', maxRecordBytes: -5 }, { dir: 'x', maxRecordBytes: 1.5 },
    { dir: 'x', maxRecordBytes: NaN }, { dir: 'x', maxRecordBytes: Infinity }, { dir: 'x', maxRecordBytes: '1024' },
    { dir: 'x', lockTimeoutMs: -1 }, { dir: 'x', lockTimeoutMs: 0.5 }, { dir: 'x', lockTimeoutMs: NaN },
    { dir: 'x', lockStaleMs: 99 }, { dir: 'x', lockStaleMs: 0 }, { dir: 'x', lockStaleMs: 100.5 }, { dir: 'x', lockStaleMs: NaN },
  ]) expectCode(() => new InsightsStore(options), 'invalid_config')
  // Valid boundary values construct without touching the filesystem.
  const boundary = new InsightsStore({ dir: path.join(tmpdir(), 'agent-teams-insights-never-created-' + Date.now()), maxRecordBytes: 1, lockTimeoutMs: 0, lockStaleMs: 100 })
  assert.equal(path.basename(boundary.filePath), 'insights.json')
})
async function expectRejectCode(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof InsightsError, 'expected InsightsError, got ' + String(error))
    assert.equal(error.code, code)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

function simpleReport(tag) {
  const snap = makeTeam({ id: 'persist-team-' + tag, template: 'persist', tasks: [task('pt', 'completed', T0, T0 + 1000)] })
  return buildTeamInsights({ snapshots: [snap], generatedAtMs: T0 + tag, minSamples: 1 })
}

test('checksummed insight records serialize deterministically and reject truncation, tampering and malformed envelopes', () => {
  const report = simpleReport(1)
  const text = serializeInsightsRecord(report, { revision: 1, savedAtMs: T0 + 5 })
  assert.ok(text.endsWith('\n'))
  const parsed = JSON.parse(text)
  assert.deepEqual(Object.keys(parsed), ['schema', 'version', 'revision', 'savedAtMs', 'digest', 'report'])
  assert.equal(parsed.schema, INSIGHTS_RECORD_SCHEMA)
  assert.equal(parsed.version, INSIGHTS_RECORD_VERSION)
  assert.equal(parsed.revision, 1)
  assert.equal(parsed.savedAtMs, T0 + 5)
  assert.deepEqual(parsed.digest, { algorithm: 'sha256', value: sha256(JSON.stringify(report)) })
  assert.deepEqual(parsed.report, report)
  assert.equal(parsed.report.readOnly, true)
  assert.equal(parsed.report.advisoryOnly, true)
  assert.equal(serializeInsightsRecord(report, { revision: 1, savedAtMs: T0 + 5 }), text)
  assert.notEqual(serializeInsightsRecord(report, { revision: 2, savedAtMs: T0 + 5 }), text)
  assert.deepEqual(parseInsightsRecord(text), parsed)
  assert.deepEqual(parseInsightsRecord(new TextEncoder().encode(text)), parsed)
  assert.deepEqual(parseInsightsRecord(Buffer.from(text, 'utf8')), parsed)

  const expectCorrupt = (input, pattern) => {
    assert.throws(() => parseInsightsRecord(input), (error) => {
      assert.ok(error instanceof InsightsError, 'expected InsightsError for corrupt input')
      assert.equal(error.code, 'corrupt_store')
      if (pattern) assert.match(error.message, pattern)
      return true
    })
  }
  expectCorrupt(undefined, /JSON text or bytes/)
  expectCorrupt(null, /JSON text or bytes/)
  expectCorrupt(42, /JSON text or bytes/)
  expectCorrupt({}, /JSON text or bytes/)
  expectCorrupt('', /not valid JSON/)
  expectCorrupt('not-json', /not valid JSON/)
  expectCorrupt('null', /must be a JSON object/)
  expectCorrupt('[]', /must be a JSON object/)
  expectCorrupt(text.slice(0, text.length - 7), /not valid JSON/)
  assert.deepEqual(parseInsightsRecord(text.trim()), parsed)
  expectCorrupt(text + '{}', /not valid JSON/)
  expectCorrupt('\ufeff' + text, /not valid JSON/)

  const clone = () => JSON.parse(JSON.stringify(parsed))
  const serialized = (value) => JSON.stringify(value)
  let bad = clone(); bad.extra = true
  expectCorrupt(serialized(bad), /envelope has missing or unexpected fields/)
  bad = clone(); delete bad.revision
  expectCorrupt(serialized(bad), /envelope has missing or unexpected fields/)
  bad = clone(); bad.schema = 'other'
  expectCorrupt(serialized(bad), /schema mismatch/)
  bad = clone(); bad.version = 2
  expectCorrupt(serialized(bad), /unsupported insights record version/)
  for (const revision of [0, -1, 1.5, '1', null]) {
    bad = clone(); bad.revision = revision
    expectCorrupt(serialized(bad), /revision must be/)
  }
  for (const savedAtMs of [-1, 1.5, '0', null, INSIGHTS_MAX_TIME_MS + 1]) {
    bad = clone(); bad.savedAtMs = savedAtMs
    expectCorrupt(serialized(bad), /savedAtMs is invalid/)
  }
  bad = clone(); bad.digest = { algorithm: 'md5', value: parsed.digest.value }
  expectCorrupt(serialized(bad), /unsupported insights record digest algorithm/)
  for (const digest of [
    { algorithm: 'sha256', value: 'z'.repeat(64) }, { algorithm: 'sha256', value: 'a'.repeat(63) },
    { algorithm: 'sha256', value: parsed.digest.value.toUpperCase() }, { algorithm: 'sha256' }, { algorithm: 'sha256', value: parsed.digest.value, extra: true },
  ]) {
    bad = clone(); bad.digest = digest
    expectCorrupt(serialized(bad), /digest is malformed/)
  }
  bad = clone(); bad.digest.value = sha256('something else')
  expectCorrupt(serialized(bad), /digest mismatch/)
  bad = clone(); bad.report.generatedAtMs = T0 + 999
  expectCorrupt(serialized(bad), /digest mismatch/)
  bad = clone(); bad.report.summary.runs = 999
  expectCorrupt(serialized(bad), /digest mismatch/)
  bad = clone(); bad.report.readOnly = false
  expectCorrupt(serialized(bad), /readOnly and advisoryOnly/)
  bad = clone(); bad.report.schema = 'wrong'
  expectCorrupt(serialized(bad), /unsupported insights report schema/)
  // The digest is an accidental-corruption check, not a secret-key signature; no authenticity is claimed.
  const raw = clone(); raw.report.summary.runs = 999; raw.digest.value = sha256(serialized(raw.report))
  assert.equal(parseInsightsRecord(serialized(raw)).report.summary.runs, 999)

  // Serialization validates both the report shape and the revision/timestamp metadata before emitting anything.
  expectCode(() => serializeInsightsRecord(null, { revision: 1, savedAtMs: T0 }), 'invalid_input')
  expectCode(() => serializeInsightsRecord({}, { revision: 1, savedAtMs: T0 }), 'invalid_input')
  const brokenReport = simpleReport(2); brokenReport.advisoryOnly = false
  expectCode(() => serializeInsightsRecord(brokenReport, { revision: 1, savedAtMs: T0 }), 'invalid_input')
  for (const meta of [
    null, undefined, {}, { revision: 0, savedAtMs: T0 }, { revision: -1, savedAtMs: T0 }, { revision: 1.5, savedAtMs: T0 },
    { revision: '1', savedAtMs: T0 }, { revision: Number.MAX_SAFE_INTEGER + 1, savedAtMs: T0 },
    { revision: 1, savedAtMs: -1 }, { revision: 1, savedAtMs: 1.5 }, { revision: 1, savedAtMs: '0' }, { revision: 1, savedAtMs: INSIGHTS_MAX_TIME_MS + 1 },
  ]) expectCode(() => serializeInsightsRecord(report, meta), 'invalid_input')
})

test('store creates a versioned record on first save, increments revisions atomically, and never creates state on reads', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-teams-insights-store-'))
  try {
    const dir = path.join(root, 'not-yet', 'nested')
    const store = new InsightsStore({ dir })
    assert.equal(store.filePath, path.join(path.resolve(dir), 'insights.json'))
    assert.equal(await store.read(), null)
    assert.equal(await store.readRecord(), null)
    assert.equal(await store.revision(), 0)
    await assert.rejects(stat(dir), (error) => error.code === 'ENOENT')

    const r1 = simpleReport(1)
    const saved1 = await store.save(r1, T0 + 100)
    assert.equal(saved1.revision, 1)
    assert.equal(saved1.savedAtMs, T0 + 100)
    assert.equal(saved1.path, store.filePath)
    assert.deepEqual(saved1.digest, { algorithm: 'sha256', value: sha256(JSON.stringify(r1)) })
    const disk1 = await readFile(store.filePath, 'utf8')
    assert.equal(saved1.bytes, Buffer.byteLength(disk1, 'utf8'))
    assert.equal(disk1, serializeInsightsRecord(r1, { revision: 1, savedAtMs: T0 + 100 }))
    assert.deepEqual(await readdir(dir), ['insights.json'])
    const record1 = await store.readRecord()
    assert.deepEqual(record1, { schema: INSIGHTS_RECORD_SCHEMA, version: INSIGHTS_RECORD_VERSION, revision: 1, savedAtMs: T0 + 100, digest: saved1.digest, report: r1 })
    assert.deepEqual(await store.read(), r1)
    assert.equal(await store.revision(), 1)

    const saved2 = await store.save(r1, T0 + 101)
    assert.equal(saved2.revision, 2)
    assert.equal(saved2.bytes, saved1.bytes)
    assert.deepEqual(saved2.digest, saved1.digest)
    assert.equal(await readFile(store.filePath, 'utf8'), serializeInsightsRecord(r1, { revision: 2, savedAtMs: T0 + 101 }))
    assert.equal((await store.readRecord()).savedAtMs, T0 + 101)
    assert.equal(await store.revision(), 2)

    const r2 = simpleReport(2)
    const saved3 = await new InsightsStore({ dir }).save(r2, T0 + 102)
    assert.equal(saved3.revision, 3)
    assert.deepEqual(await store.read(), r2)
    assert.equal(await store.revision(), 3)
    assert.deepEqual((await readdir(dir)).sort(), ['insights.json'])

    // Refuse to overwrite corruption or to leave a partial record when the report itself is invalid.
    const validText = await readFile(store.filePath, 'utf8')
    const tampered = validText.replace('"generatedAtMs":' + (T0 + 2), '"generatedAtMs":' + (T0 + 99))
    assert.notEqual(tampered, validText)
    await writeFile(store.filePath, tampered, 'utf8')
    for (const operation of [() => store.read(), () => store.readRecord(), () => store.revision(), () => store.save(simpleReport(3), T0 + 103)]) {
      await assert.rejects(operation(), (error) => {
        assert.ok(error instanceof InsightsError)
        assert.equal(error.code, 'corrupt_store')
        assert.match(error.message, /digest mismatch/)
        assert.equal(error.path, store.filePath)
        return true
      })
    }
    assert.equal(await readFile(store.filePath, 'utf8'), tampered)
    assert.deepEqual((await readdir(dir)).sort(), ['insights.json'])
    await writeFile(store.filePath, validText, 'utf8')
    assert.deepEqual(await store.read(), r2)

    const freshDir = path.join(root, 'invalid-report-never-created')
    const freshStore = new InsightsStore({ dir: freshDir })
    await expectRejectCode(freshStore.save({}), 'invalid_input', /insights report/)
    await expectRejectCode(freshStore.save(r2, -1), 'invalid_input', /savedAtMs/)
    await assert.rejects(stat(freshDir), (error) => error.code === 'ENOENT')

    // Oversize output is rejected before any temp or final file is produced, and releases its lock.
    const lowDir = path.join(root, 'low-limit')
    const lowStore = new InsightsStore({ dir: lowDir, maxRecordBytes: 100 })
    await expectRejectCode(lowStore.save(r1, T0 + 200), 'invalid_input', /exceeds maxRecordBytes \(100\)/)
    assert.equal(await lowStore.read(), null)
    assert.deepEqual(await readdir(lowDir), [])

    // Oversize on-disk input is reported as corrupt_store without parsing it into a report.
    const hugeDir = path.join(root, 'huge-read')
    await mkdir(hugeDir, { recursive: true })
    await writeFile(path.join(hugeDir, 'insights.json'), 'x'.repeat(500), 'utf8')
    const limited = new InsightsStore({ dir: hugeDir, maxRecordBytes: 100 })
    await assert.rejects(limited.read(), (error) => {
      assert.ok(error instanceof InsightsError)
      assert.equal(error.code, 'corrupt_store')
      assert.match(error.message, /exceeds maxRecordBytes \(100\)/)
      assert.equal(error.path, path.join(hugeDir, 'insights.json'))
      return true
    })

    // A directory occupying the record path is not a valid regular file.
    const dirPath = path.join(root, 'record-is-directory')
    await mkdir(path.join(dirPath, 'insights.json'), { recursive: true })
    await assert.rejects(new InsightsStore({ dir: dirPath }).read(), (error) => {
      assert.ok(error instanceof InsightsError)
      assert.equal(error.code, 'corrupt_store')
      assert.match(error.message, /not a regular file/)
      return true
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('store lock waits with a bounded timeout, preserves foreign and malformed locks, and recovers stale locks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-teams-insights-lock-'))
  try {
    const dir = path.join(root, 'busy')
    await mkdir(dir, { recursive: true })
    const lockPath = path.join(dir, '.insights.lock')
    const foreignText = JSON.stringify({ pid: 999999, token: 'foreign-owner', at: Date.now() }) + '\n'
    await writeFile(lockPath, foreignText, 'utf8')
    const store = new InsightsStore({ dir, lockTimeoutMs: 220, lockStaleMs: 30_000 })
    const started = Date.now()
    await expectRejectCode(store.save(simpleReport(1), T0), 'lock_timeout', /timed out waiting for insights store lock/)
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 150, 'timeout must wait for the lock, elapsed=' + elapsed)
    assert.ok(elapsed < 5000, 'timeout must stay bounded, elapsed=' + elapsed)
    assert.equal(await readFile(lockPath, 'utf8'), foreignText)
    assert.deepEqual(await readdir(dir), ['.insights.lock'])
    assert.equal(await store.read(), null)

    // A fresh lock with unparseable content is still someone else's lock: wait and fail without replacing it.
    await writeFile(lockPath, '{broken-lock', 'utf8')
    await expectRejectCode(store.save(simpleReport(2), T0 + 1), 'lock_timeout', /insights store lock/)
    assert.equal(await readFile(lockPath, 'utf8'), '{broken-lock')
    assert.deepEqual(await readdir(dir), ['.insights.lock'])

    // Only an old lock (mtime beyond staleMs) is reclaimed.
    const old = new Date(Date.now() - 60_000)
    await utimes(lockPath, old, old)
    const saved = await store.save(simpleReport(3), T0 + 2)
    assert.equal(saved.revision, 1)
    assert.deepEqual(await readdir(dir), ['insights.json'])
    assert.equal(await readFile(lockPath, 'utf8').catch((error) => error.code), 'ENOENT')
    assert.equal(await store.read().then((report) => report.generatedAtMs), T0 + 3)
    assert.equal(await store.revision(), 1)

    // A reader does not take the write lock and is never blocked by a foreign owner.
    await writeFile(lockPath, foreignText, 'utf8')
    assert.equal(await store.revision(), 1)
    await expectRejectCode(store.save(simpleReport(4), T0 + 4), 'lock_timeout')
    assert.equal(await readFile(lockPath, 'utf8'), foreignText)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('concurrent child processes serialize saves to unique consecutive revisions without losing reports', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-teams-insights-workers-'))
  try {
    const dir = path.join(root, 'shared')
    const workerPath = path.join(root, 'worker.mjs')
    const workerSource = [
      "const [, , moduleUrl, storeDir, indexText, t0Text] = process.argv",
      "const { buildTeamInsights, InsightsStore } = await import(moduleUrl)",
      "const index = Number(indexText)",
      "const t0 = Number(t0Text)",
      "const report = buildTeamInsights({ snapshots: [], generatedAtMs: t0 + index, minSamples: 1 })",
      "const store = new InsightsStore({ dir: storeDir, lockTimeoutMs: 20000, lockStaleMs: 30000 })",
      "const saved = await store.save(report, t0 + 1000 + index)",
      "console.log(JSON.stringify({ index, revision: saved.revision }))",
    ].join('\n')
    await writeFile(workerPath, workerSource, 'utf8')
    const runWorker = (index) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [workerPath, MODULE_URL, dir, String(index), String(T0)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill() } catch { /* already gone */ }
        reject(new Error('insights worker timed out: ' + stderr))
      }, 30_000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.on('close', (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code !== 0) {
          reject(new Error('insights worker exited ' + code + ' signal ' + signal + ': ' + stderr))
          return
        }
        try { resolve(JSON.parse(stdout.trim())) } catch (error) { reject(new Error('bad worker stdout ' + stdout + ' stderr ' + stderr)) }
      })
    })
    const workerCount = 4
    const results = await Promise.all(Array.from({ length: workerCount }, (_, index) => runWorker(index)))
    assert.equal(results.length, workerCount)
    assert.deepEqual(results.map((entry) => entry.revision).sort((a, b) => a - b), [1, 2, 3, 4])
    assert.equal(new Set(results.map((entry) => entry.revision)).size, workerCount)
    const store = new InsightsStore({ dir })
    const record = await store.readRecord()
    assert.equal(record.revision, 4)
    const winner = results.find((entry) => entry.revision === 4)
    assert.equal(record.savedAtMs, T0 + 1000 + winner.index)
    assert.equal(record.report.generatedAtMs, T0 + winner.index)
    assert.deepEqual(record.digest, { algorithm: 'sha256', value: sha256(JSON.stringify(record.report)) })
    assert.deepEqual((await readdir(dir)).sort(), ['insights.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
