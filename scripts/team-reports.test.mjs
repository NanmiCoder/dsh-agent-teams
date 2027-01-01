import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RUN_REPORT_SCHEMA, RUN_COMPARISON_SCHEMA, TEAM_SCORECARDS_SCHEMA, TEAM_REPORT_VIEW_SCHEMA, TEAM_REPORTS_VERSION,
  TEAM_REPORT_NOTICE, TEAM_REPORT_COMPARISON_NOTICE, TEAM_REPORT_COST_NOTICE, TEAM_SCORECARD_NOTICE,
  TEAM_REPORT_LIMITS, TEAM_SCORECARD_MIN_SAMPLES, TEAM_SCORECARD_THRESHOLDS,
  TeamReportError, sanitizeReportText, buildRunReport, compareRunReports, buildTeamScorecards, buildReportView, renderReportJson, renderReportMarkdown, renderReportViewMarkdown,
} from '../src/team-reports.ts'

const T0 = Date.UTC(2026, 5, 15, 12, 0, 0)
const MIN = 60000
const HOUR = 3600000
const SECRET_KEY = 'sk-abcdef123456789012345678901234'
const SECRET_BEARER = 'abcdefghijklmnopqrstuvwxyz123456'
const SECRET_FINDING = 'hunter2secretvalue'
const RAW_OUTPUT = 'RAW_OUTPUT_SHOULD_NOT_APPEAR'

function expectReportError(fn, { code = 'invalid_input', path, pattern, limitPath } = {}) {
  assert.throws(fn, err => {
    assert.ok(err instanceof TeamReportError, 'expected TeamReportError, got ' + String(err))
    assert.equal(err.code, code)
    if (path !== undefined) assert.equal(err.path, path)
    if (limitPath !== undefined) assert.equal(err.path, limitPath)
    if (pattern !== undefined) assert.match(err.message, pattern)
    return true
  })
}
function rejects(promise, { code = 'invalid_input', path, pattern } = {}) {
  expectReportError(() => { throw promise }, { code, path, pattern })
}
async function rejectsAsync(promise, opts) { await assert.rejects(promise, err => { expectReportError(() => { throw err }, opts); return true }) }

function task(id, status, extra = {}) {
  return { id, subject: 'Task ' + id, status, createdAt: T0 + MIN, updatedAt: T0 + 2 * MIN, ...extra }
}
function simpleReport(tasks, teamExtra = {}, rest = {}) {
  return buildRunReport({ runId: 'simple-run', team: { id: 'team-simple', name: 'Simple run', createdAt: T0, members: [], tasks, ...teamExtra }, ...rest })
}
function assertNoRawSecrets(serialized) {
  for (const forbidden of [SECRET_KEY, SECRET_BEARER, SECRET_FINDING, RAW_OUTPUT, 'hunter2', 'requiredFix', 'problem', 'lastError', 'spawnError', 'executionPrompt']) assert.equal(serialized.includes(forbidden), false, 'serialized report leaked ' + forbidden)
}

function richInput() {
  return {
    runId: 'run-a', branch: 'agent/run-a', asOf: T0 + 120 * MIN, template: { id: 'tpl-1', name: 'Delivery', version: '2' },
    team: {
      id: 'team-a', name: 'Baseline [run] <script>alert(1)</script>', description: 'Ship portal api_key=' + SECRET_KEY, createdAt: T0,
      members: [
        { name: 'alice', role: 'builder', provider: 'lab', model: 'coder', status: 'working', joinedAt: T0 + 1000 },
        { name: 'bob', role: 'reviewer', provider: 'lab', model: 'reviewer', status: 'idle', joinedAt: T0 + 2000, lastError: 'Bearer ' + SECRET_BEARER },
        { name: 'dave', role: 'ops', provider: 'lab', model: 'coder', status: 'removed', joinedAt: T0 + 3000, executionPrompt: 'never copy ' + RAW_OUTPUT },
      ],
      tasks: [
        { id: 't1', subject: 'Build [login](https://evil.example) *now*', status: 'completed', kind: 'implementation', assignee: 'alice', dependencies: [], attempt: 1, retryCount: 0, verdict: 'pass', findings: [{ resolved: true, problem: RAW_OUTPUT }], changedPaths: ['src/app.ts', 'docs/[evil](http://x).md', 'src/|pipe.md'], createdAt: T0 + MIN, updatedAt: T0 + 11 * MIN, output: RAW_OUTPUT },
        { id: 't2', subject: 'Review login', status: 'failed', kind: 'review', assignee: 'bob', dependencies: ['t1'], attempt: 2, retryCount: 1, retryAfter: T0 + 30 * MIN, verdict: 'needs_revision', findings: [{ resolved: false, problem: 'password=' + SECRET_FINDING, requiredFix: 'redact' }, { resolved: false }], changedPaths: ['src/app.ts'], createdAt: T0 + 11 * MIN, updatedAt: T0 + 26 * MIN },
        { id: 't3', subject: 'Deploy pending', status: 'pending', assignee: 'alice', dependencies: ['t2'], createdAt: T0 + 12 * MIN, updatedAt: T0 + 12 * MIN },
        { id: 't4', subject: 'Docs', status: 'pending', assignee: 'alice', dependencies: [], attempt: 1, retryCount: 1, retryAfter: T0 + 35 * MIN, createdAt: T0 + 12 * MIN, updatedAt: T0 + 13 * MIN },
        { id: 't5', subject: 'Work', status: 'in_progress', kind: 'work', assignee: 'bob', dependencies: [], attempt: 2, createdAt: T0 + 13 * MIN, updatedAt: T0 + 14 * MIN },
        { id: 't6', subject: 'Old task', status: 'cancelled', assignee: 'alice', dependencies: [], createdAt: T0 + MIN, updatedAt: T0 + 2 * MIN },
      ],
    },
    artifacts: [
      { kind: 'file', title: 'report token=abc1234567890', sha256: 'a'.repeat(64), taskId: 't1', member: 'alice', createdAt: T0 + 12 * MIN },
      { kind: 'file', title: 'inside artifact commit', taskId: 't1', createdAt: T0 + 12 * MIN, commit: { sha: 'c0ffee1234567890', repo: 'origin', message: 'docs', summary: 'artifact commit summary' } },
    ],
    commits: [{ sha: 'deadbeef12345678', repo: 'origin', summary: 'Implement login api_key=' + SECRET_KEY, at: T0 + 20 * MIN }],
    usage: {
      rates: { coder: { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 1.5 }, reviewer: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } },
      requests: [
        { requestId: 'est-1', teamId: 'team-a', model: 'coder', source: 'estimate', memberId: 'alice', atMs: T0 + 5 * MIN, updatedAtMs: T0 + 5 * MIN, tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100 } },
        { requestId: 'act-1', teamId: 'team-a', model: 'coder', source: 'actual', memberId: 'alice', atMs: T0 + 7 * MIN, updatedAtMs: T0 + 7 * MIN, tokens: { input: 400, output: 200, cacheRead: 100, cacheWrite: 0 }, provenance: { authority: 'host', event: 'assistant/message', schemaVersion: 1 } },
        { requestId: 'prov-1', teamId: 'team-a', model: 'reviewer', source: 'actual', memberId: 'bob', atMs: T0 + 8 * MIN, updatedAtMs: T0 + 8 * MIN, tokens: { input: 200, output: 100, cacheRead: 50, cacheWrite: 25 }, provenance: { authority: 'provider', event: 'anthropic/message_delta', schemaVersion: 1 } },
        { requestId: 'man-1', teamId: 'team-a', model: 'coder', source: 'actual', memberId: 'alice', atMs: T0 + 9 * MIN, updatedAtMs: T0 + 9 * MIN, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 } },
      ],
    },
  }
}

test('sanitizeReportText redacts secrets, collapses control characters and stays bounded', () => {
  const secret = 'Authorization: Bearer ' + SECRET_BEARER + '\nnext\u0000line'
  const clean = sanitizeReportText(secret, 120)
  assert.equal(clean.includes(SECRET_BEARER), false)
  assert.equal(clean.includes('\n'), false)
  assert.equal(clean.includes('\u0000'), false)
  assert.match(clean, /REDACTED/)
  const long = sanitizeReportText('word '.repeat(100), 20)
  assert.equal(Array.from(long).length, 20)
  assert.ok(long.endsWith('\u2026'))
  assert.equal(sanitizeReportText('  a\u2028b\t c  ', 40), 'a b c')
  assert.equal(sanitizeReportText('plain', 0), '')
})

