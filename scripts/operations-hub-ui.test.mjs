/**
 * Operations hub client contract tests (pure model + SSR loading/localization).
 * Boundary: synthetic HTTP responses only. No backend, DSH host, Desktop, Git or provider is contacted.
 * Live component interactions and visual states are covered separately by the synthetic browser evidence harness.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'

const here = dirname(fileURLToPath(import.meta.url))
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.module.css')) return { url: 'data:text/javascript,' + encodeURIComponent('export default new Proxy({}, { get: (_, key) => key })'), shortCircuit: true }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { url: pathToFileURL(join(here, 'fixtures', 'host-modal-stub.mjs')).href, shortCircuit: true }
    return next(specifier, context)
  },
})
const hub = await import('../lib/client/operations-hub-view.js')
const { OperationsHubPanel } = await import('../lib/client/OperationsHub.js')
hook.deregister()
const hubSource = readFileSync(join(here, '..', 'src', 'client', 'OperationsHub.tsx'), 'utf8')
const activitySource = readFileSync(join(here, '..', 'src', 'client', 'ActivityPanel.tsx'), 'utf8')

const translate = (dict) => (key, values = {}) => {
  assert.ok(Object.hasOwn(dict, key), 'missing locale key ' + key)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en)
const tz = translate(zh)
const scope = { sessionId: 'sess_owner', teamId: 'team_demo' }
const WT = 'wt-backend-0123456789ab'
const OK = 'abcdef0123456789abcdef0123456789abcdef0123'
const BASE = '1111111111111111111111111111111111111111'
const HEAD = '2222222222222222222222222222222222222222'
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body })
const recorder = (...replies) => { const calls = []; const fn = async (url, init = {}) => { calls.push({ url: String(url), init, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined }); const reply = replies.shift(); return typeof reply === 'function' ? reply(url, init) : reply }; fn.calls = calls; return fn }
const changedFiles = [{ status: 'M', path: 'src/app.txt' }]
const proof = (over = {}) => ({ status: 'clean', targetBranch: 'main', targetCommit: HEAD, reviewedHead: HEAD, baseCommit: BASE, revision: 3, diffDigest: 'sha256:abc', candidateCommit: '3333333333333333333333333333333333333333', candidateTree: '4444444444444444444444444444444444444444', strategy: 'rebased', conflicts: [], checks: [{ name: 'unit', command: 'node', args: ['--test'], status: 'passed', exitCode: 0, durationMs: 12, output: 'ok', outputTruncated: false }], preparedAt: '2026-12-31T12:00:00.000Z', durationMs: 42, ...over })
const item = (over = {}) => ({ version: 1, id: 'int_1', sequence: 1, agentId: 'backend-dev', worktreeId: WT, worktreeBranch: 'at/backend-dev', title: 'Budget guard', baseCommit: BASE, headCommit: HEAD, revision: 3, diffDigest: 'sha256:abc', changedFiles, status: 'proof_ready', proof: proof(), createdAt: '2026-12-31T11:00:00.000Z', updatedAt: '2026-12-31T12:00:00.000Z', ...over })
const approval = (over = {}) => ({ approvalId: 'apr_1', itemId: 'int_1', approver: 'owner', approvedAt: '2026-12-31T12:05:00.000Z', revision: 3, baseCommit: BASE, headCommit: HEAD, targetBranch: 'main', targetCommit: HEAD, diffDigest: 'sha256:abc', candidateCommit: proof().candidateCommit, candidateTree: proof().candidateTree, ...over })
const boundary = { trackedSurfaces: ['filesystem'], nonReversibleSurfaces: ['shell', 'network', 'mcp'], statement: 'Only managed file pre-images can be restored.' }
const receipt = (over = {}) => ({ id: 'sfr_1', operation: 'modify', target: 'src/app.txt', status: 'committed', preImage: { exists: true, sha256: OK, size: 12 }, postImage: { exists: true, sha256: OK, size: 14 }, preparedAt: 1000, updatedAt: 2000, restoreCount: 0, restoreAvailable: true, requiresForce: false, ...over })
const snapshot = (over = {}) => ({ schema: 'agent-teams-recovery-snapshot', version: 1, generatedAt: 3000, teamId: scope.teamId, scope: { kind: 'primary', worktreeId: null, root: 'E:\\work\\team_demo' }, journal: { status: 'valid', generation: 2, revisionDigest: OK, receiptCount: 1, pendingReceiptIds: [] }, receipts: [receipt()], unconfirmedReceiptIds: [], checkpoint: { status: 'valid', generation: 2 }, gitCheckpoints: { status: 'valid', entries: [{ worktreeId: WT, commit: HEAD, committed: true, recordedAt: 2000 }] }, classifications: [{ surface: 'filesystem', tracked: true, reversible: true, rollbackAvailable: true, evidence: 'pre-image-journal', reason: 'managed file pre-images' }, { surface: 'shell', tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none', reason: 'commands cannot be un-executed' }], boundary, managedTools: ['write', 'edit', 'apply_patch'], hooksInstalled: true, ...over })
const metrics = (over = {}) => ({ runs: 4, outcomes: { completed: 3, failed: 1, cancelled: 0, incomplete: 0 }, completionRate: 0.75, taskCompletionRate: 0.8, wallMs: { totalMs: 4000, meanMs: 1000, medianMs: 900 }, retries: { traceRetryEvents: 1, snapshotRetrySignals: 0, observedRetrySignals: 1, retriesPerRun: 0.25 }, approvals: { approved: 2, denied: 1, expired: 0, pending: 0, other: 0 }, tokens: { requestCount: 4, totalTokens: 1000, unpricedTokens: 200, pricedTokens: 800, cost }, ...over })
const cost = { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0.0123, exactUsd: null, ratesConfigured: true, complete: false, lowerBound: true, incompleteReasons: ['unpriced_tokens', 'estimated_usage'], unpricedTokens: 200, pricedTokens: 800, estimatedRequestCount: 4, actualRequestCount: 0 }
const evidence = { tracing: { enabled: true, recordsScanned: 6, recordsUsed: 4, truncated: false }, usage: { enabled: true, requestsUsed: 4, costNotice: null }, ratesConfigured: true }
const report = (over = {}) => ({ schema: 'agent-teams-insights', version: 1, generatedAtMs: 5000, readOnly: true, advisoryOnly: true, config: { minSamples: 3 }, summary: { ...metrics(), snapshotsSeen: 6, snapshotsIncluded: 4, tasks: { total: 10, completed: 7, failed: 1, cancelled: 1, open: 1 }, evidence: { trace: { seen: 6, countedForIncludedRuns: 4, ignoredUnmatchedOrExcluded: 1, rejected: 1, runsWithoutTrace: 0 }, usage: { provided: true, requestsSeen: 4, requestsIncluded: 4, ignoredUnmatchedOrExcluded: 0, rejected: 0, duplicateRequests: 0, runsWithoutUsage: 0 } } }, cohorts: { templates: [{ ...metrics({ runs: 2 }), template: 'bugfix', meetsMinSamples: false, caveats: ['below_min_samples'] }], roles: [], models: [] }, runs: [], recommendations: [], caveats: [{ code: 'small_sample', message: 'Observed evidence only; not causal.' }], ...over })

test('all hub copy is bilingual, has matching placeholders and includes the scoped worktree guidance', () => {
  const hubEn = Object.keys(en).filter((key) => key.startsWith('hub.'))
  assert.ok(hubEn.length >= 400)
  for (const key of hubEn) {
    assert.ok(Object.hasOwn(zh, key), 'missing ZH for ' + key)
    assert.ok(!en[key].includes('\uFFFD') && !zh[key].includes('\uFFFD'), 'replacement character in ' + key)
    assert.ok(en[key].trim().length > 0 && zh[key].trim().length > 0, 'empty copy in ' + key)
    assert.deepEqual([...en[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), [...zh[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), 'placeholder mismatch in ' + key)
  }
  const staticKeys = [...new Set([...hubSource.matchAll(/K\('(hub\.[^']+)'\)/g)].map((m) => m[1]))]
  for (const key of staticKeys) assert.ok(Object.hasOwn(en, key), 'source references missing key ' + key)
  for (const key of ['hub.recovery.scope.selector_label', 'hub.recovery.scope.selector_help', 'hub.recovery.scope.authorization_note', 'hub.recovery.scope.apply', 'hub.recovery.scope.clear', 'hub.recovery.scope.invalid', 'hub.recovery.scope.error.not_found', 'hub.recovery.scope.root_label', 'hub.recovery.modal.scope', 'hub.recovery.outcome.scope', 'hub.recovery.boundary.unobserved_note', 'hub.insights.name', 'hub.error.confirmed_nothing']) assert.ok(Object.hasOwn(en, key) && Object.hasOwn(zh, key), key)
  assert.match(en['hub.recovery.scope.authorization_note'], /not per-member authorization/)
  assert.match(en['hub.recovery.scope.authorization_note'], /any ready worktree/)
  assert.match(en['hub.recovery.boundary.unobserved_note'], /linked worktree/)
  assert.match(zh['hub.recovery.scope.selector_label'], /范围/)
})

test('worktree selector accepts exact runtime ids and rejects paths, whitespace, empty-ish and overlong input', () => {
  assert.deepEqual(hub.normalizeWorktreeSelector(''), { ok: true, value: null })
  assert.deepEqual(hub.normalizeWorktreeSelector('   '), { ok: true, value: null })
  assert.deepEqual(hub.normalizeWorktreeSelector('  ' + WT + '  '), { ok: true, value: WT })
  for (const bad of ['../' + WT, WT + '/x', 'E:\\work\\wt', 'wt-backend-0123456789AB', 'wt-backend-0123456789a', 'wt-backend-0123456789abc', 'wt-UP-0123456789ab', 'wt-back- end-0123456789ab', 'not-a-worktree', WT + 'x'.repeat(130), 'wt-../-0123456789ab']) assert.deepEqual(hub.normalizeWorktreeSelector(bad), { ok: false }, bad)
})

test('integration queue GET is read-only, encoded and strictly parsed', async () => {
  const fetch = recorder(response({ enabled: true, generatedAtMs: 99, items: [item()] }))
  const out = await hub.fetchIntegrationQueue(scope, fetch)
  assert.equal(fetch.calls.length, 1)
  assert.equal(fetch.calls[0].url, '/plugins/dsh-agent-teams/integration-queue?sessionId=sess_owner&teamId=team_demo')
  assert.equal(fetch.calls[0].init.method, 'GET')
  assert.equal(fetch.calls[0].body, undefined)
  assert.equal(out.enabled, true)
  assert.equal(out.items[0].status, 'proof_ready')
  assert.equal(out.items[0].proof.targetCommit, HEAD)
  await assert.rejects(hub.fetchIntegrationQueue(scope, recorder(response({ enabled: true, items: 'nope' }))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.fetchIntegrationQueue(scope, recorder(response({ enabled: true, generatedAtMs: 1, items: [{ id: 'int_bad' }] }))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.fetchIntegrationQueue(scope, recorder(response({ error: 'Owner authentication is required', code: 'unauthorized' }, 401))), (e) => e instanceof hub.HubRequestError && e.status === 401 && e.code === 'unauthorized' && hub.hubErrorCategory(e) === 'aborted')
})

test('integration item actions use the exact prepare_proof action and never invent auto-approval', async () => {
  for (const action of ['get', 'refresh', 'withdraw', 'prepare_proof']) {
    const fetch = recorder(response(item(action === 'prepare_proof' ? { status: 'proof_ready' } : {})))
    const out = await hub.integrationItemAction(scope, action, 'int_1', fetch)
    assert.deepEqual(fetch.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action, itemId: 'int_1' })
    assert.equal(fetch.calls[0].init.method, 'POST')
    assert.equal(out.id, 'int_1')
  }
  assert.match(hubSource, /prepare_proof/)
  assert.ok(!hubSource.includes('prepare_integration'))
  const enq = recorder(response(item({ status: 'queued' })))
  await hub.enqueueIntegration(scope, { worktreeId: WT, title: 'New work', taskId: 't9' }, enq)
  assert.deepEqual(enq.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'enqueue', worktreeId: WT, title: 'New work', taskId: 't9' })
  const enqNoTask = recorder(response(item({ status: 'queued' })))
  await hub.enqueueIntegration(scope, { worktreeId: WT, title: 'New work', taskId: '' }, enqNoTask)
  assert.ok(!Object.hasOwn(enqNoTask.calls[0].body, 'taskId'))
})

test('diff preview and draft copy are parsed without creating remote resources', async () => {
  const diff = { itemId: 'int_1', agentId: 'backend-dev', baseCommit: BASE, headCommit: HEAD, revision: 3, diff: 'diff --git a/src/app.txt b/src/app.txt\n+token=[redacted]', digest: 'sha256:abc', files: changedFiles }
  const f1 = recorder(response(diff))
  assert.equal((await hub.fetchIntegrationDiff(scope, 'int_1', f1)).digest, 'sha256:abc')
  assert.deepEqual(f1.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'diff', itemId: 'int_1' })
  const draft = { title: 'PR copy', body: 'Draft body only', baseBranch: 'main', headBranch: 'at/backend-dev', itemId: 'int_1', agentId: 'backend-dev', revision: 3, baseCommit: BASE, headCommit: HEAD, diffDigest: 'sha256:abc', taskIds: ['t9'], taskLinks: [], testSummary: { status: 'not_run', checks: [] }, files: changedFiles, generatedAt: '2026-12-31T12:30:00.000Z', networkCreated: false }
  const f2 = recorder(response(draft))
  assert.equal((await hub.fetchIntegrationDraft(scope, 'int_1', f2)).networkCreated, false)
  assert.deepEqual(f2.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'draft', itemId: 'int_1' })
  // A response that does not explicitly declare networkCreated:false is not trusted as a local-only draft.
  await assert.rejects(hub.fetchIntegrationDraft(scope, 'int_1', recorder(response({ ...draft, networkCreated: true }))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.fetchIntegrationDraft(scope, 'int_1', recorder(response({ ...draft, networkCreated: undefined }))), (e) => e.code === 'invalid_response')
  assert.match(hubSource, /clipboard|writeText/)
  assert.match(hubSource, /URL\.createObjectURL|Blob/)
})

test('approval is bound to the displayed revision/head/base/target and never sends an approver', async () => {
  const ready = item()
  assert.deepEqual(hub.approvalBinding(ready), { itemId: 'int_1', expectedRevision: 3, expectedHead: HEAD, expectedBase: BASE, expectedTargetCommit: HEAD })
  for (const blocked of [item({ status: 'queued' }), item({ status: 'conflicted', proof: proof({ status: 'conflict', conflicts: ['src/app.txt'] }) }), item({ status: 'checks_failed', proof: proof({ status: 'checks_failed' }) }), item({ status: 'proof_ready', proof: proof({ strategy: 'up_to_date', candidateCommit: undefined }) }), item({ approval: approval() }), item({ status: 'approved', approval: approval() })]) {
    if (blocked.proof?.status === 'clean' && blocked.status === 'proof_ready' && blocked.approval === undefined) {
      // up_to_date without candidate commit is still pinned to the displayed proof fields.
      assert.deepEqual(hub.approvalBinding(blocked), { itemId: 'int_1', expectedRevision: 3, expectedHead: HEAD, expectedBase: BASE, expectedTargetCommit: HEAD })
    } else assert.equal(hub.approvalBinding(blocked), null, blocked.status)
  }
  assert.equal(hub.approvalBinding(item({ status: 'conflicted', proof: proof({ status: 'conflict', conflicts: ['src/app.txt'] }) })), null)
  assert.equal(hub.approvalBinding(item({ status: 'checks_failed', proof: proof({ status: 'checks_failed' }) })), null)
  const payload = hub.approvalPayload(scope, { itemId: 'int_1', expectedRevision: 3, expectedHead: HEAD, expectedBase: BASE, expectedTargetCommit: HEAD, ttlMs: 60000, note: '  reviewed diff  ' })
  assert.deepEqual(payload, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'approve', itemId: 'int_1', expectedRevision: 3, expectedHead: HEAD, expectedBase: BASE, expectedTargetCommit: HEAD, ttlMs: 60000, note: 'reviewed diff' })
  assert.ok(!Object.hasOwn(payload, 'approver'))
  const noNote = hub.approvalPayload(scope, { itemId: 'int_1', expectedRevision: 3, expectedHead: HEAD, expectedBase: BASE, expectedTargetCommit: HEAD, note: '   ' })
  assert.ok(!Object.hasOwn(noNote, 'note') && !Object.hasOwn(noNote, 'ttlMs'))
  const fetch = recorder(response(approval()))
  assert.equal((await hub.approveIntegration(scope, hub.approvalBinding(ready), fetch)).approvalId, 'apr_1')
  assert.deepEqual(fetch.calls[0].body, { ...payload, note: undefined, ttlMs: undefined, ...{} } && { sessionId: scope.sessionId, teamId: scope.teamId, action: 'approve', itemId: 'int_1', expectedRevision: 3, expectedHead: HEAD, expectedBase: BASE, expectedTargetCommit: HEAD })
  await assert.rejects(hub.approveIntegration(scope, hub.approvalBinding(ready), recorder(response({ ...approval(), approvalId: 42 }))), (e) => e.code === 'invalid_response')
})

test('integrate sends the exact fresh approval id and requires an integrated record', async () => {
  const integrated = item({ status: 'integrated', approval: approval(), integration: { approvalId: 'apr_1', integratedAt: '2026-12-31T12:10:00.000Z', targetBranch: 'main', targetRef: 'refs/heads/main', previousTargetCommit: BASE, newTargetCommit: '5555555555555555555555555555555555555555', reviewedHead: HEAD, candidateTree: proof().candidateTree, strategy: 'fast_forward_rebased' } })
  const fetch = recorder(response(integrated))
  const out = await hub.integrateApproved(scope, 'int_1', 'apr_1', fetch)
  assert.deepEqual(fetch.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'integrate', itemId: 'int_1', approvalId: 'apr_1' })
  assert.equal(out.integration.newTargetCommit, integrated.integration.newTargetCommit)
  await assert.rejects(hub.integrateApproved(scope, 'int_1', 'apr_1', recorder(response(item({ status: 'approved' })))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.integrateApproved(scope, 'int_1', 'apr_1', recorder(response({ error: 'Approval is stale', code: 'approval_stale' }, 409))), (e) => e.code === 'approval_stale' && e.status === 409)
})

test('insights reads current/stored without writing, and snapshot is an explicit POST only', async () => {
  const f1 = recorder(response({ schema: 'agent-teams-insights-response', version: 1, generatedAtMs: 5000, teamId: scope.teamId, archived: false, readOnly: true, advisoryOnly: true, report: report(), evidence }))
  const cur = await hub.fetchInsights(scope, {}, f1)
  assert.equal(f1.calls[0].url, '/plugins/dsh-agent-teams/insights?sessionId=sess_owner&teamId=team_demo&view=current')
  assert.equal(f1.calls[0].init.method, 'GET')
  assert.equal(cur.kind, 'current')
  assert.equal(cur.report.summary.completionRate, 0.75)
  const f2 = recorder(response({ schema: 'agent-teams-insights-stored', version: 1, teamId: scope.teamId, archived: false, readOnly: true, advisoryOnly: true, record: { schema: 'agent-teams-insights', version: 1, revision: 7, savedAtMs: 6000, digest: { algorithm: 'sha256', value: OK }, report: report() } }))
  const stored = await hub.fetchInsights(scope, { view: 'stored' }, f2)
  assert.equal(f2.calls[0].url, '/plugins/dsh-agent-teams/insights?sessionId=sess_owner&teamId=team_demo&view=stored')
  assert.equal(stored.kind, 'stored'); assert.equal(stored.revision, 7); assert.equal(stored.digest.algorithm, 'sha256')
  const f3 = recorder(response({ error: 'No stored snapshot exists', code: 'insights_not_saved' }, 404))
  await assert.rejects(hub.fetchInsights(scope, { view: 'stored' }, f3), (e) => e.code === 'insights_not_saved' && e.status === 404)
  const f4 = recorder(response({ schema: 'agent-teams-insights-response', generatedAtMs: 5000, archived: false, report: report({ advisoryOnly: false }), evidence }))
  await assert.rejects(hub.fetchInsights(scope, { minSamples: 5 }, f4), (e) => e.code === 'invalid_response')
  assert.ok(f4.calls[0].url.endsWith('&minSamples=5'))
  await hub.fetchInsights(scope, { minSamples: 0 }, recorder(response({ schema: 'agent-teams-insights-response', generatedAtMs: 5000, report: report(), evidence })))
  const f5 = recorder(response({ schema: 'agent-teams-insights-response', generatedAtMs: 5000, teamId: scope.teamId, archived: false, readOnly: true, advisoryOnly: true, report: report(), evidence }))
  await hub.fetchInsights(scope, { minSamples: -3 }, f5)
  assert.ok(!f5.calls[0].url.includes('minSamples'))
  const receipt = { ok: true, schema: 'agent-teams-insights-snapshot', version: 1, teamId: scope.teamId, archived: false, readOnlySource: true, advisoryOnly: true, revision: 8, savedAtMs: 7000, digest: { algorithm: 'sha256', value: OK }, bytes: 1234, evidence }
  const f6 = recorder(response(receipt))
  assert.equal((await hub.snapshotInsights(scope, 5, f6)).revision, 8)
  assert.equal(f6.calls[0].init.method, 'POST')
  assert.deepEqual(f6.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'snapshot', minSamples: 5 })
  await hub.snapshotInsights(scope, undefined, recorder(response(receipt)))
  await assert.rejects(hub.snapshotInsights(scope, undefined, recorder(response({ ...receipt, ok: false }))), (e) => e.code === 'invalid_response')
  assert.ok(!hubSource.includes("action: 'apply'"))
})

test('estimate formatting never renders a suppressed rate as zero and never claims billed cost', () => {
  assert.equal(hub.formatRate(null), '—'); assert.equal(hub.formatRate(undefined), '—'); assert.equal(hub.formatRate(Number.NaN), '—')
  assert.equal(hub.formatRate(0), '0%'); assert.equal(hub.formatRate(0.6667), '66.7%'); assert.equal(hub.formatRate(1), '100%')
  assert.equal(hub.formatUsd({ valueUsd: null, exactUsd: null, isBilled: false }), '—')
  assert.equal(hub.formatUsd({ valueUsd: 0.0123456, exactUsd: null, isBilled: false }), '$0.0123')
  assert.equal(hub.formatUsd({ valueUsd: 0.0123456, exactUsd: '0.0123456789', isBilled: false }), '$0.0123456789')
  assert.equal(cost.isBilled, false); assert.equal(cost.lowerBound, true); assert.ok(cost.incompleteReasons.includes('unpriced_tokens'))
  for (const key of ['hub.insights.cost.estimate', 'hub.insights.cost.lower_bound', 'hub.insights.cost.incomplete', 'hub.insights.cost.reason.estimated_usage', 'hub.insights.cost.reason.unpriced_tokens', 'hub.insights.cost.reason.no_explicit_rates']) assert.ok(en[key] && zh[key], key)
})

test('audit verification is metadata-only GET and parses tamper issues without needing record bodies', async () => {
  const env = { schema: 'agent-teams-security-audit-verification', version: 1, generatedAtMs: 8000, ok: false, status: 'tampered', algorithm: 'sha256', verification: { ok: false, status: 'tampered', algorithm: 'sha256', segments: 2, records: 21, chained: 20, unchained: 1, issues: [{ code: 'hash_mismatch', severity: 'tamper', segment: 'main', line: 17, seq: 16, detail: 'hash at line 17 does not match contents token=[redacted]' }] } }
  const fetch = recorder(response(env))
  const out = await hub.fetchAuditVerification(scope, fetch)
  assert.equal(fetch.calls[0].url, '/plugins/dsh-agent-teams/security/audit/verify?sessionId=sess_owner&teamId=team_demo')
  assert.equal(fetch.calls[0].init.method, 'GET')
  assert.equal(out.ok, false); assert.equal(out.status, 'tampered'); assert.equal(out.verification.issues[0].severity, 'tamper')
  assert.ok(!Object.hasOwn(env, 'records')); assert.ok(!Object.hasOwn(out.verification, 'recordsBody'))
  const intact = await hub.fetchAuditVerification(scope, recorder(response({ ...env, ok: true, status: 'intact', verification: { ...env.verification, ok: true, status: 'intact', issues: [] } })))
  assert.equal(intact.ok, true); assert.equal(intact.verification.issues.length, 0)
  await assert.rejects(hub.fetchAuditVerification(scope, recorder(response({ ...env, verification: { ...env.verification, issues: 'bad' } }))), (e) => e.code === 'invalid_response')
  assert.match(en['hub.audit.limit_evident'], /do not prevent changes to local files/); assert.match(zh['hub.audit.limit_evident'], /不会阻止/); assert.match(hubSource, /data-hub-audit|AuditBody/); assert.match(hubSource, /severity === 'tamper'|kind === 'tamper'|tone.*error/)
})

test('recovery GET selects primary by omission or exactly one bound worktree, and rejects a mismatched response scope', async () => {
  const fp = recorder(response(snapshot()))
  const primary = await hub.fetchRecoverySnapshot(scope, fp)
  assert.equal(fp.calls[0].url, '/plugins/dsh-agent-teams/recovery?sessionId=sess_owner&teamId=team_demo')
  assert.ok(!fp.calls[0].url.includes('worktreeId'))
  assert.equal(fp.calls[0].init.method, 'GET'); assert.equal(primary.scope.kind, 'primary'); assert.equal(primary.scope.worktreeId, null)
  const fw = recorder(response(snapshot({ scope: { kind: 'worktree', worktreeId: WT, root: 'E:\\work\\trees\\' + WT } })))
  const wt = await hub.fetchRecoverySnapshot({ ...scope, worktreeId: WT }, fw)
  assert.equal(fw.calls[0].url, '/plugins/dsh-agent-teams/recovery?sessionId=sess_owner&teamId=team_demo&worktreeId=' + WT)
  assert.equal(wt.scope.kind, 'worktree'); assert.equal(wt.scope.worktreeId, WT)
  // A primary response cannot be shown or acted upon as the requested worktree snapshot.
  await assert.rejects(hub.fetchRecoverySnapshot({ ...scope, worktreeId: WT }, recorder(response(snapshot()))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.fetchRecoverySnapshot(scope, recorder(response(snapshot({ scope: { kind: 'worktree', worktreeId: WT } })))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.fetchRecoverySnapshot({ ...scope, worktreeId: WT }, recorder(response(snapshot({ scope: { kind: 'worktree', worktreeId: 'wt-other-0123456789ab' } })))), (e) => e.code === 'invalid_response')
  await assert.rejects(hub.fetchRecoverySnapshot(scope, recorder(response(snapshot({ teamId: 'team_other' })))), (e) => e.code === 'invalid_response')
  const ghost = await hub.fetchRecoverySnapshot({ ...scope, worktreeId: 'wt-ghost-0123456789ab' }, recorder(response({ error: 'durable worktree record wt-ghost-0123456789ab was not found', code: 'worktree_not_found' }, 404))).catch((e) => e)
  assert.equal(ghost.code, 'worktree_not_found'); assert.equal(ghost.status, 404); assert.equal(ghost.raw.error.includes('wt-ghost'), true)
})

test('rollback is explicit, targets exactly the selected journal, and parses 409 structured refusal as an outcome', async () => {
  const ok = { schema: 'agent-teams-recovery-rollback-result', version: 1, generatedAt: 9000, ok: true, status: 'completed', force: false, results: [{ receiptId: 'sfr_1', status: 'restored', changed: true }], boundary, scope: { kind: 'primary', worktreeId: null } }
  const fp = recorder(response(ok))
  const primary = await hub.rollbackReceipts(scope, ['sfr_1'], false, fp)
  assert.equal(fp.calls[0].url, '/plugins/dsh-agent-teams/recovery')
  assert.deepEqual(fp.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, action: 'rollback', confirm: 'ROLLBACK_FILE_EFFECTS', receiptIds: ['sfr_1'], force: false })
  assert.ok(!Object.hasOwn(fp.calls[0].body, 'worktreeId'))
  assert.equal(primary.httpStatus, 200); assert.equal(primary.result.status, 'completed')
  const reflex = recorder(response({ error: 'forged', code: 'x' }, 500))
  await assert.rejects(hub.rollbackReceipts(scope, ['sfr_1'], false, reflex), (e) => e.status === 500)
  assert.ok(!hub.rollbackReceipts.toString().includes('fetch('), 'rollback only through injected fetch')
  const wrefused = { schema: 'agent-teams-recovery-rollback-result', version: 1, generatedAt: 9000, ok: false, status: 'refused', code: 'post_image_drift', error: 'current file differs [redacted]', force: true, results: [{ receiptId: 'sfr_1', status: 'refused', changed: false, code: 'post_image_drift', message: 'write refused' }], boundary, scope: { kind: 'worktree', worktreeId: WT } }
  const fw = recorder(response(wrefused, 409))
  const rolled = await hub.rollbackReceipts({ ...scope, worktreeId: WT }, ['sfr_1'], true, fw)
  assert.deepEqual(fw.calls[0].body, { sessionId: scope.sessionId, teamId: scope.teamId, worktreeId: WT, action: 'rollback', confirm: 'ROLLBACK_FILE_EFFECTS', receiptIds: ['sfr_1'], force: true })
  assert.equal(rolled.httpStatus, 409); assert.equal(rolled.result.ok, false); assert.equal(rolled.result.status, 'refused'); assert.equal(rolled.result.code, 'post_image_drift'); assert.equal(rolled.result.results[0].changed, false)
  // An aggregate not_found result is surfaced as a structured refusal status, never completed; plain errors remain request errors.
  const missing = await hub.rollbackReceipts(scope, ['sfr_missing'], true, recorder(response({ schema: 'agent-teams-recovery-rollback-result', version: 1, generatedAt: 9000, ok: false, status: 'not_found', force: true, results: [], boundary }, 404)))
  assert.equal(missing.httpStatus, 404); assert.equal(missing.result.ok, false); assert.equal(missing.result.status, 'not_found'); assert.equal(missing.result.results.length, 0)
  const plain = await hub.rollbackReceipts({ ...scope, worktreeId: WT }, ['sfr_1'], false, recorder(response({ error: 'worktree not active', code: 'worktree_not_active' }, 409))).catch((e) => e)
  assert.equal(plain.code, 'worktree_not_active'); assert.equal(plain.status, 409)
  await assert.rejects(hub.rollbackReceipts(scope, ['sfr_1'], false, recorder(response({ error: 'confirm', code: 'confirmation_required' }, 400))), (e) => e.code === 'confirmation_required')
  await assert.rejects(hub.rollbackReceipts(scope, ['sfr_1'], false, recorder(response({ error: 'not reversible', code: 'effect_not_reversible' }, 422))), (e) => e.code === 'effect_not_reversible')
})

test('receipt state helpers allow only restorable non-terminal receipts and distinguish observed/declared baselines', () => {
  assert.equal(hub.selectableReceipt(receipt()), true)
  assert.equal(hub.selectableReceipt(receipt({ status: 'unknown', restoreAvailable: true, requiresForce: true })), true)
  assert.equal(hub.selectableReceipt(receipt({ status: 'pending', restoreAvailable: true })), false)
  assert.equal(hub.selectableReceipt(receipt({ status: 'rolled_back', restoreAvailable: true })), false)
  assert.equal(hub.selectableReceipt(receipt({ restoreAvailable: false })), false)
  assert.equal(hub.receiptBaseline(receipt()), 'observed')
  assert.equal(hub.receiptBaseline(receipt({ postImage: undefined, expectedPostImage: undefined })), 'none')
  assert.equal(hub.receiptBaseline(receipt({ postImage: undefined, expectedPostImage: { exists: true, sha256: OK, size: 14 } })), 'declared')
  assert.equal(hub.receiptBaseline(receipt({ postImage: { exists: false } })), 'observed')
  assert.equal(hub.receiptImageLabel({ exists: false }), 'absent')
  assert.match(hub.receiptImageLabel(receipt().preImage), /12 B · abcdef012345/)
  assert.equal(hub.receiptImageLabel(undefined), '—')
})

test('transport failures distinguish cancellation/network and preserve normalized server codes', async () => {
  const abort = async () => { const error = new Error('cancelled'); error.name = 'AbortError'; throw error }
  await assert.rejects(hub.fetchIntegrationQueue(scope, abort), (e) => e.code === 'aborted' && hub.hubErrorCategory(e) === 'aborted')
  const down = async () => { throw new TypeError('fetch failed') }
  const err = await hub.fetchIntegrationQueue(scope, down).catch((e) => e)
  assert.equal(err.code, 'network_error'); assert.equal(hub.hubErrorCategory(err), 'network'); assert.equal(err.status, 0)
  for (const [status, code, category] of [[401, 'unauthorized', 'aborted'], [403, 'forbidden', 'forbidden'], [409, 'revision_conflict', 'conflict'], [404, 'not_found', 'not_found'], [400, 'invalid_request', 'invalid'], [422, 'effect_not_reversible', 'invalid'], [429, 'rate_limited', 'unavailable'], [503, 'insights_lock_timeout', 'unavailable'], [500, 'internal_error', 'unavailable']]) {
    const e = await hub.fetchIntegrationQueue(scope, recorder(response({ error: 'synthetic', code }, status))).catch((x) => x)
    assert.equal(e.code, code); assert.equal(e.status, status); assert.equal(hub.hubErrorCategory(e), category)
  }
  const weird = await hub.fetchIntegrationQueue(scope, recorder(response({ error: 'synthetic', code: 'Not Safe!' }, 409))).catch((e) => e)
  assert.equal(weird.code, 'conflict')
  const badJson = await hub.fetchIntegrationQueue(scope, recorder({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad') } })).catch((e) => e)
  assert.equal(badJson.code, 'invalid_response')
})

test('OperationsHubPanel is absent inactive, performs no render-time fetch, and localizes all loading sections', () => {
  let calls = 0
  const fetchImpl = async () => { calls++; throw new Error('must not fetch during SSR') }
  assert.equal(renderToStaticMarkup(React.createElement(OperationsHubPanel, { ...scope, active: false, t, fetchImpl })), '')
  assert.equal(calls, 0)
  const enHtml = renderToStaticMarkup(React.createElement(OperationsHubPanel, { ...scope, active: true, t, fetchImpl }))
  assert.equal(calls, 0)
  assert.match(enHtml, /data-operations-hub="true"/); assert.match(enHtml, /data-hub-scope="team_demo"/)
  assert.match(enHtml, /role="status"/); assert.match(enHtml, /data-hub-section="recovery"/)
  assert.ok(enHtml.includes(t('hub.loading', { section: t('hub.queue.name') })))
  assert.ok(enHtml.includes(t('hub.loading', { section: t('hub.insights.name') })))
  assert.ok(enHtml.includes(t('hub.loading', { section: t('hub.audit.name') })))
  assert.ok(enHtml.includes(t('hub.loading', { section: t('hub.recovery.name') })))
  assert.ok(enHtml.includes(t('hub.recovery.manual_only')))
  assert.ok(enHtml.includes(t('hub.recovery.scope.selector_label')))
  assert.ok(enHtml.includes(t('hub.recovery.scope.authorization_note')))
  assert.match(enHtml, /data-hub-worktree-input="true"/); assert.match(enHtml, /data-hub-active-scope="primary"/)
  const zhHtml = renderToStaticMarkup(React.createElement(OperationsHubPanel, { ...scope, active: true, t: tz, fetchImpl }))
  assert.ok(zhHtml.includes(tz('hub.recovery.scope.authorization_note')))
  assert.ok(zhHtml.includes(tz('hub.loading', { section: tz('hub.insights.name') })))
  assert.ok(!zhHtml.includes(t('hub.recovery.scope.selector_label')), 'ZH must not fall back to English chrome')
})

test('ActivityPanel mounts the hub with the live owner context and preserves legacy operations', () => {
  assert.match(activitySource, /import \{ OperationsHubPanel \} from '\.\/OperationsHub\.tsx'/)
  assert.match(activitySource, /<OperationsHubPanel[^>]*teamId=\{team\.teamId\}[^>]*sessionId=\{team\.captainSessionId\}[^>]*active=\{!historic && !readOnly\}[^>]*t=\{t\}[^>]*\/>/)
  assert.match(activitySource, /<ObservabilityPanel/); assert.match(activitySource, /<ControlCenterPanel/)
  assert.ok(!activitySource.includes('<OperationsHubPanel teamId={member.id}'))
})

test('source keeps recovery rollback behind explicit confirmation and force acknowledgement', () => {
  assert.match(hubSource, /disabled=\{busy \|\| selected\.length === 0 \|\| \(needsForce && !forceAck\)\}/)
  assert.match(hubSource, /if \(selected\.length === 0 \|\| \(needsForce && !forceAck\) \|\| busy\) return/)
  assert.match(hubSource, /type="checkbox" data-hub-force checked=\{forceAck\}/)
  assert.match(hubSource, /from '@deepseek-ai\/dsh-client-ui-primitives'/)
  assert.match(hubSource, /window\.confirm|navigator\.clipboard|createObjectURL/)
  assert.match(hubSource, /data-hub-scope-error/); assert.match(hubSource, /data-hub-dialog-scope/)
  assert.ok(!hubSource.includes('data-hub-action="rollback-auto"'))
  // Never render rollback checkboxes for receipts hidden by the server contract.
  assert.match(hubSource, /const selectable = receipts\.filter\(selectableReceipt\)/)
})

test('explicit reject is a guarded withdraw with honest copy, not automatic approval or denial audit', () => {
  // Opening only offers confirmation; nothing is sent until the separate explicit confirm handler runs.
  assert.match(hubSource, /data-hub-action="open-reject"[^>]*onClick=\{\(\) => \{[^}]*setRejectOpen\(true\) \}\}/)
  assert.match(hubSource, /if \(!rejectOpen \|\| busy !== null \|\| FINAL_QUEUE\.includes\(item\.status\)\) return/)
  assert.match(hubSource, /integrationItemAction\(scopeRef\.current, 'withdraw', item\.id, fetchRef\.current\)/)
  assert.match(hubSource, /updated\.id !== item\.id \|\| updated\.status !== 'withdrawn'/)
  assert.ok(hubSource.includes('data-hub-action="reject-confirm"') && hubSource.includes("disabled={busy !== null || FINAL_QUEUE.includes(item.status)}"))
  assert.ok(hubSource.includes('data-hub-action="reject-cancel"') && hubSource.includes("disabled={busy === 'withdraw'}"))
  assert.ok(!hubSource.includes("data-hub-action=\"approval-deny\""), 'must not invent a backend denial verdict')
  for (const dict of [en, zh]) {
    assert.match(dict['hub.queue.reject.description'], /withdraw|撤回/)
    assert.match(dict['hub.queue.reject.warning'], /audit|审计/)
    assert.match(dict['hub.queue.reject.failed'], /retry|重试/)
  }
  assert.notEqual(en['hub.queue.reject.title'], zh['hub.queue.reject.title'])
  assert.ok(!zh['hub.queue.reject.warning'].includes(en['hub.queue.reject.warning']))
})