test('run report is a deterministic, redacted factual digest of members, tasks, retries and usage', () => {
  const input = richInput()
  const before = JSON.stringify(input)
  const report = buildRunReport(input)
  assert.equal(JSON.stringify(input), before, 'input must not be mutated')
  assert.deepEqual(buildRunReport(richInput()), report, 'same facts produce identical report objects')
  assert.equal(report.schema, RUN_REPORT_SCHEMA); assert.equal(report.version, TEAM_REPORTS_VERSION); assert.equal(report.notice, TEAM_REPORT_NOTICE)
  assert.deepEqual(report.run, { id: 'run-a', name: 'Baseline [run] <script>alert(1)</script>', branch: 'agent/run-a', template: { id: 'tpl-1', name: 'Delivery', version: '2' }, objective: 'Ship portal api_key=[REDACTED]' })
  assert.equal(report.status, 'active')
  assert.deepEqual(report.timeline, { generatedAtMs: T0 + 120 * MIN, startedAtMs: T0, endedAtMs: T0 + 120 * MIN, endedAtSource: 'as_of', durationMs: 120 * MIN, latestActivityAtMs: T0 + 26 * MIN, clockSkewDetected: false })
  assert.deepEqual(report.team, { halted: false, escalated: false })
  assert.deepEqual(report.members.counts, { total: 3, idle: 1, working: 1, removed: 1, withRecordedErrors: 1 })
  assert.deepEqual(report.members.items.map(m => m.name), ['alice', 'bob', 'dave'])
  assert.deepEqual(report.members.items.find(m => m.name === 'bob'), { name: 'bob', role: 'reviewer', provider: 'lab', model: 'reviewer', status: 'idle', joinedAtMs: T0 + 2000, fallbackActive: false, hasRecordedError: true, stopping: false })
  assert.equal(report.members.items[0].hasRecordedError, false)
  assert.deepEqual(report.tasks.counts, { total: 6, pending: 2, claimed: 0, in_progress: 1, completed: 1, failed: 1, cancelled: 1, blocked: 1, ready: 1, open: 3 })
  assert.deepEqual(report.tasks.items.map(t => t.id), ['t1', 't2', 't3', 't4', 't5', 't6'])
  const t1 = report.tasks.items[0]; const t2 = report.tasks.items[1]; const t3 = report.tasks.items[2]; const t4 = report.tasks.items[3]; const t5 = report.tasks.items[4]
  assert.deepEqual(t1, { id: 't1', subject: 'Build [login](https://evil.example) *now*', status: 'completed', kind: 'implementation', assignee: 'alice', blocked: false, blockingDependencies: [], blockingDependencyCount: 0, attempts: 1, retryCount: 0, retryScheduled: false, retried: false, verdict: 'pass', unresolvedFindings: 0, changedFileCount: 3, createdAtMs: T0 + MIN, updatedAtMs: T0 + 11 * MIN, durationMs: 10 * MIN })
  assert.equal(t2.retried, true); assert.equal(t2.retryScheduled, false, 'failed tasks are terminal and no longer awaiting a scheduled retry'); assert.equal(t2.unresolvedFindings, 2); assert.equal(t2.durationMs, 15 * MIN)
  assert.equal(t3.blocked, true); assert.deepEqual(t3.blockingDependencies, ['t2']); assert.equal(t3.kind, null); assert.equal(t3.verdict, null)
  assert.equal(t4.blocked, false); assert.equal(t4.retryScheduled, true); assert.equal(t4.retried, true)
  assert.equal(t5.retried, true); assert.equal(t5.retryScheduled, false)
  assert.deepEqual(report.retries, { automaticScheduled: 2, extraAttempts: 2, tasksWithRetrySignals: 3, pendingScheduled: 1 })
  assert.equal(report.usage.requestCount, 4); assert.equal(report.usage.ratesConfigured, true); assert.equal(report.usage.costNotice, TEAM_REPORT_COST_NOTICE)
  assert.deepEqual(report.usage.estimated, { requestCount: 1, tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100 }, totalTokens: 1800, pricedTokens: 1800, unpricedTokens: 0, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.007250', usdValue: 0.00725, complete: true, lowerBound: false } })
  assert.deepEqual(report.usage.actual.total, { requestCount: 3, tokens: { input: 700, output: 350, cacheRead: 150, cacheWrite: 25 }, totalTokens: 1225, pricedTokens: 1150, unpricedTokens: 75, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.004150', usdValue: 0.00415, complete: false, lowerBound: true } })
  assert.deepEqual(report.usage.actual.host, { requestCount: 1, tokens: { input: 400, output: 200, cacheRead: 100, cacheWrite: 0 }, totalTokens: 700, pricedTokens: 700, unpricedTokens: 0, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.002850', usdValue: 0.00285, complete: true, lowerBound: false } })
  assert.deepEqual(report.usage.actual.provider, { requestCount: 1, tokens: { input: 200, output: 100, cacheRead: 50, cacheWrite: 25 }, totalTokens: 375, pricedTokens: 300, unpricedTokens: 75, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.000600', usdValue: 0.0006, complete: false, lowerBound: true } })
  assert.deepEqual(report.usage.actual.unverified, { requestCount: 1, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 }, totalTokens: 150, pricedTokens: 150, unpricedTokens: 0, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.000700', usdValue: 0.0007, complete: true, lowerBound: false } })
  for (const bucket of [report.usage.estimated, report.usage.actual.total, report.usage.actual.host, report.usage.actual.provider, report.usage.actual.unverified]) { assert.equal(bucket.cost.kind, 'rate_card_estimate'); assert.equal(bucket.cost.isBilled, false) }
  assert.deepEqual(report.usage.caveats.map(c => c.code), ['estimated_usage_unreconciled', 'actual_usage_without_provenance', 'unpriced_tokens'])
  assert.match(report.usage.caveats[2].message, /^75 token\(s\) have no explicit category rate/)
  assert.deepEqual(report.artifacts.items.map(a => a.title), ['inside artifact commit', 'report token=[REDACTED]'])
  assert.deepEqual(report.artifacts.commits.items.map(c => c.sha), ['c0ffee1234567890', 'deadbeef12345678'])
  assert.equal(report.artifacts.commits.items[1].summary, 'Implement login api_key=[REDACTED]')
  assert.deepEqual(report.artifacts.changedPaths.items, ['docs/[evil](http://x).md', 'src/app.ts', 'src/|pipe.md'])
  assert.deepEqual(report.openRisks.items.map(r => r.code), ['task_failed', 'member_recorded_error', 'review_changes_requested', 'task_blocked', 'retry_scheduled', 'task_cancelled'])
  assert.deepEqual(report.openRisks.items.map(r => r.severity), ['high', 'medium', 'medium', 'medium', 'medium', 'low'])
  assert.deepEqual(report.openRisks.items[0].target, { type: 'task', id: 't2' })
  assert.equal(report.openRisks.items[0].message, 'Task "t2" is failed after 2 recorded attempt(s). Raw error text is intentionally omitted.')
  assert.deepEqual(report.openRisks.items[2].target, { type: 'task', id: 't2' }); assert.match(report.openRisks.items[2].message, /needs_revision verdict with 2 unresolved finding/)
  assert.deepEqual(report.openRisks.items[1].target, { type: 'member', id: 'bob' }); assert.match(report.openRisks.items[1].message, /Raw error text is intentionally omitted/)
  assert.deepEqual(report.nextSteps.items.map(n => n.action), ['review_failed_task', 'address_review_findings', 'resolve_member_error', 'wait_for_dependencies', 'claim_ready_task', 'review_cancelled_task', 'monitor_active_task', 'reconcile_usage'])
  assert.deepEqual(report.nextSteps.items.map(n => n.priority), ['high', 'high', 'normal', 'normal', 'normal', 'normal', 'low', 'low'])
  assert.equal(report.openRisks.total, 6); assert.equal(report.openRisks.truncated, false); assert.equal(report.nextSteps.total, 8); assert.equal(report.nextSteps.truncated, false)
  assert.ok(report.limitations.some(l => l.includes('Raw prompts, member outputs, command output, finding text and error messages are deliberately omitted')))
  assert.ok(report.limitations.some(l => l.includes('pattern-based defense in depth')))
  assert.ok(report.limitations.some(l => l.includes('never billed amounts')))
  const serialized = JSON.stringify(report)
  assertNoRawSecrets(serialized)
  for (const present of ['api_key=[REDACTED]', 'Bearer [REDACTED]', 'token=[REDACTED]', '[REDACTED]']) assert.ok(serialized.includes(present) || present === 'Bearer [REDACTED]', 'expected redaction marker missing: ' + present)
  assert.ok(serialized.includes('rate_card_estimate'))
})
test('run lifecycle status, timeline sources, clock skew and suppression rules follow recorded facts', () => {
  const empty = simpleReport([])
  assert.equal(empty.status, 'empty')
  assert.deepEqual(empty.timeline, { generatedAtMs: T0, startedAtMs: T0, endedAtMs: T0, endedAtSource: 'created_at', durationMs: 0, latestActivityAtMs: T0, clockSkewDetected: false })
  assert.deepEqual(empty.nextSteps.items.map(n => n.action), ['plan_tasks'])
  assert.deepEqual(empty.members.items, []); assert.equal(empty.run.template.name, 'custom'); assert.equal(empty.run.objective, '(no objective recorded)'); assert.equal(empty.run.branch, null)
  assert.deepEqual(empty.usage.caveats.map(c => c.code), ['no_usage_records'])

  const ready = simpleReport([task('p1', 'pending')])
  assert.equal(ready.status, 'ready'); assert.equal(ready.tasks.counts.ready, 1); assert.equal(ready.timeline.endedAtSource, 'as_of'); assert.equal(ready.timeline.generatedAtMs, T0 + 2 * MIN); assert.equal(ready.timeline.durationMs, 2 * MIN)
  assert.deepEqual(ready.nextSteps.items.map(n => n.action), ['claim_ready_task'])

  const allBlocked = simpleReport([task('p1', 'pending', { dependencies: ['p2'] }), task('p2', 'pending', { dependencies: ['p1'] })])
  assert.equal(allBlocked.status, 'blocked'); assert.deepEqual(allBlocked.tasks.counts, { total: 2, pending: 2, claimed: 0, in_progress: 0, completed: 0, failed: 0, cancelled: 0, blocked: 2, ready: 0, open: 2 })
  assert.deepEqual(allBlocked.tasks.items[0].blockingDependencies, ['p2']); assert.deepEqual(allBlocked.tasks.items[1].blockingDependencies, ['p1'])
  assert.deepEqual(allBlocked.openRisks.items.map(r => r.code), ['task_blocked', 'task_blocked']); assert.deepEqual(allBlocked.nextSteps.items.map(n => n.action), ['wait_for_dependencies', 'wait_for_dependencies'])

  const active = simpleReport([task('c1', 'claimed'), task('i1', 'in_progress'), task('p1', 'pending')])
  assert.equal(active.status, 'active'); assert.deepEqual(active.nextSteps.items.map(n => n.action), ['claim_ready_task', 'monitor_active_task', 'monitor_active_task'])
  assert.deepEqual(active.nextSteps.items.map(n => n.target.id), ['p1', 'c1', 'i1'])

  const completed = simpleReport([task('d1', 'completed', { createdAt: T0 + 5 * MIN, updatedAt: T0 + 12 * MIN })])
  assert.equal(completed.status, 'completed'); assert.equal(completed.timeline.endedAtMs, T0 + 12 * MIN); assert.equal(completed.timeline.endedAtSource, 'last_activity'); assert.equal(completed.timeline.durationMs, 12 * MIN)
  assert.deepEqual(completed.nextSteps.items.map(n => n.action), ['review_and_close_run'])

  const partial = simpleReport([task('d1', 'completed'), task('d2', 'failed')])
  assert.equal(partial.status, 'partial'); assert.deepEqual(partial.openRisks.items.map(r => r.code), ['task_failed']); assert.deepEqual(partial.nextSteps.items.map(n => n.action), ['review_failed_task'])
  const failed = simpleReport([task('f1', 'failed')])
  assert.equal(failed.status, 'failed'); assert.deepEqual(failed.openRisks.items.map(r => r.code), ['task_failed']); assert.deepEqual(failed.nextSteps.items.map(n => n.action), ['review_failed_task'])
  const cancelled = simpleReport([task('x1', 'cancelled')])
  assert.equal(cancelled.status, 'cancelled'); assert.deepEqual(cancelled.openRisks.items.map(r => r.code), ['task_cancelled']); assert.deepEqual(cancelled.nextSteps.items.map(n => n.action), ['review_cancelled_task'])
  const allCancelled = simpleReport([task('x1', 'cancelled'), task('x2', 'cancelled')])
  assert.equal(allCancelled.status, 'cancelled')

  const staged = simpleReport([task('p1', 'pending'), task('f1', 'failed')], { phase: 'staged' })
  assert.equal(staged.status, 'staged')
  assert.deepEqual(staged.openRisks.items.map(r => r.code), ['task_failed', 'awaiting_plan_approval'])
  assert.deepEqual(staged.nextSteps.items.map(n => n.action), ['review_plan', 'review_failed_task'], 'staged runs suppress claim and monitor suggestions but not factual task risks')

  const halted = simpleReport([task('p1', 'pending'), task('d1', 'completed')], { halted: true, haltedAt: T0 + 5 * MIN, escalated: true })
  assert.equal(halted.status, 'halted'); assert.equal(halted.timeline.latestActivityAtMs, T0 + 5 * MIN, 'halt time contributes to latest activity'); assert.equal(halted.timeline.generatedAtMs, T0 + 5 * MIN)
  assert.deepEqual(halted.openRisks.items.map(r => r.code), ['team_halted', 'run_escalated']); assert.deepEqual(halted.team, { halted: true, escalated: true })
  assert.deepEqual(halted.nextSteps.items.map(n => n.action), ['resume_or_archive_run', 'resolve_escalation'], 'halted runs suppress task progression and close-run suggestions')
  const escalated = simpleReport([], { escalated: true })
  assert.equal(escalated.status, 'empty'); assert.deepEqual(escalated.openRisks.items.map(r => r.code), ['run_escalated']); assert.deepEqual(escalated.nextSteps.items.map(n => n.action), ['resolve_escalation', 'plan_tasks'])

  const skewed = buildRunReport({ asOf: T0 + 5 * MIN, team: { id: 'team-skew', name: 'Skew', createdAt: T0, tasks: [task('d1', 'completed', { createdAt: T0 + MIN, updatedAt: T0 + 10 * MIN })] } })
  assert.equal(skewed.timeline.generatedAtMs, T0 + 5 * MIN); assert.equal(skewed.timeline.latestActivityAtMs, T0 + 10 * MIN); assert.equal(skewed.timeline.endedAtMs, T0 + 10 * MIN); assert.equal(skewed.timeline.clockSkewDetected, true); assert.equal(skewed.timeline.durationMs, 10 * MIN)
  assert.ok(skewed.limitations.some(l => l.includes('Recorded activity exists after the report as-of time')))
  const explicitEnd = buildRunReport({ endedAt: T0 + 30 * MIN, team: { id: 'team-end', name: 'Ended', createdAt: T0, tasks: [task('d1', 'completed', { updatedAt: T0 + 10 * MIN })] } })
  assert.equal(explicitEnd.timeline.endedAtMs, T0 + 30 * MIN); assert.equal(explicitEnd.timeline.endedAtSource, 'explicit'); assert.equal(explicitEnd.timeline.durationMs, 30 * MIN); assert.equal(explicitEnd.timeline.clockSkewDetected, false)
  expectReportError(() => buildRunReport({ endedAt: T0 - 1, team: { id: 'team-end', name: 'Ended', createdAt: T0 } }), { path: 'endedAt', pattern: /must not precede team.createdAt/ })

  const profileOnly = buildRunReport({ team: { id: 'team-profile', name: 'Profile', createdAt: T0, profile: { name: 'inline-plan' }, description: 'Objective text', tasks: [] } })
  assert.deepEqual(profileOnly.run.template, { id: null, name: 'inline-plan', version: null }); assert.equal(profileOnly.run.objective, 'Objective text')
  const named = buildRunReport({ template: { name: 'Named template', id: 'tpl-9', version: 'v3' }, team: { id: 'team-named', name: 'Named', createdAt: T0 } })
  assert.deepEqual(named.run.template, { id: 'tpl-9', name: 'Named template', version: 'v3' })
  assert.equal(named.timeline.endedAtSource, 'created_at'); assert.equal(named.status, 'empty')
})

test('run report input validation rejects malformed facts with precise paths', () => {
  for (const bad of [null, [], 'run', 5, true]) expectReportError(() => buildRunReport(bad), { path: 'input', pattern: /must be a plain object/ })
  expectReportError(() => buildRunReport({ ...richInput(), extra: true }), { path: 'input.extra', pattern: /not a supported field/ })
  expectReportError(() => buildRunReport({}), { path: 'team', pattern: /must be a plain object/ })
  const base = () => ({ team: { id: 'team-1', name: 'Team', createdAt: T0 } })
  const withTeam = (patch) => { const x = base(); Object.assign(x.team, patch); return x }
  for (const [label, patch, path, pattern] of [
    ['missing id', { id: undefined }, 'team.id', /must be a string/],
    ['blank id', { id: '   ' }, 'team.id', /must not be empty/],
    ['oversized id', { id: 'x'.repeat(257) }, 'team.id', /raw input text limit of 256/],
    ['missing name', { name: undefined }, 'team.name', /must be a string/],
    ['name control only', { name: '\u0000\n' }, 'team.name', /must contain visible text after redaction/],
    ['fractional createdAt', { createdAt: 1.5 }, 'team.createdAt', /non-negative safe integer timestamp/],
    ['negative createdAt', { createdAt: -1 }, 'team.createdAt', /non-negative safe integer timestamp/],
    ['bad phase', { phase: 'done' }, 'team.phase', /must be staged or running/],
    ['bad halted', { halted: 'yes' }, 'team.halted', /must be a boolean/],
    ['bad escalated', { escalated: 1 }, 'team.escalated', /must be a boolean/],
    ['bad haltedAt', { haltedAt: -5 }, 'team.haltedAt', /non-negative safe integer timestamp/],
    ['members object', { members: {} }, 'team.members', /must be an array/],
    ['task object', { tasks: {} }, 'team.tasks', /must be an array/],
  ]) expectReportError(() => buildRunReport(withTeam(patch)), { path, pattern }, label)
  expectReportError(() => buildRunReport({ ...base(), asOf: NaN }), { path: 'asOf' })
  expectReportError(() => buildRunReport({ ...base(), endedAt: 'now' }), { path: 'endedAt' })
  expectReportError(() => buildRunReport({ ...base(), branch: 'x'.repeat(2049) }), { path: 'branch', pattern: /raw input text limit/ })
  expectReportError(() => buildRunReport({ ...base(), runId: '' }), { path: 'runId', pattern: /must not be empty/ })
  expectReportError(() => buildRunReport({ ...base(), template: null }), { path: 'template', pattern: /must be a plain object/ })
  expectReportError(() => buildRunReport({ ...base(), template: { name: 'T', extra: 1 } }), { path: 'template.extra' })
  expectReportError(() => buildRunReport({ ...base(), template: { name: '\u0000' } }), { path: 'template.name' })

  const member = (extra = {}) => ({ name: 'alice', status: 'idle', joinedAt: T0, ...extra })
  const memberCases = [
    [[member({ name: undefined })], 'team.members[0].name', /must be a string/],
    [[member(), member()], 'team.members[1].name', /duplicates an earlier member name/],
    [[member({ status: 'absent' })], 'team.members[0].status', /must be idle, working or removed/],
    [[member({ role: 7 })], 'team.members[0].role', /must be a string/],
    [[member({ provider: 7 })], 'team.members[0].provider', /must be a string when present/],
    [[member({ activeModel: [] })], 'team.members[0].activeModel', /must be a string when present/],
    [[member({ joinedAt: 1.5 })], 'team.members[0].joinedAt', /non-negative safe integer timestamp/],
    [[member({ lastError: 'x'.repeat(8193) })], 'team.members[0].lastError', /raw input text limit/],
    [[null], 'team.members[0]', /must be a plain object/],
  ]
  for (const [members, path, pattern] of memberCases) expectReportError(() => buildRunReport(withTeam({ members })), { path, pattern })
  const optionalFacts = buildRunReport(withTeam({ members: [member({ role: '', provider: '', model: undefined, lastError: '', spawnError: '', fallbackActive: 'yes', stopping: 1, activeProvider: ' routed ', activeModel: ' fast ' })] }))
  assert.deepEqual(optionalFacts.members.items[0], { name: 'alice', role: 'unassigned', provider: 'routed', model: 'fast', status: 'idle', joinedAtMs: T0, fallbackActive: false, hasRecordedError: false, stopping: false })

  const taskCases = [
    [[null], 'team.tasks[0]', /must be a plain object/],
    [[task('   ', 'pending')], 'team.tasks[0].id', /must not be empty/],
    [[task('a', 'pending'), task('a', 'completed')], 'team.tasks[1].id', /duplicates an earlier task id/],
    [[task('a', 'pending', { subject: '   ' })], 'team.tasks[0].subject', /must not be empty/],
    [[task('a', 'pending', { subject: 'x'.repeat(16385) })], 'team.tasks[0].subject', /raw input text limit of 16384/],
    [[task('a', 'done')], 'team.tasks[0].status', /not a supported task status/],
    [[task('a', 'pending', { kind: 'meeting' })], 'team.tasks[0].kind', /not a supported task kind/],
    [[task('a', 'pending', { assignee: 9 })], 'team.tasks[0].assignee', /must be a string when present/],
    [[task('a', 'pending', { dependencies: 'b' })], 'team.tasks[0].dependencies', /must be an array/],
    [[task('a', 'pending', { dependencies: [7] })], 'team.tasks[0].dependencies[0]', /must be a string/],
    [[task('a', 'pending', { attempt: -1 })], 'team.tasks[0].attempt', /non-negative safe integer/],
    [[task('a', 'pending', { retryCount: 1.5 })], 'team.tasks[0].retryCount', /non-negative safe integer/],
    [[task('a', 'pending', { retryAfter: -1 })], 'team.tasks[0].retryAfter', /non-negative safe integer timestamp/],
    [[task('a', 'pending', { verdict: 'ok' })], 'team.tasks[0].verdict', /not a supported verdict/],
    [[task('a', 'pending', { findings: {} })], 'team.tasks[0].findings', /must be an array/],
    [[task('a', 'pending', { findings: [{ resolved: 'yes' }] })], 'team.tasks[0].findings[0].resolved', /must be a boolean/],
    [[task('a', 'pending', { changedPaths: 'src/a.ts' })], 'team.tasks[0].changedPaths', /must be an array/],
    [[task('a', 'pending', { changedPaths: [7] })], 'team.tasks[0].changedPaths[0]', /must be a string/],
    [[task('a', 'pending', { createdAt: -1 })], 'team.tasks[0].createdAt', /non-negative safe integer timestamp/],
    [[task('a', 'pending', { updatedAt: 'soon' })], 'team.tasks[0].updatedAt', /non-negative safe integer timestamp/],
  ]
  for (const [tasks, path, pattern] of taskCases) expectReportError(() => buildRunReport(withTeam({ tasks })), { path, pattern })
  expectReportError(() => buildRunReport(withTeam({ tasks: [task('a', 'pending', { dependencies: Array.from({ length: 257 }, (_, i) => 'd' + i) })] })), { path: 'team.tasks[0].dependencies', pattern: /more than 256 dependencies/ })
  expectReportError(() => buildRunReport(withTeam({ tasks: [task('a', 'pending', { findings: Array.from({ length: 1001 }, () => ({})) })] })), { path: 'team.tasks[0].findings', pattern: /more than 1000 findings/ })
  expectReportError(() => buildRunReport(withTeam({ tasks: [task('a', 'pending', { changedPaths: Array.from({ length: 1001 }, (_, i) => 'f' + i) })] })), { path: 'team.tasks[0].changedPaths', pattern: /more than 1000 changed paths/ })

  const withArtifacts = (artifacts) => ({ ...base(), artifacts })
  for (const [artifacts, path, pattern] of [
    [{}, 'artifacts', /must be an array/],
    [[null], 'artifacts[0]', /must be a plain object/],
    [[{ title: '' }], 'artifacts[0].title', /must not be empty/],
    [[{ title: 'x', sha256: 'abc' }], 'artifacts[0].sha256', /64 character hexadecimal/],
    [[{ title: 'x', commit: { sha: 'xyz' } }], 'artifacts[0].commit.sha', /7 to 64 character hexadecimal/],
    [[{ title: 'x', kind: 5 }], 'artifacts[0].kind', /must be a string/],
  ]) expectReportError(() => buildRunReport(withArtifacts(artifacts)), { path, pattern })
  for (const [commits, path, pattern] of [
    [{}, 'commits', /must be an array/],
    [[{ sha: 'abc' }], 'commits[0].sha', /7 to 64 character hexadecimal/],
    [[{ sha: 'abcdef1', at: -1 }], 'commits[0].at', /non-negative safe integer timestamp/],
  ]) expectReportError(() => buildRunReport({ ...base(), commits }), { path, pattern })
  const commitMessage = buildRunReport({ ...base(), commits: [{ sha: 'ABCDEF1234567', message: 'ship api_key=' + SECRET_KEY }] })
  assert.deepEqual(commitMessage.artifacts.commits.items, [{ sha: 'abcdef1234567', repo: null, summary: 'ship api_key=[REDACTED]', atMs: null }])
})

test('usage accounting distinguishes estimates, verified actual provenance, unpriced tokens and missing rates', () => {
  const usageFor = (requests, rates, teamId = 'team-u') => buildRunReport({ team: { id: teamId, name: 'Usage', createdAt: T0 }, usage: { requests, ...(rates === undefined ? {} : { rates }) } }).usage
  const req = (id, source, extra = {}) => ({ requestId: id, teamId: 'team-u', model: 'm', source, atMs: T0 + MIN, updatedAtMs: T0 + 2 * MIN, tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10 }, ...extra })
  const none = buildRunReport({ team: { id: 'team-u', name: 'Usage', createdAt: T0 } }).usage
  assert.equal(none.requestCount, 0); assert.equal(none.ratesConfigured, false); assert.deepEqual(none.caveats.map(c => c.code), ['no_usage_records'])
  for (const b of [none.estimated, none.actual.total, none.actual.host, none.actual.provider, none.actual.unverified]) assert.deepEqual(b, { requestCount: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 0, pricedTokens: 0, unpricedTokens: 0, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: false, usdExact: null, usdValue: null, complete: false, lowerBound: false } })

  const noRates = usageFor([req('e1', 'estimate'), req('a1', 'actual')])
  assert.equal(noRates.ratesConfigured, false); assert.equal(noRates.requestCount, 2); assert.deepEqual(noRates.caveats.map(c => c.code), ['no_explicit_rates', 'estimated_usage_unreconciled', 'actual_usage_without_provenance'])
  assert.equal(noRates.estimated.totalTokens, 180); assert.equal(noRates.actual.unverified.totalTokens, 180); assert.equal(noRates.actual.total.cost.usdExact, null); assert.equal(noRates.actual.total.cost.usdValue, null)
  assert.equal(noRates.actual.total.unpricedTokens, 180); assert.equal(noRates.actual.total.pricedTokens, 0); assert.equal(noRates.actual.total.cost.complete, false); assert.equal(noRates.actual.total.cost.lowerBound, true)
  assert.deepEqual(usageFor([req('e1', 'estimate')], {}).caveats.map(c => c.code), ['no_explicit_rates', 'estimated_usage_unreconciled'])
  const noRequestsWithRates = usageFor([], { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } })
  assert.equal(noRequestsWithRates.ratesConfigured, true); assert.deepEqual(noRequestsWithRates.caveats.map(c => c.code), ['no_usage_records']); assert.equal(noRequestsWithRates.estimated.cost.usdExact, '0.000000'); assert.equal(noRequestsWithRates.estimated.cost.complete, true); assert.equal(noRequestsWithRates.estimated.cost.lowerBound, false)

  const zeroRate = { m: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 } }
  const free = usageFor([req('a1', 'actual', { provenance: { authority: 'host', event: 'assistant/message', schemaVersion: 1 } })], zeroRate)
  assert.equal(free.actual.host.totalTokens, 180); assert.equal(free.actual.host.unpricedTokens, 0); assert.equal(free.actual.host.pricedTokens, 180); assert.deepEqual(free.actual.host.cost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', ratesConfigured: true, usdExact: '0.000000', usdValue: 0, complete: true, lowerBound: false })
  assert.deepEqual(free.caveats, [], 'explicit zero rates are priced, unlike absent rates')
  const unknownModel = usageFor([req('a1', 'actual', { model: 'not-rated' })], zeroRate)
  assert.equal(unknownModel.actual.unverified.cost.complete, false); assert.equal(unknownModel.actual.unverified.cost.lowerBound, true); assert.equal(unknownModel.actual.unverified.cost.usdExact, '0.000000'); assert.equal(unknownModel.actual.unverified.unpricedTokens, 180); assert.equal(unknownModel.actual.unverified.pricedTokens, 0)
  assert.deepEqual(unknownModel.caveats.map(c => c.code), ['actual_usage_without_provenance', 'unpriced_tokens'])

  const missingCache = usageFor([req('p1', 'actual', { provenance: { authority: 'provider', event: 'openai/chat.completion.chunk', schemaVersion: 1 } })], { m: { inputUsdPerMillion: 2, outputUsdPerMillion: 4 } })
  assert.equal(missingCache.actual.provider.pricedTokens, 150); assert.equal(missingCache.actual.provider.unpricedTokens, 30); assert.equal(missingCache.actual.provider.cost.usdExact, '0.000400'); assert.equal(missingCache.actual.provider.cost.complete, false); assert.equal(missingCache.actual.provider.cost.lowerBound, true)
  assert.deepEqual(missingCache.caveats.map(c => c.code), ['unpriced_tokens'])

  const halfUp = usageFor([req('r1', 'estimate', { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, totalTokens: 2 })], { m: { inputUsdPerMillion: 0.0000004, outputUsdPerMillion: 2.5 } })
  assert.equal(halfUp.estimated.cost.usdExact, '0.000003', '0.4 + 2.5 micro-dollars rounds half-up to 3 micro-dollars')
  assert.equal(halfUp.estimated.cost.usdValue, 0.000003); assert.equal(halfUp.estimated.cost.complete, true)
  const tiny = usageFor([req('r1', 'estimate', { tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 1 })], { m: { inputUsdPerMillion: 0.4, outputUsdPerMillion: 0 } })
  assert.equal(tiny.estimated.cost.usdExact, '0.000000', '0.4 micro-dollar rounds down')
  const exactBoundary = usageFor([req('r1', 'estimate', { tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 1 })], { m: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 0 } })
  assert.equal(exactBoundary.estimated.cost.usdExact, '0.000001')
  const scientific = usageFor([req('r1', 'estimate', { tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 1 })], { m: { inputUsdPerMillion: 2.5e-7, outputUsdPerMillion: 0 } })
  assert.equal(scientific.estimated.cost.usdExact, '0.000000', '2.5e-7 USD/M x 1 token = 0.25 micro-dollar rounds to zero')
  const highRate = usageFor([req('r1', 'estimate', { tokens: { input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 1000000 })], { m: { inputUsdPerMillion: 1000000, outputUsdPerMillion: 0 } })
  assert.equal(highRate.estimated.cost.usdExact, '1000000.000000'); assert.equal(highRate.estimated.cost.usdValue, 1000000)
  const wideExponent = usageFor([req('r1', 'estimate', { tokens: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 3 })], { m: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0 } })
  assert.equal(wideExponent.estimated.cost.usdExact, '0.000000')
  const noTokenCategories = usageFor([req('z1', 'estimate', { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalTokens: 0 })], zeroRate)
  assert.equal(noTokenCategories.estimated.totalTokens, 0); assert.equal(noTokenCategories.estimated.cost.usdExact, '0.000000'); assert.equal(noTokenCategories.estimated.cost.complete, true)
  assert.equal(noTokenCategories.estimated.cost.lowerBound, false)
})

test('run report bounds items while keeping totals and explicit truncation flags', () => {
  const members = Array.from({ length: 105 }, (_, i) => ({ name: 'member-' + i, role: 'worker', status: 'idle', joinedAt: T0 + 100 + i }))
  const tasks = Array.from({ length: 205 }, (_, i) => task('task-' + String(i).padStart(3, '0'), 'completed', { createdAt: T0 + MIN, updatedAt: T0 + 2 * MIN, ...(i === 0 ? { changedPaths: Array.from({ length: 105 }, (_, p) => 'src/path-' + String(p).padStart(3, '0') + '.ts') } : {}) }))
  const artifacts = Array.from({ length: 105 }, (_, i) => ({ kind: 'file', title: 'Artifact ' + String(i).padStart(3, '0') }))
  const commits = Array.from({ length: 105 }, (_, i) => ({ sha: (0xabc00000 + i).toString(16), repo: 'origin', summary: 'Commit ' + i, at: T0 + 3 * MIN + i }))
  const large = buildRunReport({ runId: 'large', team: { id: 'team-large', name: 'Large', createdAt: T0, members, tasks }, artifacts, commits })
  assert.equal(large.status, 'completed'); assert.equal(large.members.items.length, 100); assert.equal(large.members.total, 105); assert.equal(large.members.truncated, true); assert.equal(large.members.counts.total, 105)
  assert.equal(large.tasks.items.length, 200); assert.equal(large.tasks.total, 205); assert.equal(large.tasks.truncated, true); assert.equal(large.tasks.counts.total, 205); assert.equal(large.tasks.counts.completed, 205)
  assert.equal(large.artifacts.items.length, 100); assert.equal(large.artifacts.total, 105); assert.equal(large.artifacts.truncated, true)
  assert.equal(large.artifacts.commits.items.length, 100); assert.equal(large.artifacts.commits.total, 105); assert.equal(large.artifacts.commits.truncated, true)
  assert.equal(large.artifacts.changedPaths.items.length, 100); assert.equal(large.artifacts.changedPaths.total, 105); assert.equal(large.artifacts.changedPaths.truncated, true)
  assert.equal(large.artifacts.commits.items[0].summary, 'Commit 0'); assert.equal(large.artifacts.commits.items[99].summary, 'Commit 99')
  assert.ok(large.artifacts.items[0].kind === 'file'); assert.match(large.artifacts.items[0].title, /^Artifact 0/)
  assert.equal(large.members.items[0].name, 'member-0'); assert.equal(large.members.items[99].name, 'member-94', 'member names are ordered lexically, so the bounded first 100 end at member-94'); assert.deepEqual(large.members.items.map(m => m.name), Array.from({ length: 105 }, (_, i) => 'member-' + i).sort().slice(0, 100)); assert.equal(large.tasks.items[0].id, 'task-000'); assert.equal(large.tasks.items[199].id, 'task-199')
  assert.ok(large.limitations.some(l => l.includes('Output bounds omitted 5 member(s), 5 task(s), 5 artifact(s), 5 commit(s), 5 changed path(s); totals and truncation flags remain explicit.')))
  assert.equal(large.tasks.items[0].changedFileCount, 105, 'changed file count for a task counts all its recorded paths even when the path list is bounded')

  const failing = Array.from({ length: 105 }, (_, i) => task('fail-' + String(i).padStart(3, '0'), 'failed'))
  const manyRisks = simpleReport(failing)
  assert.equal(manyRisks.status, 'failed'); assert.equal(manyRisks.openRisks.items.length, 100); assert.equal(manyRisks.openRisks.total, 105); assert.equal(manyRisks.openRisks.truncated, true)
  assert.equal(manyRisks.nextSteps.items.length, 100); assert.equal(manyRisks.nextSteps.total, 105); assert.equal(manyRisks.nextSteps.truncated, true)
  assert.ok(manyRisks.openRisks.items.every(r => r.code === 'task_failed' && r.severity === 'high')); assert.ok(manyRisks.nextSteps.items.every(s => s.action === 'review_failed_task' && s.priority === 'high'))
  assert.ok(manyRisks.limitations.some(l => l.includes('Output bounds omitted 5 risk(s), 5 next step(s); totals and truncation flags remain explicit.')))
  assert.equal(large.limitations.includes(manyRisks.limitations.find(l => l.includes('Output bounds omitted'))), false)

  const longSubject = 's'.repeat(400)
  const truncatedText = simpleReport([task('long', 'completed', { subject: longSubject })])
  assert.equal(truncatedText.tasks.items[0].subject.length, TEAM_REPORT_LIMITS.maxTaskSubject); assert.ok(truncatedText.tasks.items[0].subject.endsWith('\u2026'))
  assert.equal(truncatedText.artifacts.changedPaths.truncated, false)
})

test('usage validation enforces explicit identities, accounting provenance and finite per-million rates', () => {
  const build = (usage) => buildRunReport({ team: { id: 'team-u', name: 'Usage', createdAt: T0 }, usage })
  const good = () => ({ requestId: 'r1', teamId: 'team-u', model: 'm', source: 'actual', atMs: T0 + MIN, tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0 } })
  const withUsageRequest = (patch) => ({ requests: [{ ...good(), ...patch }] })
  expectReportError(() => build(null), { path: 'usage', pattern: /must be a plain object/ })
  expectReportError(() => build({ ...withUsageRequest({}), extra: 1 }), { path: 'usage.extra' })
  expectReportError(() => build({ requests: {} }), { path: 'usage.requests', pattern: /must be an array/ })
  expectReportError(() => build({ requests: [null] }), { path: 'usage.requests[0]', pattern: /must be a plain object/ })
  const requestCases = [
    [{ requestId: '' }, 'usage.requests[0].requestId', /must not be empty/],
    [{ requestId: 'x'.repeat(257) }, 'usage.requests[0].requestId', /raw input text limit/],
    [{ teamId: 'team-other' }, 'usage.requests[0].teamId', /does not match the report team id/],
    [{ model: '  ' }, 'usage.requests[0].model', /must not be empty/],
    [{ source: 'bill' }, 'usage.requests[0].source', /must be estimate or actual/],
    [{ atMs: -1 }, 'usage.requests[0].atMs', /non-negative safe integer timestamp/],
    [{ updatedAtMs: 'now' }, 'usage.requests[0].updatedAtMs', /non-negative safe integer timestamp/],
    [{ tokens: null }, 'usage.requests[0].tokens', /must be a plain object/],
    [{ tokens: { input: 10, output: 5, cacheRead: 1 } }, 'usage.requests[0].tokens.cacheWrite', /non-negative safe integer/],
    [{ tokens: { input: -1, output: 5, cacheRead: 1, cacheWrite: 0 } }, 'usage.requests[0].tokens.input', /non-negative safe integer/],
    [{ tokens: { input: 1.5, output: 5, cacheRead: 1, cacheWrite: 0 } }, 'usage.requests[0].tokens.input', /non-negative safe integer/],
    [{ tokens: { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 0 } }, 'usage.requests[0].tokens', /exceeds the safe integer range/],
    [{ totalTokens: 17 }, 'usage.requests[0].totalTokens', /does not equal the sum of the four token categories/],
    [{ provenance: null }, 'usage.requests[0].provenance', /must be a plain object/],
    [{ provenance: { authority: 'provider', event: 'x', schemaVersion: 2 } }, 'usage.requests[0].provenance.schemaVersion', /must be 1/],
    [{ provenance: { authority: 'gateway', event: 'x', schemaVersion: 1 } }, 'usage.requests[0].provenance.authority', /must be host or provider/],
    [{ provenance: { authority: 'host', event: '', schemaVersion: 1 } }, 'usage.requests[0].provenance.event', /must not be empty/],
    [{ provenance: { authority: 'host', event: 'line\nbreak', schemaVersion: 1 } }, 'usage.requests[0].provenance.event', /must not contain control characters/],
    [{ provenance: { authority: 'host', event: 'x', schemaVersion: 1, extra: 1 } }, 'usage.requests[0].provenance.extra', /not a supported field/],
    [{ source: 'estimate', provenance: { authority: 'host', event: 'assistant/message', schemaVersion: 1 } }, 'usage.requests[0].provenance', /only accepted on actual usage records/],
  ]
  for (const [patch, path, pattern] of requestCases) expectReportError(() => build(withUsageRequest(patch)), { path, pattern })
  expectReportError(() => build({ requests: [good(), { ...good(), tokens: { input: 99, output: 0, cacheRead: 0, cacheWrite: 0 } }] }), { path: 'usage.requests[1].requestId', pattern: /duplicates an earlier usage request id/ })
  const accepted = build({ requests: [good(), { ...good(), requestId: 'r2', source: 'estimate', totalTokens: 16, memberId: null, provenance: undefined, updatedAtMs: undefined }] })
  assert.equal(accepted.usage.requestCount, 2); assert.equal(accepted.usage.actual.unverified.requestCount, 1); assert.equal(accepted.usage.estimated.requestCount, 1)

  expectReportError(() => build({ requests: [good()], rates: null }), { path: 'usage.rates', pattern: /must be a plain object/ })
  expectReportError(() => build({ requests: [good()], rates: [] }), { path: 'usage.rates', pattern: /must be a plain object/ })
  for (const key of ['', ' ', 'bad\u0000model', 'x'.repeat(257)]) expectReportError(() => build({ requests: [good()], rates: { [key]: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } }), { path: 'usage.rates.' + key, pattern: /non-empty printable string of at most 256 characters/ })
  const rateCases = [
    [null, 'usage.rates.m', /must be a plain object/],
    [{ outputUsdPerMillion: 2 }, 'usage.rates.m.inputUsdPerMillion', /is required/],
    [{ inputUsdPerMillion: 1 }, 'usage.rates.m.outputUsdPerMillion', /is required/],
    [{ inputUsdPerMillion: 1, outputUsdPerMillion: 2, extra: 3 }, 'usage.rates.m.extra', /not a supported field/],
    [{ inputUsdPerMillion: -1, outputUsdPerMillion: 2 }, 'usage.rates.m.inputUsdPerMillion', /finite non-negative USD-per-million rate/],
    [{ inputUsdPerMillion: 1, outputUsdPerMillion: Number.NaN }, 'usage.rates.m.outputUsdPerMillion', /finite non-negative USD-per-million rate/],
    [{ inputUsdPerMillion: Infinity, outputUsdPerMillion: 2 }, 'usage.rates.m.inputUsdPerMillion', /finite non-negative USD-per-million rate/],
    [{ inputUsdPerMillion: 1000000.01, outputUsdPerMillion: 2 }, 'usage.rates.m.inputUsdPerMillion', /must not exceed 1000000 USD per million tokens/],
    [{ inputUsdPerMillion: '1', outputUsdPerMillion: 2 }, 'usage.rates.m.inputUsdPerMillion', /finite non-negative USD-per-million rate/],
    [{ inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: -1 }, 'usage.rates.m.cacheReadUsdPerMillion', /finite non-negative USD-per-million rate/],
    [{ inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: true }, 'usage.rates.m.cacheWriteUsdPerMillion', /finite non-negative USD-per-million rate/],
    [{ inputUsdPerMillion: 1e-101, outputUsdPerMillion: 2 }, 'usage.rates.m.inputUsdPerMillion', /too many fractional digits/],
  ]
  for (const [rate, path, pattern] of rateCases) expectReportError(() => build({ requests: [good()], rates: { m: rate } }), { path, pattern })
  const nullCache = build({ requests: [good()], rates: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheReadUsdPerMillion: null, cacheWriteUsdPerMillion: null } } })
  assert.equal(nullCache.usage.actual.unverified.unpricedTokens, 1); assert.equal(nullCache.usage.actual.unverified.pricedTokens, 15); assert.equal(nullCache.usage.actual.unverified.cost.complete, false)
  const maxScale = build({ requests: [{ ...good(), tokens: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } }], rates: { m: { inputUsdPerMillion: 1e-100, outputUsdPerMillion: 0 } } })
  assert.equal(maxScale.usage.actual.unverified.cost.usdExact, '0.000000'); assert.equal(maxScale.usage.actual.unverified.cost.complete, true)
})

test('run comparison reports exact metric deltas, task transitions and bridged-sequence caveats', () => {
  const members = [{ name: 'w', role: 'worker', model: 'm', status: 'working', joinedAt: T0 + 100 }]
  const baseUsage = { requests: [{ requestId: 'e1', teamId: 'team-cmp', model: 'coder', source: 'estimate', atMs: T0 + 5 * MIN, tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } }, { requestId: 'a1', teamId: 'team-cmp', model: 'coder', source: 'actual', atMs: T0 + 6 * MIN, tokens: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0 } }], rates: { coder: { inputUsdPerMillion: 2, outputUsdPerMillion: 10 } } }
  const candUsage = { requests: [{ requestId: 'e1', teamId: 'team-cmp', model: 'coder', source: 'estimate', atMs: T0 + 5 * MIN, tokens: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0 } }, { requestId: 'a1', teamId: 'team-cmp', model: 'coder', source: 'actual', atMs: T0 + 6 * MIN, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 } }], rates: { coder: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } } }
  const base = buildRunReport({ runId: 'run-base', branch: 'agent/base', asOf: T0 + 120 * MIN, usage: baseUsage, team: { id: 'team-cmp', name: 'Baseline', createdAt: T0, members, tasks: [
    task('b1', 'completed', { assignee: 'w', createdAt: T0 + MIN, updatedAt: T0 + 10 * MIN }),
    task('b2', 'failed', { assignee: 'w', attempt: 2, retryCount: 1, verdict: 'needs_revision', findings: [{ resolved: false }], createdAt: T0 + MIN, updatedAt: T0 + 8 * MIN }),
    task('b3', 'pending', { assignee: 'w', dependencies: ['b1'] }),
    task('b4', 'completed', { assignee: 'w', createdAt: T0 + MIN, updatedAt: T0 + 10 * MIN }),
    task('b5', 'pending'),
    task('b6', 'claimed', { assignee: 'w' }),
  ] } })
  const cand = buildRunReport({ runId: 'run-cand', branch: 'agent/cand', asOf: T0 + 60 * MIN, usage: candUsage, team: { id: 'team-cmp', name: 'Candidate', createdAt: T0, members, tasks: [
    task('b1', 'completed', { assignee: 'w', createdAt: T0 + MIN, updatedAt: T0 + 10 * MIN }),
    task('b2', 'completed', { assignee: 'w', attempt: 2, retryCount: 1, verdict: 'needs_revision', findings: [{ resolved: false }], createdAt: T0 + MIN, updatedAt: T0 + 8 * MIN }),
    task('b3', 'pending', { assignee: 'w', dependencies: ['b1'] }),
    task('b4', 'failed', { assignee: 'w', attempt: 2, retryCount: 1, createdAt: T0 + MIN, updatedAt: T0 + 7 * MIN }),
    task('b5', 'cancelled'),
    task('b6', 'in_progress', { assignee: 'w', attempt: 1 }),
  ] } })
  assert.equal(base.timeline.durationMs, 120 * MIN); assert.equal(cand.timeline.durationMs, 60 * MIN)
  const beforeBase = JSON.stringify(base); const beforeCand = JSON.stringify(cand)
  const cmp = compareRunReports(base, cand)
  assert.equal(JSON.stringify(base), beforeBase); assert.equal(JSON.stringify(cand), beforeCand)
  assert.equal(cmp.schema, RUN_COMPARISON_SCHEMA); assert.equal(cmp.version, TEAM_REPORTS_VERSION); assert.equal(cmp.notice, TEAM_REPORT_COMPARISON_NOTICE)
  assert.equal(cmp.generatedAtMs, T0 + 120 * MIN); assert.equal(cmp.outcome, 'mixed')
  assert.deepEqual(cmp.baseline, { label: 'agent/base', report: base }); assert.deepEqual(cmp.candidate, { label: 'agent/cand', report: cand })
  assert.deepEqual(cmp.taskComparability, { comparable: true, reason: null, matched: 6, onlyBaseline: [], onlyCandidate: [], statusChanges: [
    { taskId: 'b2', subject: 'Task b2', before: 'failed', after: 'completed', assessment: 'improved' },
    { taskId: 'b4', subject: 'Task b4', before: 'completed', after: 'failed', assessment: 'regressed' },
    { taskId: 'b5', subject: 'Task b5', before: 'pending', after: 'cancelled', assessment: 'changed' },
    { taskId: 'b6', subject: 'Task b6', before: 'claimed', after: 'in_progress', assessment: 'changed' },
  ] })
  const metric = (key) => cmp.metrics.find(m => m.key === key)
  assert.deepEqual(cmp.metrics.map(m => m.key), ['tasks.total', 'tasks.completed', 'tasks.failed', 'tasks.blocked', 'tasks.cancelled', 'retries.automaticScheduled', 'retries.extraAttempts', 'retries.tasksWithRetrySignals', 'duration.durationMs', 'members.total', 'usage.totalTokens', 'usage.estimated.totalTokens', 'usage.actual.totalTokens', 'usage.estimated.costUsd', 'usage.actual.costUsd'])
  const exactCounts = {
    'tasks.total': [6, 6, 0, 'neutral', 'not_assessed'], 'tasks.completed': [2, 2, 0, 'higher_is_better', 'unchanged'], 'tasks.failed': [1, 1, 0, 'lower_is_better', 'unchanged'], 'tasks.blocked': [0, 0, 0, 'lower_is_better', 'unchanged'], 'tasks.cancelled': [0, 1, 1, 'neutral', 'not_assessed'],
    'retries.automaticScheduled': [1, 2, 1, 'lower_is_better', 'regressed'], 'retries.extraAttempts': [1, 2, 1, 'lower_is_better', 'regressed'], 'retries.tasksWithRetrySignals': [1, 2, 1, 'lower_is_better', 'regressed'],
    'duration.durationMs': [120 * MIN, 60 * MIN, -60 * MIN, 'lower_is_better', 'improved'], 'members.total': [1, 1, 0, 'neutral', 'not_assessed'],
    'usage.totalTokens': [1800, 550, -1250, 'neutral', 'not_assessed'], 'usage.estimated.totalTokens': [1500, 400, -1100, 'neutral', 'not_assessed'], 'usage.actual.totalTokens': [300, 150, -150, 'neutral', 'not_assessed'],
  }
  for (const [key, [baseline, candidate, delta, direction, assessment]] of Object.entries(exactCounts)) { const m = metric(key); assert.equal(m.baseline, baseline, key + ' baseline'); assert.equal(m.candidate, candidate, key + ' candidate'); assert.equal(m.delta, delta, key + ' delta'); assert.equal(m.direction, direction, key + ' direction'); assert.equal(m.assessment, assessment, key + ' assessment') }
  for (const [key, baseline, candidate, delta, unit] of [['usage.estimated.costUsd', 0.007, 0.0007, -0.0063, 'usd'], ['usage.actual.costUsd', 0.0014, 0.0003, -0.0011, 'usd']]) { const m = metric(key); assert.equal(m.unit, unit); assert.equal(m.baseline, baseline); assert.equal(m.candidate, candidate); assert.ok(Math.abs(m.delta - delta) < 1e-12); assert.equal(m.direction, 'neutral'); assert.equal(m.assessment, 'not_assessed') }
  assert.equal(cmp.caveats.length, 4); assert.match(cmp.caveats[0], /do not establish.*caused the difference/); assert.match(cmp.caveats[1], /elapsed recorded run age/); assert.match(cmp.caveats[2], /rate-card estimates/); assert.match(cmp.caveats[3], /only classify transitions into or out of completed/)
  const custom = compareRunReports(base, cand, { baselineLabel: ' before [x] ', candidateLabel: 'after\u0000 label' })
  assert.equal(custom.baseline.label, 'before [x]'); assert.equal(custom.candidate.label, 'after label'); assert.equal(custom.outcome, cmp.outcome); assert.deepEqual(custom.metrics, cmp.metrics)
  const unchanged = compareRunReports(base, base)
  assert.equal(unchanged.outcome, 'unchanged'); assert.equal(unchanged.taskComparability.matched, 6); assert.deepEqual(unchanged.taskComparability.statusChanges, []); assert.equal(unchanged.caveats.length, 3); assert.equal(unchanged.baseline.label, 'agent/base'); assert.equal(unchanged.candidate.label, 'agent/base')
  assert.ok(unchanged.metrics.every(m => m.delta === 0)); assert.equal(unchanged.metrics.find(m => m.key === 'tasks.completed').assessment, 'unchanged'); assert.equal(unchanged.metrics.find(m => m.key === 'tasks.cancelled').assessment, 'not_assessed')
  expectReportError(() => compareRunReports(null, cand), { path: 'baseline', pattern: /must be a run report produced by buildRunReport/ })
  expectReportError(() => compareRunReports(base, undefined), { path: 'candidate', pattern: /must be a run report produced by buildRunReport/ })
  expectReportError(() => compareRunReports({ schema: RUN_REPORT_SCHEMA, version: 2 }, cand), { path: 'baseline' })
  expectReportError(() => compareRunReports(base, { schema: RUN_REPORT_SCHEMA, version: 1 }), { path: 'candidate' })
  for (const badOptions of [null, [], 'x', 5]) expectReportError(() => compareRunReports(base, cand, badOptions), { path: 'options', pattern: /must be a plain object/ })
  expectReportError(() => compareRunReports(base, cand, { extra: true }), { path: 'options.extra', pattern: /not a supported field/ })
  expectReportError(() => compareRunReports(base, cand, { baselineLabel: '   ' }), { path: 'options.baselineLabel', pattern: /must not be empty/ })
  const wideLabel = compareRunReports(base, cand, { candidateLabel: 'x'.repeat(81) }); assert.equal(wideLabel.candidate.label.length, 80); assert.ok(wideLabel.candidate.label.endsWith('…')); expectReportError(() => compareRunReports(base, cand, { candidateLabel: 42 }), { path: 'options.candidateLabel' })
})

test('run comparison marks unequal task sets, truncated samples and post-redaction id collisions as incomparable', () => {
  const one = simpleReport([task('a', 'completed')])
  const two = simpleReport([task('a', 'completed'), task('b', 'completed')])
  const different = compareRunReports(one, two, { baselineLabel: 'one', candidateLabel: 'two' })
  assert.equal(different.outcome, 'incomparable'); assert.deepEqual(different.taskComparability, { comparable: false, reason: 'The two reports contain different task id sets, so an overall better or worse verdict is not meaningful.', matched: 1, onlyBaseline: [], onlyCandidate: ['b'], statusChanges: [] })
  assert.equal(different.caveats.length, 4); assert.ok(different.caveats[3].startsWith('Overall outcome is incomparable: ')); assert.match(different.caveats[3], /different task id sets/)
  assert.equal(different.metrics.find(m => m.key === 'tasks.completed').assessment, 'improved', 'metrics are still descriptive when overall verdict is suppressed')
  const reverse = compareRunReports(two, one, { baselineLabel: 'two', candidateLabel: 'one' })
  assert.equal(reverse.outcome, 'incomparable'); assert.deepEqual(reverse.taskComparability.onlyBaseline, ['b']); assert.deepEqual(reverse.taskComparability.onlyCandidate, [])

  const many = Array.from({ length: 201 }, (_, i) => task('bulk-' + String(i).padStart(3, '0'), 'completed'))
  const bigBase = simpleReport(many, {}, { runId: 'bulk-a', asOf: T0 + 5 * MIN })
  const bigCand = simpleReport(many, {}, { runId: 'bulk-b', asOf: T0 + 6 * MIN })
  assert.equal(bigBase.tasks.truncated, true); assert.equal(bigBase.tasks.items.length, 200); assert.equal(bigBase.tasks.total, 201)
  const truncated = compareRunReports(bigBase, bigCand)
  assert.equal(truncated.outcome, 'incomparable'); assert.equal(truncated.taskComparability.comparable, false); assert.equal(truncated.taskComparability.reason, 'At least one report omitted tasks at its output bound; task sets cannot be confirmed identical.'); assert.equal(truncated.taskComparability.matched, 200); assert.deepEqual(truncated.taskComparability.onlyBaseline, []); assert.deepEqual(truncated.taskComparability.onlyCandidate, [])
  assert.equal(truncated.metrics.find(m => m.key === 'tasks.total').baseline, 201)
  assert.equal(truncated.generatedAtMs, T0 + 6 * MIN)

  const collidingBase = simpleReport([task('task a', 'completed'), task('task  a', 'failed')])
  const collidingCand = simpleReport([task('task a', 'completed'), task('task  a', 'completed')])
  assert.equal(collidingBase.tasks.items.length, 2); assert.deepEqual(collidingBase.tasks.items.map(t => t.id), ['task a', 'task a'], 'different raw ids can sanitize to the same display id')
  const colliding = compareRunReports(collidingBase, collidingCand)
  assert.equal(colliding.outcome, 'incomparable'); assert.equal(colliding.taskComparability.comparable, false); assert.match(colliding.taskComparability.reason, /Task ids collide after redaction or bounding/); assert.equal(colliding.taskComparability.matched, 1)
  assert.equal(colliding.metrics.find(m => m.key === 'tasks.total').baseline, 2)
})

test('run comparison marks unpriced USD as not comparable and keeps ambiguous neutral deltas unassessed', () => {
  const priced = simpleReport([task('a', 'completed')], { id: 'team-u' }, { usage: { rates: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }, requests: [{ requestId: 'e', teamId: 'team-u', model: 'm', source: 'estimate', atMs: T0 + MIN, tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } }] } })
  const unpriced = simpleReport([task('a', 'completed')], { id: 'team-u' }, { usage: { requests: [{ requestId: 'e', teamId: 'team-u', model: 'm', source: 'estimate', atMs: T0 + MIN, tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } }] } })
  const cmp = compareRunReports(priced, unpriced)
  assert.equal(cmp.outcome, 'unchanged'); assert.equal(cmp.taskComparability.comparable, true)
  for (const key of ['usage.estimated.costUsd', 'usage.actual.costUsd']) { const m = cmp.metrics.find(x => x.key === key); assert.equal(m.assessment, 'not_comparable', key); assert.equal(m.delta, null, key); assert.equal(m.candidate, null, key); assert.equal(m.baseline, key.includes('estimated') ? 0.0001 : 0) }
  assert.equal(cmp.metrics.find(m => m.key === 'usage.estimated.totalTokens').delta, 0); assert.equal(cmp.metrics.find(m => m.key === 'usage.estimated.totalTokens').assessment, 'not_assessed')
  assert.equal(cmp.caveats.length, 3)
})

function scorecardFixture() {
  const members = [
    { name: 'm1', role: 'builder', model: 'demo-model', provider: 'lab', status: 'working', joinedAt: T0 + 1000 },
    { name: 'm2', role: 'reviewer', model: 'review-model', provider: 'lab', status: 'working', joinedAt: T0 + 2000 },
  ]
  const timed = (id, status, assignee, minutes, extra = {}) => task(id, status, { assignee, createdAt: T0 + MIN, updatedAt: T0 + (1 + minutes) * MIN, ...extra })
  const tasks = [
    timed('b1', 'completed', 'm1', 1, { attempt: 1, retryCount: 0 }),
    timed('b2', 'completed', 'm1', 2, { attempt: 2, retryCount: 0 }),
    timed('b3', 'completed', 'm1', 3, { attempt: 1, retryCount: 0 }),
    timed('b4', 'failed', 'm1', 4, { attempt: 2, retryCount: 0 }),
    timed('b5', 'failed', 'm1', 5, { attempt: 1, retryCount: 0 }),
    ...Array.from({ length: 5 }, (_, i) => timed('r' + (i + 1), 'completed', 'm2', 1, { attempt: 1, retryCount: 0 })),
    timed('u1', 'completed', 'ghost', 1, { attempt: 1, retryCount: 0 }),
    timed('u2', 'failed', undefined, 2, { attempt: 1, retryCount: 0 }),
    timed('p1', 'pending', 'm1', 0, { updatedAt: T0 + 2 * MIN }),
    timed('x1', 'cancelled', 'm1', 100, { updatedAt: T0 + 30 * MIN }),
  ]
  return buildRunReport({ runId: 'run-z', template: { name: 'alpha' }, team: { id: 'team-score', name: 'Score team', createdAt: T0, members, tasks } })
}

test('role and model scorecards require minimum samples and emit only advisory recommendations', () => {
  const report = scorecardFixture()
  assert.equal(report.timeline.generatedAtMs, T0 + 30 * MIN, 'timeline includes cancelled work even though scorecards exclude it'); const before = JSON.stringify(report)
  const cards = buildTeamScorecards([report])
  assert.equal(JSON.stringify(report), before)
  assert.equal(cards.schema, TEAM_SCORECARDS_SCHEMA); assert.equal(cards.version, TEAM_REPORTS_VERSION); assert.equal(cards.notice, TEAM_SCORECARD_NOTICE)
  assert.equal(cards.runCount, 1); assert.equal(cards.terminalTaskCount, 12); assert.equal(cards.minSamples, 5); assert.deepEqual(cards.thresholds, { lowCompletionRate: 0.75, highRetryRate: 0.25 }); assert.equal(cards.generatedAtMs, T0 + 30 * MIN)
  const builder = { target: 'builder', samples: 5, completed: 3, failed: 2, completionRate: 0.6, retriedTasks: 2, retryRate: 0.4, totalTaskDurationMs: 900000, meanTaskDurationMs: 180000, sufficientSamples: true }
  const reviewer = { target: 'reviewer', samples: 5, completed: 5, failed: 0, completionRate: 1, retriedTasks: 0, retryRate: 0, totalTaskDurationMs: 300000, meanTaskDurationMs: 60000, sufficientSamples: true }
  const unattributed = { target: 'unattributed', samples: 2, completed: 1, failed: 1, completionRate: 0.5, retriedTasks: 0, retryRate: 0, totalTaskDurationMs: 180000, meanTaskDurationMs: 90000, sufficientSamples: false }
  assert.deepEqual(cards.cohorts.role, [builder, reviewer, unattributed])
  assert.deepEqual(cards.cohorts.model, [{ ...builder, target: 'demo-model' }, { ...reviewer, target: 'review-model' }, { ...unattributed, target: 'unattributed' }])
  assert.deepEqual(cards.cohorts.template, [{ target: 'alpha', samples: 12, completed: 9, failed: 3, completionRate: 0.75, retriedTasks: 2, retryRate: 0.166667, totalTaskDurationMs: 1380000, meanTaskDurationMs: 115000, sufficientSamples: true }], 'completion exactly at 0.75 is not below threshold')
  const lowReason = 'Observed completion rate 0.6000 across 5 terminal task sample(s) is below the advisory threshold 0.75.'
  const lowAction = 'Review task clarity, workload fit and support for this cohort. Any change to templates, roles or model routing requires explicit human approval and validation.'
  const retryReason = 'Observed retry-signal rate 0.4000 across 5 terminal task sample(s) is above the advisory threshold 0.25.'
  const retryAction = 'Review why tasks needed extra attempts or recorded retries in this cohort. Any change to templates, roles or model routing requires explicit human approval and validation.'
  assert.deepEqual(cards.recommendations, [
    { id: 'role:review_low_completion:builder', scope: 'role', target: 'builder', kind: 'review_low_completion', advisory: true, requiresReview: true, autoApply: false, samples: 5, reason: lowReason, suggestedAction: lowAction },
    { id: 'role:review_retries:builder', scope: 'role', target: 'builder', kind: 'review_retries', advisory: true, requiresReview: true, autoApply: false, samples: 5, reason: retryReason, suggestedAction: retryAction },
    { id: 'model:review_low_completion:demo-model', scope: 'model', target: 'demo-model', kind: 'review_low_completion', advisory: true, requiresReview: true, autoApply: false, samples: 5, reason: lowReason, suggestedAction: lowAction },
    { id: 'model:review_retries:demo-model', scope: 'model', target: 'demo-model', kind: 'review_retries', advisory: true, requiresReview: true, autoApply: false, samples: 5, reason: retryReason, suggestedAction: retryAction },
  ])
  assert.equal(cards.recommendations.some(r => r.target === 'unattributed' || r.target === 'alpha' || r.target === 'reviewer'), false, 'insufficient samples and boundary-passing cohorts get no recommendation')
  assert.equal(cards.limitations.length, 4); assert.equal(cards.limitations[0], 'Only tasks with status completed or failed contribute samples. Pending, claimed, in-progress and cancelled tasks are excluded.'); assert.equal(cards.limitations[1], 'Role and model attribution joins the task assignee label to that report member list. Tasks with no assignee or an omitted/unknown member are grouped as unattributed.'); assert.match(cards.limitations[2], /observational/); assert.equal(cards.limitations[3], 'Recommendations are advisory text for human review only. This engine never changes templates, member configuration, routing or runs.'); assert.equal(cards.limitations.filter(x => /Output bounds omitted|omitted tasks at its output/.test(x)).length, 0, 'the small fixture does not hit any output bound')
  assert.equal(JSON.stringify(report), before, 'building scorecards never edits run reports')

  const two = buildTeamScorecards([report], { minSamples: 2 })
  assert.equal(two.minSamples, 2); assert.equal(two.cohorts.role.find(c => c.target === 'unattributed').sufficientSamples, true)
  const twoRecs = two.recommendations.filter(r => r.target === 'unattributed')
  assert.deepEqual(twoRecs.map(r => r.id), ['role:review_low_completion:unattributed', 'model:review_low_completion:unattributed'])
  assert.equal(twoRecs[0].reason, 'Observed completion rate 0.5000 across 2 terminal task sample(s) is below the advisory threshold 0.75.')
  assert.equal(two.recommendations.filter(r => r.kind === 'review_retries').length, 2, 'zero retries never trigger retry advice')
  const six = buildTeamScorecards([report], { minSamples: 6 })
  assert.deepEqual(six.recommendations, [], 'only the 12-sample template cohort remains sufficient, and it passes both thresholds')
  assert.ok(six.cohorts.template.every(c => c.sufficientSamples === true))
  const max = buildTeamScorecards([report], { minSamples: 100000 }); assert.equal(max.minSamples, 100000); assert.deepEqual(max.recommendations, [])
})

test('scorecards aggregate multiple runs deterministically and reject invalid or unbounded inputs', () => {
  const report = scorecardFixture()
  const other = buildRunReport({ runId: 'run-other', template: { name: 'gamma' }, team: { id: 'team-other', name: 'Other team', createdAt: T0 + 50 * MIN, members: [{ name: 'm3', role: 'builder', model: 'review-model', status: 'working', joinedAt: T0 + 50 * MIN }], tasks: Array.from({ length: 5 }, (_, i) => task('g' + (i + 1), 'completed', { assignee: 'm3', createdAt: T0 + 51 * MIN, updatedAt: T0 + 52 * MIN, attempt: 1, retryCount: 0 })) } })
  assert.equal(other.timeline.generatedAtMs, T0 + 52 * MIN)
  const forward = buildTeamScorecards([report, other]); const reversed = buildTeamScorecards([other, report]); const cloned = buildTeamScorecards([report, structuredClone(other)])
  assert.deepEqual(reversed, forward); assert.deepEqual(cloned, forward, 'aggregation does not depend on input order or object identity')
  assert.equal(forward.runCount, 2); assert.equal(forward.terminalTaskCount, 17); assert.equal(forward.generatedAtMs, T0 + 52 * MIN)
  assert.deepEqual(forward.cohorts.role.find(c => c.target === 'builder'), { target: 'builder', samples: 10, completed: 8, failed: 2, completionRate: 0.8, retriedTasks: 2, retryRate: 0.2, totalTaskDurationMs: 1200000, meanTaskDurationMs: 120000, sufficientSamples: true })
  assert.deepEqual(forward.cohorts.model.find(c => c.target === 'review-model'), { target: 'review-model', samples: 10, completed: 10, failed: 0, completionRate: 1, retriedTasks: 0, retryRate: 0, totalTaskDurationMs: 600000, meanTaskDurationMs: 60000, sufficientSamples: true })
  assert.deepEqual(forward.cohorts.template.map(c => [c.target, c.samples, c.completionRate, c.retryRate]), [['alpha', 12, 0.75, 0.166667], ['gamma', 5, 1, 0]])
  assert.deepEqual(forward.recommendations.map(r => r.id), ['model:review_low_completion:demo-model', 'model:review_retries:demo-model'], 'additional successes clear builder cohort advice but the unchanged model cohort keeps its own')
  assert.deepEqual(buildTeamScorecards([report, other], { minSamples: 6 }).recommendations, [])

  expectReportError(() => buildTeamScorecards(null), { code: 'invalid_input', path: 'reports', pattern: /must be an array of run reports/ })
  expectReportError(() => buildTeamScorecards([]), { code: 'invalid_input', path: 'reports', pattern: /at least one run report is required/ })
  expectReportError(() => buildTeamScorecards('x'), { path: 'reports' })
  expectReportError(() => buildTeamScorecards([report], null), { path: 'options', pattern: /must be a plain object/ })
  expectReportError(() => buildTeamScorecards([report], []), { path: 'options' })
  expectReportError(() => buildTeamScorecards([report], { extra: 1 }), { path: 'options.extra', pattern: /not a supported field/ })
  for (const bad of [0, -1, 1.5, '5', NaN, Infinity, 100001, null, true]) expectReportError(() => buildTeamScorecards([report], { minSamples: bad }), { path: 'options.minSamples' })
  for (const bad of [null, [], {}, 'x', 5, { schema: RUN_REPORT_SCHEMA, version: 2, run: { id: 'x' } }, { schema: RUN_REPORT_SCHEMA, version: 1, run: { id: 'x' } }, { schema: RUN_REPORT_SCHEMA, version: 1, run: { id: 'x' }, tasks: { items: [] }, members: { items: [] }, timeline: {} }]) expectReportError(() => buildTeamScorecards([bad]), { path: 'reports[0]' })
  expectReportError(() => buildTeamScorecards([report, report]), { code: 'invalid_input', path: 'reports[1].run.id', pattern: /duplicates an earlier run id/ })
  const tooMany = Array.from({ length: 501 }, () => report)
  expectReportError(() => buildTeamScorecards(tooMany), { code: 'limit', path: 'reports', pattern: /at most 500 reports/ })

  const roleCrowd = buildRunReport({ runId: 'crowd-roles', team: { id: 'team-crowd', name: 'Crowd', createdAt: T0, members: Array.from({ length: 101 }, (_, i) => ({ name: 'p' + String(i).padStart(3, '0'), role: 'role-' + String(i).padStart(3, '0'), model: 'shared-model', status: 'working', joinedAt: T0 })), tasks: Array.from({ length: 101 }, (_, i) => task('z' + String(i).padStart(3, '0'), 'completed', { assignee: 'p' + String(i).padStart(3, '0') })) } })
  assert.equal(roleCrowd.members.truncated, true); assert.equal(roleCrowd.members.items.length, 100); assert.equal(roleCrowd.tasks.items.filter(t => t.status === 'completed').length, 101)
  expectReportError(() => buildTeamScorecards([roleCrowd]), { code: 'limit', path: 'cohorts.role', pattern: /more than 100 distinct cohorts/ })
  const modelCrowd = buildRunReport({ runId: 'crowd-models', team: { id: 'team-crowd', name: 'Crowd', createdAt: T0, members: Array.from({ length: 101 }, (_, i) => ({ name: 'p' + String(i).padStart(3, '0'), role: 'shared-role', model: 'model-' + String(i).padStart(3, '0'), status: 'working', joinedAt: T0 })), tasks: Array.from({ length: 101 }, (_, i) => task('z' + String(i).padStart(3, '0'), 'completed', { assignee: 'p' + String(i).padStart(3, '0') })) } })
  expectReportError(() => buildTeamScorecards([modelCrowd]), { code: 'limit', path: 'cohorts.model', pattern: /more than 100 distinct cohorts/ })
})

function mdEsc(value) { return String(value).replace(/([\\`*_[\]<>|#])/g, '\\$1') }
function metaOf(view) { return Object.fromEntries(view.metadata.map(e => [e.key, e.value])) }
function sectionsOf(view) { return Object.fromEntries(view.sections.map(s => [s.id, s])) }

test('run report view model and Markdown/JSON renderers are deterministic, escaped, bounded and read-only', () => {
  const run = buildRunReport(richInput()); const runBefore = JSON.stringify(run)
  const view = buildReportView(run)
  assert.equal(runBefore, JSON.stringify(run)); assert.deepEqual(buildReportView(run), view)
  assert.equal(view.schema, TEAM_REPORT_VIEW_SCHEMA); assert.equal(view.version, TEAM_REPORTS_VERSION); assert.equal(view.kind, 'run')
  assert.equal(view.title, 'Run report: Baseline [run] <script>alert(1)</script>'); assert.equal(view.subtitle, 'run-a'); assert.equal(view.notice, run.notice); assert.equal(view.generatedAtMs, run.timeline.generatedAtMs)
  assert.deepEqual(view.metadata.map(e => e.key), ['runId', 'status', 'objective', 'team', 'branch', 'template', 'generatedAtMs', 'startedAtMs', 'endedAtMs', 'endedAtSource', 'durationMs', 'halted', 'escalated'])
  assert.deepEqual(metaOf(view), { runId: 'run-a', status: run.status, objective: run.run.objective, team: 'Baseline [run] <script>alert(1)</script>', branch: 'agent/run-a', template: 'Delivery (version 2)', generatedAtMs: String(T0 + 120 * MIN), startedAtMs: String(T0), endedAtMs: String(T0 + 120 * MIN), endedAtSource: 'as_of', durationMs: String(120 * MIN), halted: 'no', escalated: 'no' })
  assert.equal(view.exports.markdown.mediaType, 'text/markdown'); assert.equal(view.exports.markdown.deterministic, true); assert.equal(view.exports.json.mediaType, 'application/json'); assert.equal(view.exports.json.deterministic, true); assert.equal(view.exports.pdf, undefined, 'run view exports only formats the engine actually produces')
  assert.deepEqual(view.sections.map(s => s.id), ['members', 'tasks', 'retries', 'usage', 'risks', 'nextSteps', 'artifacts', 'limitations'])
  const s = sectionsOf(view)
  assert.deepEqual(s.members.table.columns.map(c => [c.key, c.label, c.align]), [['name', 'Member', 'left'], ['role', 'Role', 'left'], ['provider', 'Provider', 'left'], ['model', 'Model', 'left'], ['status', 'Status', 'left'], ['fallback', 'Fallback active', 'left'], ['flags', 'Flags', 'left']])
  assert.deepEqual(s.members.table.rows, [['alice', 'builder', 'lab', 'coder', 'working', 'no', 'none'], ['bob', 'reviewer', 'lab', 'reviewer', 'idle', 'no', 'error recorded'], ['dave', 'ops', 'lab', 'coder', 'removed', 'no', 'none']])
  assert.deepEqual(s.tasks.paragraphs, ['Completed: 1 of 6. Blocked: 1. Failed: 1. Cancelled: 1.'])
  assert.deepEqual(s.tasks.table.columns.map(c => c.key), ['id', 'subject', 'status', 'kind', 'assignee', 'attempts', 'retryCount', 'blockingDependencies', 'verdict', 'unresolvedFindings', 'changedFileCount', 'durationMs'])
  assert.deepEqual(s.tasks.table.columns.map(c => c.align), ['left', 'left', 'left', 'left', 'left', 'right', 'right', 'left', 'left', 'right', 'right', 'right'])
  assert.deepEqual(s.tasks.table.columns.map(c => c.label), ['Task', 'Subject', 'Status', 'Kind', 'Assignee', 'Attempts', 'Scheduled retries', 'Blocking dependencies', 'Verdict', 'Unresolved findings', 'Changed files', 'Duration (ms)'])
  assert.deepEqual(s.tasks.table.rows, [
    ['t1', 'Build [login](https://evil.example) *now*', 'completed', 'implementation', 'alice', 1, 0, '', 'pass', 0, 3, 600000],
    ['t2', 'Review login', 'failed', 'review', 'bob', 2, 1, '', 'needs_revision', 2, 1, 900000],
    ['t3', 'Deploy pending', 'pending', '', 'alice', 0, 0, 't2', '', 0, 0, 0],
    ['t4', 'Docs', 'pending', '', 'alice', 1, 1, '', '', 0, 0, 60000],
    ['t5', 'Work', 'in_progress', 'work', 'bob', 2, 0, '', '', 0, 0, 60000],
    ['t6', 'Old task', 'cancelled', '', 'alice', 0, 0, '', '', 0, 0, 60000],
  ])
  assert.deepEqual(s.retries.bullets, ['Automatic retries scheduled: 2.', 'Extra attempts beyond the first: 2.', 'Tasks with retry signals: 3.', 'Pending scheduled retries: 1.'])
  assert.equal(s.usage.paragraphs[0], run.usage.costNotice); assert.deepEqual(s.usage.bullets, run.usage.caveats.map(c => c.message)); assert.equal(s.usage.bullets.length, 3)
  assert.deepEqual(s.usage.table.columns.map(c => [c.key, c.label, c.align]), [['scope', 'Usage scope', 'left'], ['requests', 'Records', 'right'], ['totalTokens', 'Tokens', 'right'], ['pricedTokens', 'Priced tokens', 'right'], ['unpricedTokens', 'Unpriced tokens', 'right'], ['usd', 'Rate-card USD estimate', 'left'], ['completeness', 'Completeness', 'left']])
  assert.deepEqual(s.usage.table.rows, [
    ['Estimated records', 1, 1800, 1800, 0, '0.007250', 'complete'],
    ['Actual records (total)', 3, 1225, 1150, 75, '0.004150', 'lower bound'],
    ['Actual - host adapter', 1, 700, 700, 0, '0.002850', 'complete'],
    ['Actual - provider adapter', 1, 375, 300, 75, '0.000600', 'lower bound'],
    ['Actual - unverified manual', 1, 150, 150, 0, '0.000700', 'complete'],
  ])
  assert.equal(s.risks.paragraphs.length, 1); assert.equal(s.risks.bullets.length, 6)
  assert.equal(s.risks.bullets[0], 'HIGH [task_failed] (task t2) Task "t2" is failed after 2 recorded attempt(s). Raw error text is intentionally omitted.')
  assert.equal(s.risks.bullets[2], 'MEDIUM [review_changes_requested] (task t2) Task "t2" recorded a needs_revision verdict with 2 unresolved finding(s). Raw finding text is intentionally omitted.')
  assert.ok(s.risks.bullets.some(b => b.includes('[retry_scheduled]') && b.includes('"t4"')))
  assert.equal(s.nextSteps.bullets.length, 8); assert.equal(s.nextSteps.bullets[0], 'HIGH: Inspect the evidence for failed task "t2" and decide whether to retry, reassign or cancel it. (target: task t2)')
  assert.equal(s.nextSteps.bullets[2], 'NORMAL: Inspect the recorded error for member "bob" and decide whether to retry, reassign or replace the member. (target: member bob)')
  assert.deepEqual(s.artifacts.bullets, [
    'Artifact [file] inside artifact commit (no sha256 recorded)',
    'Artifact [file] report token=[REDACTED] (sha256 ' + 'a'.repeat(64) + ')',
    'Commit c0ffee1234567890 in origin: artifact commit summary',
    'Commit deadbeef12345678 in origin: Implement login api_key=[REDACTED]',
    'Changed path: docs/[evil](http://x).md',
    'Changed path: src/app.ts',
    'Changed path: src/|pipe.md',
  ])
  assert.deepEqual(s.limitations.paragraphs, run.limitations); assert.deepEqual(s.limitations.bullets, []); assert.equal(s.limitations.table, null)

  const markdown = renderReportViewMarkdown(view); const md = renderReportMarkdown(run)
  assert.equal(markdown, md); assert.equal(renderReportMarkdown(run), md); assert.equal(renderReportViewMarkdown(buildReportView(buildRunReport(richInput()))), md)
  assert.ok(md.endsWith('\n')); assert.equal(md.endsWith('\n\n'), false); assertNoRawSecrets(md)
  const lines = md.split('\n')
  assert.equal(lines[0], '# Run report: Baseline \\[run\\] \\<script\\>alert(1)\\</script\\>')
  assert.equal(lines[1], ''); assert.equal(lines[2], '`run-a`'); assert.equal(lines[3], ''); assert.equal(lines[4], '> ' + mdEsc(view.notice)); assert.equal(lines[5], ''); assert.equal(lines[6], '## Summary'); assert.equal(lines[7], '')
  assert.equal(lines[8], '- **Run id**: run-a'); assert.ok(lines.includes('- **Objective**: ' + mdEsc(run.run.objective))); assert.equal(lines.filter(l => l === '## Summary').length, 1)
  for (const heading of ['Members and roles', 'Tasks', 'Retries', 'Token and cost accounting', 'Open risks', 'Suggested next steps', 'Artifacts, commits and changed paths', 'Limitations']) assert.ok(lines.includes('## ' + heading), heading)
  assert.ok(md.includes('| Member | Role | Provider | Model | Status | Fallback active | Flags |\n| --- | --- | --- | --- | --- | --- | --- |\n| alice | builder | lab | coder | working | no | none |'))
  assert.ok(md.includes('| Task | Subject | Status | Kind | Assignee | Attempts | Scheduled retries | Blocking dependencies | Verdict | Unresolved findings | Changed files | Duration (ms) |\n| --- | --- | --- | --- | --- | ---: | ---: | --- | --- | ---: | ---: | ---: |'))
  assert.ok(md.includes('| t1 | Build \\[login\\](https://evil.example) \\*now\\* | completed | implementation | alice | 1 | 0 |  | pass | 0 | 3 | 600000 |'))
  assert.ok(md.includes('- Changed path: docs/\\[evil\\](http://x).md\n- Changed path: src/app.ts\n- Changed path: src/\\|pipe.md'))
  assert.ok(md.includes('- Commit deadbeef12345678 in origin: Implement login api\\_key=\\[REDACTED\\]'))
  assert.ok(md.includes('| Estimated records | 1 | 1800 | 1800 | 0 | 0.007250 | complete |\n| Actual records (total) | 3 | 1225 | 1150 | 75 | 0.004150 | lower bound |'))
  assert.ok(md.includes('- Automatic retries scheduled: 2.\n- Extra attempts beyond the first: 2.\n- Tasks with retry signals: 3.\n- Pending scheduled retries: 1.'))
  assert.equal(md.includes('<script>'), false, 'raw HTML from a team name must be escaped'); assert.ok(md.includes('\\<script\\>')); assert.equal(md.includes('**Objective**'), true); assert.equal(md.includes('Build [login]'), false, 'Markdown link syntax is escaped')

  const json = renderReportJson(run); assert.equal(json, JSON.stringify(run, null, 2) + '\n'); assert.deepEqual(JSON.parse(json), run); assertNoRawSecrets(json); assert.equal(renderReportJson(run), json)
  expectReportError(() => renderReportJson(view), { path: 'document.schema', pattern: /is not a run report/ })
  for (const bad of [null, [], {}, 'x']) expectReportError(() => renderReportViewMarkdown(bad), { path: 'view', pattern: /must be a report view built by buildReportView/ })
  expectReportError(() => renderReportViewMarkdown({ ...view, version: 2 }), { path: 'view' }); expectReportError(() => renderReportViewMarkdown({ ...view, schema: RUN_REPORT_SCHEMA }), { path: 'view' })
  expectReportError(() => renderReportMarkdown(null), { path: 'document', pattern: /must be a run report, comparison or scorecard object/ })
  expectReportError(() => renderReportMarkdown({}), { path: 'document.version', pattern: /unsupported report version/ })
  for (const bad of [null, [], 'x']) expectReportError(() => buildReportView(bad), { path: 'document', pattern: /must be a run report, comparison or scorecard object/ })
  expectReportError(() => buildReportView({ version: 99, schema: RUN_REPORT_SCHEMA }), { path: 'document.version', pattern: /unsupported report version/ })
  expectReportError(() => buildReportView({ version: 1, schema: 'agent-teams-unknown' }), { path: 'document.schema', pattern: /is not a run report, comparison or scorecard schema/ })
  assert.equal(runBefore, JSON.stringify(run))
})

test('comparison view exposes metric caveats, status transitions and client-side PDF export contract', () => {
  const base = buildRunReport({ runId: 'base-run', branch: 'agent/base', asOf: T0 + 2 * HOUR, team: { id: 'team-view', name: 'Base team', createdAt: T0, members: [], tasks: [task('k1', 'completed'), task('k2', 'failed')] } })
  const cand = buildRunReport({ runId: 'cand-run', branch: 'agent/cand', asOf: T0 + HOUR, team: { id: 'team-view', name: 'Cand team', createdAt: T0, members: [], tasks: [task('k1', 'completed'), task('k2', 'completed')] } })
  const cmp = compareRunReports(base, cand); const before = JSON.stringify(cmp); assert.equal(cmp.outcome, 'improved')
  const view = buildReportView(cmp); assert.equal(JSON.stringify(cmp), before); assert.deepEqual(buildReportView(cmp), view)
  assert.equal(view.schema, TEAM_REPORT_VIEW_SCHEMA); assert.equal(view.version, TEAM_REPORTS_VERSION); assert.equal(view.kind, 'comparison'); assert.equal(view.title, 'Run comparison'); assert.equal(view.subtitle, 'agent/base compared with agent/cand'); assert.equal(view.notice, TEAM_REPORT_COMPARISON_NOTICE); assert.equal(view.generatedAtMs, T0 + 2 * HOUR)
  assert.deepEqual(metaOf(view), { baseline: 'agent/base', candidate: 'agent/cand', outcome: 'improved', comparable: 'yes', matchedTasks: '2', generatedAtMs: String(T0 + 2 * HOUR) })
  assert.deepEqual(view.metadata.map(e => e.key), ['baseline', 'candidate', 'outcome', 'comparable', 'matchedTasks', 'generatedAtMs'])
  assert.deepEqual(view.exports, { markdown: { mediaType: 'text/markdown', deterministic: true }, json: { mediaType: 'application/json', deterministic: true }, pdf: { mediaType: 'application/pdf', producedByEngine: false, note: 'Render this structured view in a client PDF exporter; this engine emits no PDF binary.' } })
  assert.deepEqual(view.sections.map(s => s.id), ['comparability', 'metrics', 'statusChanges', 'caveats']); const s = sectionsOf(view)
  assert.equal(s.comparability.heading, 'Task-set comparability'); assert.deepEqual(s.comparability.paragraphs, ['Task id sets and sampling bounds permit a descriptive overall comparison.'])
  assert.deepEqual(s.comparability.table, { columns: [{ key: 'group', label: 'Task group', align: 'left' }, { key: 'tasks', label: 'Tasks', align: 'left' }], rows: [['Matched', 2], ['Only in baseline', 'none'], ['Only in candidate', 'none']] })
  assert.equal(s.metrics.heading, 'Metric deltas'); assert.deepEqual(s.metrics.paragraphs, ['Delta is candidate minus baseline. Neutral metrics are reported without a better or worse label.'])
  assert.deepEqual(s.metrics.table.columns, [{ key: 'metric', label: 'Metric', align: 'left' }, { key: 'unit', label: 'Unit', align: 'left' }, { key: 'direction', label: 'Preferred direction', align: 'left' }, { key: 'baseline', label: 'Baseline', align: 'right' }, { key: 'candidate', label: 'Candidate', align: 'right' }, { key: 'delta', label: 'Delta', align: 'right' }, { key: 'assessment', label: 'Assessment', align: 'left' }])
  assert.equal(s.metrics.table.rows.length, 15)
  assert.deepEqual(s.metrics.table.rows[0], ['Recorded tasks', 'count', 'neutral', 2, 2, 0, 'not assessed'])
  assert.deepEqual(s.metrics.table.rows[1], ['Completed tasks', 'count', 'higher is better', 1, 2, 1, 'improved'])
  assert.deepEqual(s.metrics.table.rows[2], ['Failed tasks', 'count', 'lower is better', 1, 0, -1, 'improved'])
  assert.equal(s.metrics.table.rows[8][0], 'Run duration (elapsed recorded age)'); assert.equal(s.metrics.table.rows[8][3], base.timeline.durationMs); assert.equal(s.metrics.table.rows[8][6], 'unchanged')
  assert.deepEqual(s.metrics.table.rows[13], ['Estimated usage rate-card USD', 'usd', 'neutral', null, null, null, 'not comparable'])
  assert.equal(s.metrics.table.rows[14][0], 'Actual usage rate-card USD'); assert.deepEqual(s.metrics.table.rows[14].slice(1, 6), ['usd', 'neutral', null, null, null]); assert.equal(s.metrics.table.rows[14][6], 'not comparable')
  assert.equal(s.statusChanges.heading, 'Task status changes'); assert.deepEqual(s.statusChanges.paragraphs, [])
  assert.deepEqual(s.statusChanges.table.columns.map(c => c.label), ['Task', 'Subject', 'Baseline status', 'Candidate status', 'Assessment']); assert.deepEqual(s.statusChanges.table.rows, [['k2', 'Task k2', 'failed', 'completed', 'improved']])
  assert.equal(s.caveats.heading, 'Interpretation caveats'); assert.deepEqual(s.caveats.paragraphs, cmp.caveats); assert.equal(s.caveats.table, null); assert.equal(s.caveats.bullets.length, 0)

  const md = renderReportMarkdown(cmp); assert.equal(md, renderReportViewMarkdown(view)); assert.equal(renderReportMarkdown(cmp), md); assert.ok(md.endsWith('\n')); assert.equal(md.endsWith('\n\n'), false); assertNoRawSecrets(md)
  const lines = md.split('\n'); assert.equal(lines[0], '# Run comparison'); assert.equal(lines[2], '`agent/base compared with agent/cand`'); assert.equal(lines[4], '> ' + mdEsc(cmp.notice)); assert.equal(lines[8], '- **Baseline**: agent/base'); assert.equal(lines[9], '- **Candidate**: agent/cand'); assert.equal(lines[10], '- **Observed outcome**: improved'); assert.equal(lines[11], '- **Task sets comparable**: yes'); assert.equal(lines[12], '- **Matched tasks**: 2')
  for (const heading of ['Task-set comparability', 'Metric deltas', 'Task status changes', 'Interpretation caveats']) assert.ok(lines.includes('## ' + heading))
  assert.ok(md.includes('| Recorded tasks | count | neutral | 2 | 2 | 0 | not assessed |'))
  assert.ok(md.includes('| Completed tasks | count | higher is better | 1 | 2 | 1 | improved |\n| Failed tasks | count | lower is better | 1 | 0 | -1 | improved |'))
  assert.ok(md.includes('| Estimated usage rate-card USD | usd | neutral | not recorded | not recorded | not recorded | not comparable |'), 'null metric cells render as not recorded, not as zero')
  assert.ok(md.includes('| Baseline status | Candidate status | Assessment |\n| --- | --- | --- | --- | --- |\n| k2 | Task k2 | failed | completed | improved |'))
  assert.ok(md.includes('Delta is candidate minus baseline. Neutral metrics are reported without a better or worse label.')); assert.ok(md.includes(mdEsc(cmp.caveats[0]))); assert.equal(md.includes('- ' + mdEsc(cmp.caveats[0])), false, 'caveats are paragraphs, not bullets'); assert.equal(md.includes('_None recorded._'), false)
  const json = renderReportJson(cmp); assert.equal(json, JSON.stringify(cmp, null, 2) + '\n'); assert.deepEqual(JSON.parse(json), cmp)

  const quiet = compareRunReports(cand, cand); const quietView = buildReportView(quiet); const quietSections = sectionsOf(quietView)
  assert.deepEqual(quietSections.statusChanges.paragraphs, ['No status changes among matched tasks.']); assert.equal(quietSections.statusChanges.table, null)
  const quietMd = renderReportViewMarkdown(quietView); assert.ok(quietMd.includes('No status changes among matched tasks.')); assert.equal(quietMd.includes('_None recorded._'), false)
  expectReportError(() => buildReportView({ ...cmp, version: 7 }), { path: 'document.version', pattern: /unsupported report version/ })
})

test('scorecard view models show cohort sample sizes, right-aligned rates and review-only recommendations', () => {
  const failing = buildRunReport({ runId: 'fail-run', template: { name: 'gamma' }, team: { id: 'team-fail', name: 'Failing team', createdAt: T0, members: [], tasks: Array.from({ length: 5 }, (_, i) => task('f' + i, 'failed')) } })
  const cards = buildTeamScorecards([failing]); const before = JSON.stringify(cards); assert.equal(cards.recommendations.length, 3)
  const view = buildReportView(cards); assert.equal(JSON.stringify(cards), before); assert.deepEqual(buildReportView(cards), view)
  assert.equal(view.schema, TEAM_REPORT_VIEW_SCHEMA); assert.equal(view.version, TEAM_REPORTS_VERSION); assert.equal(view.kind, 'scorecards'); assert.equal(view.title, 'Role, model and template scorecards'); assert.equal(view.subtitle, '1 run(s), 5 terminal task(s)'); assert.equal(view.notice, TEAM_SCORECARD_NOTICE); assert.equal(view.generatedAtMs, T0 + 2 * MIN)
  assert.deepEqual(view.metadata.map(e => e.key), ['runs', 'terminalTasks', 'minSamples', 'lowCompletionRate', 'highRetryRate', 'generatedAtMs'])
  assert.deepEqual(metaOf(view), { runs: '1', terminalTasks: '5', minSamples: '5', lowCompletionRate: '0.75', highRetryRate: '0.25', generatedAtMs: String(T0 + 2 * MIN) })
  assert.equal(view.exports.markdown.deterministic, true); assert.equal(view.exports.json.deterministic, true); assert.equal(view.exports.pdf.producedByEngine, false); assert.match(view.exports.pdf.note, /client PDF exporter/)
  assert.deepEqual(view.sections.map(s => s.id), ['cohorts-role', 'cohorts-model', 'cohorts-template', 'recommendations', 'limitations']); const s = sectionsOf(view)
  for (const [id, heading, label] of [['cohorts-role', 'Role scorecards', 'Role'], ['cohorts-model', 'Model scorecards', 'Model'], ['cohorts-template', 'Template scorecards', 'Template']]) {
    const section = s[id]; assert.equal(section.heading, heading, id); assert.deepEqual(section.paragraphs, []); assert.deepEqual(section.bullets, [])
    assert.deepEqual(section.table.columns.map(c => [c.key, c.label, c.align]), [['target', label, 'left'], ['samples', 'Samples', 'right'], ['completed', 'Completed', 'right'], ['failed', 'Failed', 'right'], ['completionRate', 'Completion rate', 'right'], ['retriedTasks', 'Tasks with retry signals', 'right'], ['retryRate', 'Retry-signal rate', 'right'], ['meanTaskDurationMs', 'Mean task duration (ms)', 'right'], ['sufficientSamples', 'Sufficient samples', 'left']])
    const target = id === 'cohorts-role' || id === 'cohorts-model' ? 'unattributed' : 'gamma'; assert.deepEqual(section.table.rows, [[target, 5, 0, 5, 0, 0, 0, 60000, 'yes']], id)
  }
  assert.equal(s.recommendations.heading, 'Advisory recommendations for human review'); assert.deepEqual(s.recommendations.paragraphs, ['Recommendations are advisory only. They never alter templates, routing, members or runs; approval is required before any change.'])
  const expectedBullets = cards.recommendations.map(r => r.scope + ' ' + r.target + ' [' + r.kind + ', ' + r.samples + ' samples]: ' + r.reason + ' Suggested review: ' + r.suggestedAction)
  assert.deepEqual(s.recommendations.bullets, expectedBullets); assert.equal(s.recommendations.bullets.length, 3); assert.deepEqual(cards.recommendations.map(r => r.id), ['role:review_low_completion:unattributed', 'model:review_low_completion:unattributed', 'template:review_low_completion:gamma'])
  assert.equal(s.recommendations.bullets[0], 'role unattributed [review_low_completion, 5 samples]: Observed completion rate 0.0000 across 5 terminal task sample(s) is below the advisory threshold 0.75. Suggested review: Review task clarity, workload fit and support for this cohort. Any change to templates, roles or model routing requires explicit human approval and validation.')
  assert.equal(s.recommendations.bullets[2], 'template gamma [review_low_completion, 5 samples]: Observed completion rate 0.0000 across 5 terminal task sample(s) is below the advisory threshold 0.75. Suggested review: Review task clarity, workload fit and support for this cohort. Any change to templates, roles or model routing requires explicit human approval and validation.')
  assert.ok(cards.recommendations.every(r => r.advisory === true && r.requiresReview === true && r.autoApply === false))
  assert.equal(s.limitations.heading, 'Limitations'); assert.deepEqual(s.limitations.paragraphs, cards.limitations); assert.equal(s.limitations.table, null)

  const md = renderReportMarkdown(cards); assert.equal(md, renderReportViewMarkdown(view)); assert.equal(renderReportMarkdown(cards), md); assert.ok(md.endsWith('\n')); assert.equal(md.endsWith('\n\n'), false); assertNoRawSecrets(md)
  const lines = md.split('\n'); assert.equal(lines[0], '# Role, model and template scorecards'); assert.equal(lines[2], '`1 run(s), 5 terminal task(s)`'); assert.equal(lines[4], '> ' + mdEsc(cards.notice))
  for (const heading of ['Role scorecards', 'Model scorecards', 'Template scorecards', 'Advisory recommendations for human review', 'Limitations']) assert.ok(lines.includes('## ' + heading), heading)
  assert.ok(md.includes('| Role | Samples | Completed | Failed | Completion rate | Tasks with retry signals | Retry-signal rate | Mean task duration (ms) | Sufficient samples |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |\n| unattributed | 5 | 0 | 5 | 0 | 0 | 0 | 60000 | yes |'))
  assert.ok(md.includes('| Template | Samples | Completed | Failed | Completion rate | Tasks with retry signals | Retry-signal rate | Mean task duration (ms) | Sufficient samples |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |\n| gamma | 5 | 0 | 5 | 0 | 0 | 0 | 60000 | yes |'))
  for (const bullet of expectedBullets) assert.ok(md.includes('- ' + mdEsc(bullet)), 'advisory bullet must be escaped but still present')
  assert.ok(md.includes('- role unattributed \\[review\\_low\\_completion, 5 samples\\]: Observed completion rate 0.0000'))
  const json = renderReportJson(cards); assert.equal(json, JSON.stringify(cards, null, 2) + '\n'); assert.deepEqual(JSON.parse(json), cards); assert.equal(renderReportJson(cards), json)
  assert.equal(JSON.stringify(cards), before)
})

