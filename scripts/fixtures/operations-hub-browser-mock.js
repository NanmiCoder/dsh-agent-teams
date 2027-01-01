/* SYNTHETIC in-memory fixture for operations-hub browser evidence. Not the real backend. No real Git, provider, host or filesystem is touched. */
(function () {
  'use strict'
  var NOW = Date.parse('2026-12-31T14:00:00.000Z')
  var ROOT = '/plugins/dsh-agent-teams'
  var h = function (ch, n) { return ch.repeat(n || 64) }
  var clone = function (v) { return JSON.parse(JSON.stringify(v)) }
  function abortError() { return new DOMException('Aborted', 'AbortError') }
  function reply(status, body) { return { ok: status >= 200 && status < 300, status: status, json: function () { return Promise.resolve(clone(body)) }, headers: { get: function () { return 'application/json' } } } }
  function fail(status, code, error) { return reply(status, { error: error || 'Synthetic failure', code: code }) }
  var stats = { gets: [], posts: [], aborted: 0, calls: [] }
  var config = { getDelayMs: 0, postDelayMs: 0, getFailures: [], postFailures: [], refuseOnceIds: [] }
  var INSIGHTS_HASH = 'd3' + h('c', 62)
  var BOUNDARY = { trackedSurfaces: ['filesystem'], nonReversibleSurfaces: ['shell', 'network', 'mcp'], statement: 'This journal tracks only managed filesystem effects in this scope. It does not undo shell commands, network effects, MCP calls or Git history.' }
  var CLASSIFICATIONS = [
    { surface: 'filesystem', tracked: true, reversible: true, rollbackAvailable: true, evidence: 'pre-image-journal', reason: 'Managed write, edit and apply_patch targets with captured pre-images.' },
    { surface: 'shell', tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none', reason: 'Arbitrary shell commands are not reversed by restoring files.' },
    { surface: 'network', tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none', reason: 'Remote requests and their side effects are outside this journal.' },
    { surface: 'mcp', tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none', reason: 'External MCP tool effects are not tracked as file receipts.' },
    { surface: 'scheduler', tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none', reason: 'Unknown surfaces are shown as untracked and cannot be rolled back.' }
  ]
  function image(ch, exists, size) { return exists === false ? { exists: false } : { exists: true, sha256: h(ch, 64), size: size } }
  function receipt(id, op, target, status, pre, post, expected, extra) {
    var r = { id: id, operation: op, target: target, status: status, preImage: pre, preparedAt: NOW - 900000, updatedAt: NOW - 400000, restoreCount: 0, restoreAvailable: status === 'committed' || status === 'unknown', requiresForce: false }
    if (post !== undefined) r.postImage = post
    if (expected !== undefined) r.expectedPostImage = expected
    return Object.assign(r, extra || {})
  }
  function seed() {
    var targetCommit = h('1')
    var pHead = h('b')
    var proofClean = { status: 'clean', targetBranch: 'main', targetCommit: targetCommit, reviewedHead: pHead, baseCommit: h('a'), revision: 5, diffDigest: h('c'), candidateCommit: h('2'), candidateTree: h('3'), candidateParent: h('a'), strategy: 'rebased', conflicts: [], checks: [
      { name: 'unit tests', command: 'pnpm', args: ['test:unit'], status: 'passed', exitCode: 0, durationMs: 1820, output: 'PASS budget guard\n42 tests passed', outputTruncated: false },
      { name: 'typecheck', command: 'pnpm', args: ['typecheck'], status: 'passed', exitCode: 0, durationMs: 940, output: 'tsc exit 0', outputTruncated: false }
    ], preparedAt: new Date(NOW - 120000).toISOString(), durationMs: 2760 }
    var pending = { version: 1, id: 'iq_pending', sequence: 1, agentId: 'backend-dev', worktreeId: 'wt-backend-0123456789ab', worktreeBranch: 'agent/backend/budget-guard', taskId: 't8', title: 'Budget guard implementation', baseCommit: h('a'), headCommit: pHead, revision: 4, diffDigest: h('c'), changedFiles: [{ status: 'M', path: 'src/client/BudgetGuard.tsx' }, { status: 'A', path: 'src/client/budget-guard.test.ts' }], status: 'queued', createdAt: NOW - 1800000, updatedAt: NOW - 240000 }
    var conflict = { version: 1, id: 'iq_conflict', sequence: 2, agentId: 'reviewer', worktreeId: 'wt-reviewer-abcdef123456', worktreeBranch: 'agent/reviewer/cost-dashboard', taskId: 't10', title: 'Cost dashboard visual refresh', baseCommit: h('e'), headCommit: h('f'), revision: 6, diffDigest: h('9'), changedFiles: [{ status: 'M', path: 'src/client/OperationsHub.tsx' }, { status: 'M', path: 'src/client/OperationsHub.module.css' }], status: 'conflicted', createdAt: NOW - 1500000, updatedAt: NOW - 180000, lastError: 'Rebase stopped on overlapping edits in two files.', proof: { status: 'conflict', targetBranch: 'main', targetCommit: targetCommit, reviewedHead: h('f'), baseCommit: h('e'), revision: 6, diffDigest: h('9'), conflicts: ['src/client/OperationsHub.tsx', 'src/client/OperationsHub.module.css'], checks: [], preparedAt: new Date(NOW - 180000).toISOString(), durationMs: 3920 } }
    var failedProof = { status: 'checks_failed', targetBranch: 'main', targetCommit: targetCommit, reviewedHead: h('d'), baseCommit: h('7'), revision: 3, diffDigest: h('8'), strategy: 'up_to_date', conflicts: [], checks: [{ name: 'docs links', command: 'pnpm', args: ['check:docs'], status: 'failed', exitCode: 1, durationMs: 950, output: 'FAIL docs/operator-guide.md: missing target\nprovider diagnostic authorization: Bearer synthetic-check-output-secret-0007', outputTruncated: true }], preparedAt: new Date(NOW - 210000).toISOString(), durationMs: 1040 }
    var checks = { version: 1, id: 'iq_checks', sequence: 3, agentId: 'docs-writer', worktreeId: 'wt-docs-abcdef123456', worktreeBranch: 'agent/docs/operator-guide', taskId: 't10', title: 'Operator documentation screenshots', baseCommit: h('7'), headCommit: h('d'), revision: 3, diffDigest: h('8'), changedFiles: [{ status: 'M', path: 'docs/operator-guide.md' }, { status: 'A', path: 'docs/operator-guide.zh.md' }], status: 'checks_failed', proof: failedProof, createdAt: NOW - 1200000, updatedAt: NOW - 210000, lastError: 'One required proof check failed.' }
    var rejectable = { version: 1, id: 'iq_reject', sequence: 4, agentId: 'docs-writer', worktreeId: 'wt-release-abcdef123456', worktreeBranch: 'agent/docs/release-notes', taskId: 't10', title: 'Release notes draft', baseCommit: h('7'), headCommit: h('d'), revision: 2, diffDigest: h('8'), changedFiles: [{ status: 'A', path: 'docs/release-notes.md' }], status: 'proof_ready', proof: { status: 'clean', targetBranch: 'main', targetCommit: h('1'), reviewedHead: h('d'), baseCommit: h('7'), revision: 2, diffDigest: h('8'), candidateCommit: h('2'), candidateTree: h('3'), candidateParent: h('7'), strategy: 'rebased', conflicts: [], checks: [], preparedAt: new Date(NOW - 90000).toISOString(), durationMs: 320 }, createdAt: NOW - 1500000, updatedAt: NOW - 90000 }
    var auditIntact = { schema: 'agent-teams-security-audit-verification', version: 1, generatedAtMs: NOW, ok: true, status: 'intact', algorithm: 'sha256', verification: { ok: true, status: 'intact', algorithm: 'sha256', segments: 2, records: 48, chained: 48, unchained: 0, issues: [], head: { seq: 48, hash: h('a'), count: 48 }, anchorHead: { seq: 48, hash: h('a'), count: 48 }, note: 'Metadata-only verification. No record bodies were returned.' } }
    var primaryRecovery = { schema: 'agent-teams-recovery-snapshot', version: 1, generatedAt: NOW, teamId: 'team_demo', scope: { kind: 'primary', worktreeId: null, root: 'E:\\synthetic\\release-workspace' }, journal: { status: 'valid', generation: 7, revisionDigest: h('e'), receiptCount: 4, pendingReceiptIds: ['rcpt_pending'] },
      receipts: [
        receipt('rcpt_modify', 'modify', 'src/client/OperationsHub.tsx', 'committed', image('a', true, 41200), image('b', true, 41980), undefined, { note: 'Managed edit captured before write. authorization: Bearer synthetic-recovery-note-secret-0001', committedAt: NOW - 500000, restoreCount: 0 }),
        receipt('rcpt_unknown', 'modify', 'src/client/OperationsHub.module.css', 'unknown', image('c', true, 23200), undefined, image('d', true, 23890), { requiresForce: true, unknownAt: NOW - 380000, unknownReason: 'Process exited before the post-write image could be observed. authorization: Bearer synthetic-unknown-secret-0002' }),
        receipt('rcpt_pending', 'create', 'docs/release-proof.md', 'pending', image('', false)),
        receipt('rcpt_rolled', 'delete', 'src/client/legacy-banner.css', 'rolled_back', image('e', true, 1800), image('', false), undefined, { rolledBackAt: NOW - 420000, restoreCount: 1 })
      ], unconfirmedReceiptIds: ['rcpt_unknown', 'rcpt_pending'], checkpoint: { status: 'valid', generation: 7, createdAt: NOW - 300000, reason: 'Synthetic team checkpoint metadata only.' }, gitCheckpoints: { status: 'valid', entries: [{ worktreeId: 'wt-backend-0123456789ab', commit: h('f'), committed: true, recordedAt: NOW - 250000 }] }, classifications: clone(CLASSIFICATIONS), boundary: clone(BOUNDARY), managedTools: ['write', 'edit', 'apply_patch'], hooksInstalled: true, note: 'Primary workspace journal only; sibling worktrees are never included.' }
    var worktreeRecovery = { schema: 'agent-teams-recovery-snapshot', version: 1, generatedAt: NOW, teamId: 'team_demo', scope: { kind: 'worktree', worktreeId: 'wt-backend-0123456789ab', root: 'E:\\synthetic\\worktrees\\wt-backend-0123456789ab' }, journal: { status: 'valid', generation: 3, revisionDigest: 'f1' + h('e', 62), receiptCount: 1, pendingReceiptIds: [] },
      receipts: [receipt('rcpt_wt_create', 'create', 'src/client/BudgetGuard.tsx', 'committed', image('', false), image('aa', true, 9200), undefined, { note: 'Linked worktree managed write captured by its own journal.' })], unconfirmedReceiptIds: [], checkpoint: { status: 'valid', generation: 3, createdAt: NOW - 260000, reason: 'Team checkpoint is annotation only.' }, gitCheckpoints: { status: 'valid', entries: [{ worktreeId: 'wt-backend-0123456789ab', commit: h('f'), committed: true, recordedAt: NOW - 250000 }] }, classifications: clone(CLASSIFICATIONS), boundary: clone(BOUNDARY), managedTools: ['write', 'edit', 'apply_patch'], hooksInstalled: true, note: 'Linked worktree journal only. Primary and sibling worktrees are isolated.' }
    return { runtime: { paused: false }, queue: [pending, conflict, checks, rejectable], audit: auditIntact, insightsMode: 'sample', stored: null, storedRecord: null, recovery: { primary: primaryRecovery, worktrees: { 'wt-backend-0123456789ab': worktreeRecovery } } }
  }
  var state = seed()
  function costBase() { return { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0.4125, exactUsd: null, ratesConfigured: true, complete: false, lowerBound: true, incompleteReasons: ['estimated_usage', 'unpriced_tokens'], unpricedTokens: 110000, pricedTokens: 810000, estimatedRequestCount: 2, actualRequestCount: 16 } }
  function tokensBase(cost) { return { requestCount: 18, totalTokens: 920000, unpricedTokens: 110000, pricedTokens: 810000, cost: cost || costBase() } }
  function outcomes() { return { completed: 5, failed: 2, cancelled: 0, incomplete: 1 } }
  function metrics(runs, outcomesObj, completionRate, taskCompletionRate, tokens, meets) { return { runs: runs, outcomes: outcomesObj, completionRate: completionRate, taskCompletionRate: taskCompletionRate, wallMs: { totalMs: 480000, meanMs: 60000, medianMs: 54000 }, retries: { traceRetryEvents: 3, snapshotRetrySignals: 2, observedRetrySignals: 5, retriesPerRun: 0.625 }, approvals: { approved: 4, denied: 1, expired: 1, pending: 0, other: 0 }, tokens: tokens } }
  function sampleReport() {
    var tokens = tokensBase()
    var full = Object.assign(metrics(8, outcomes(), 0.625, 0.75, tokens, true), { template: 'docs-first', meetsMinSamples: true, caveats: [] })
    var below = Object.assign(metrics(3, { completed: 1, failed: 1, cancelled: 0, incomplete: 1 }, null, null, { requestCount: 4, totalTokens: 180000, unpricedTokens: 180000, pricedTokens: 0, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null, ratesConfigured: false, complete: false, lowerBound: false, incompleteReasons: ['no_explicit_rates', 'unpriced_tokens'], unpricedTokens: 180000, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 4 } }), { template: 'fast-prototype', meetsMinSamples: false, caveats: ['Below the configured minimum sample size; rates are suppressed.'] })
    var roleFull = Object.assign(metrics(8, outcomes(), 0.625, 0.75, tokens, true), { role: 'backend-dev', meetsMinSamples: true, members: { observations: 12, idle: 3, working: 7, removed: 2 }, usageAttribution: { attributedRequests: 14, unattributedTeamRequests: 4 }, caveats: [] })
    var roleBelow = Object.assign(metrics(2, { completed: 1, failed: 1, cancelled: 0, incomplete: 0 }, null, null, tokensBase({ kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null, ratesConfigured: false, complete: false, lowerBound: false, incompleteReasons: ['no_explicit_rates', 'unpriced_tokens'], unpricedTokens: 110000, pricedTokens: 810000, estimatedRequestCount: 0, actualRequestCount: 2 })), { role: 'docs-writer', meetsMinSamples: false, members: { observations: 2, idle: 1, working: 1, removed: 0 }, usageAttribution: { attributedRequests: 1, unattributedTeamRequests: 17 }, caveats: ['Too few observations to compare this role.'] })
    var modelFull = Object.assign(metrics(6, outcomes(), 0.6667, 0.8, tokens, true), { model: 'openai / gpt-5.2', meetsMinSamples: true, caveats: [] })
    var modelBelow = Object.assign(metrics(2, { completed: 1, failed: 1, cancelled: 0, incomplete: 0 }, null, null, tokensBase({ kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null, ratesConfigured: false, complete: false, lowerBound: false, incompleteReasons: ['no_explicit_rates', 'unpriced_tokens'], unpricedTokens: 110000, pricedTokens: 810000, estimatedRequestCount: 0, actualRequestCount: 2 })), { model: 'google / gemini-2.5-pro', meetsMinSamples: false, caveats: ['Do not choose a model from this sample alone.'] })
    return { schema: 'agent-teams-insights', version: 1, generatedAtMs: NOW, readOnly: true, advisoryOnly: true, config: { minSamples: 5 },
      summary: { snapshotsSeen: 11, snapshotsIncluded: 8, runs: 8, completionRate: 0.625, taskCompletionRate: 0.75, tasks: { total: 24, completed: 18, failed: 3, cancelled: 1, open: 2 }, outcomes: outcomes(), wallMs: { totalMs: 480000, meanMs: 60000, medianMs: 54000 }, retries: { traceRetryEvents: 3, snapshotRetrySignals: 2, observedRetrySignals: 5, retriesPerRun: 0.625 }, approvals: { approved: 4, denied: 1, expired: 1, pending: 0, other: 0 }, tokens: tokens, evidence: { trace: { seen: 18, countedForIncludedRuns: 16, ignoredUnmatchedOrExcluded: 1, rejected: 0, runsWithoutTrace: 1 }, usage: { provided: true, requestsSeen: 18, requestsIncluded: 16, ignoredUnmatchedOrExcluded: 1, rejected: 0, duplicateRequests: 1, runsWithoutUsage: 2 } } },
      cohorts: { templates: [full, below], roles: [roleFull, roleBelow], models: [modelFull, modelBelow] }, runs: [], caveats: [{ code: 'small_sample', message: 'Only eight eligible runs were observed; treat comparisons as tentative.' }, { code: 'estimated_cost', message: 'Some usage is estimated and some tokens are unpriced.' }],
      recommendations: [
        { id: 'rec_model_review', kind: 'model_switch', priority: 'high', advisory: true, requiresReview: true, target: { dimension: 'model', label: 'release-proof tasks' }, summary: 'Review whether proof tasks routed to google / gemini-2.5-pro would complete more often with openai / gpt-5.2. This is an association in a small sample, not an instruction to switch.', evidence: { runs: 6, completionRate: 0.6667, other: { label: 'google / gemini-2.5-pro', runs: 2, completionRate: 0.5 }, retries: 0.625, deniedApprovals: 1 }, caveats: ['Observational cohorts were not randomized.', 'The comparison model has only two runs.'] },
        { id: 'rec_gate_review', kind: 'gate_review', priority: 'medium', advisory: true, requiresReview: true, target: { dimension: 'template', label: 'docs-first' }, summary: 'One approval request expired before a decision. Review the gate workflow with the team before changing staffing or templates.', evidence: { runs: 8, completionRate: 0.625, expiredApprovals: 1 }, caveats: ['Advisory only; nothing was applied.'] }
      ] }
  }
  function zeroReport() {
    var outcomesZero = { completed: 0, failed: 0, cancelled: 0, incomplete: 0 }
    var tokens = { requestCount: 0, totalTokens: 0, unpricedTokens: 0, pricedTokens: 0, cost: { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null, ratesConfigured: false, complete: false, lowerBound: false, incompleteReasons: ['no_explicit_rates'], unpricedTokens: 0, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 0 } }
    var base = metrics(0, outcomesZero, null, null, tokens, false)
    var templates = [Object.assign({}, clone(base), { template: 'docs-first', meetsMinSamples: false, caveats: ['No runs observed.'] })]
    return { schema: 'agent-teams-insights', version: 1, generatedAtMs: NOW + 5000, readOnly: true, advisoryOnly: true, config: { minSamples: 5 }, summary: { snapshotsSeen: 0, snapshotsIncluded: 0, runs: 0, completionRate: null, taskCompletionRate: null, tasks: { total: 0, completed: 0, failed: 0, cancelled: 0, open: 0 }, outcomes: outcomesZero, wallMs: { totalMs: 0, meanMs: null, medianMs: null }, retries: { traceRetryEvents: 0, snapshotRetrySignals: 0, observedRetrySignals: 0, retriesPerRun: null }, approvals: { approved: 0, denied: 0, expired: 0, pending: 0, other: 0 }, tokens: tokens, evidence: { trace: { seen: 0, countedForIncludedRuns: 0, ignoredUnmatchedOrExcluded: 0, rejected: 0, runsWithoutTrace: 0 }, usage: { provided: false, requestsSeen: 0, requestsIncluded: 0, ignoredUnmatchedOrExcluded: 0, rejected: 0, duplicateRequests: 0, runsWithoutUsage: 0 } } }, cohorts: { templates: templates, roles: [], models: [] }, runs: [], caveats: [{ code: 'no_runs', message: 'No eligible runs have been observed. This is not evidence of healthy performance.' }], recommendations: [] }
  }
  function evidence() { return { tracing: { enabled: true, recordsScanned: 64, recordsUsed: 16, truncated: false }, usage: { enabled: true, requestsUsed: 16, costNotice: 'provider cost telemetry authorization: Bearer synthetic-cost-note-secret-0003 (estimated usage only)' }, ratesConfigured: true } }
  function currentInsights() { return { schema: 'agent-teams-insights-response', version: 1, generatedAtMs: state.insightsMode === 'zero' ? NOW + 5000 : NOW, teamId: 'team_demo', archived: false, readOnly: true, advisoryOnly: true, report: state.insightsMode === 'zero' ? zeroReport() : sampleReport(), evidence: state.insightsMode === 'zero' ? { tracing: { enabled: false, recordsScanned: 0, recordsUsed: 0, truncated: false }, usage: { enabled: false, requestsUsed: 0, costNotice: null }, ratesConfigured: false } : evidence() } }
  function paused(ms, signal) {
    if (!(ms > 0)) return Promise.resolve()
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) { stats.aborted++; reject(abortError()); return }
      var timer = setTimeout(function () { if (signal) signal.removeEventListener('abort', onAbort); resolve() }, ms)
      function onAbort() { clearTimeout(timer); stats.aborted++; reject(abortError()) }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  function scopeParams(parsed, body) { return { sessionId: body ? body.sessionId : parsed.searchParams.get('sessionId'), teamId: body ? body.teamId : parsed.searchParams.get('teamId') } }
  function findItem(id) { return state.queue.find(function (item) { return item.id === id }) }
  function baseRecoveryResult(status, results, ok, force, extra) { return Object.assign({ schema: 'agent-teams-recovery-rollback-result', version: 1, generatedAt: Date.now(), ok: ok, status: status, force: force, results: results, boundary: clone((results.scopeBoundary || BOUNDARY)) }, extra || {}, { results: results }) }
  async function handlePost(parsed, body, init) {
    var path = parsed.pathname
    if (body.sessionId !== 'sess_demo' || body.teamId !== 'team_demo') return fail(404, 'team_not_found', 'The authorized team was not found.')
    if (path === ROOT + '/integration-queue') return integrationPost(body)
    if (path === ROOT + '/insights') return insightsPost(body)
    if (path === ROOT + '/recovery') return recoveryPost(body)
    return fail(404, 'not_found', 'Unknown synthetic action.')
  }
  async function integrationPost(body) {
    var action = body.action
    var item = findItem(body.itemId)
    if (!item) return fail(404, 'integration_item_not_found', 'The integration item was not found.')
    if (action === 'get' || action === 'refresh') return reply(200, item)
    if (action === 'prepare_proof') {
      if (item.id === 'iq_pending') {
        item.status = 'proof_ready'; item.revision += 1; item.updatedAt = Date.now(); delete item.lastError
        item.proof = { status: 'clean', targetBranch: 'main', targetCommit: h('1'), reviewedHead: item.headCommit, baseCommit: item.baseCommit, revision: item.revision, diffDigest: item.diffDigest, candidateCommit: h('2'), candidateTree: h('3'), candidateParent: item.baseCommit, strategy: 'rebased', conflicts: [], checks: [{ name: 'unit tests', command: 'pnpm', args: ['test:unit'], status: 'passed', exitCode: 0, durationMs: 1820, output: 'PASS budget guard\n42 tests passed', outputTruncated: false }, { name: 'typecheck', command: 'pnpm', args: ['typecheck'], status: 'passed', exitCode: 0, durationMs: 940, output: 'tsc exit 0', outputTruncated: false }], preparedAt: new Date().toISOString(), durationMs: 2760 }
      }
      return reply(200, item)
    }
    if (action === 'diff') return reply(200, { itemId: item.id, agentId: item.agentId, baseCommit: item.baseCommit, headCommit: item.headCommit, revision: item.revision, digest: item.diffDigest, files: item.changedFiles, diff: 'diff --git a/src/client/BudgetGuard.tsx b/src/client/BudgetGuard.tsx\nindex 1111111..2222222 100644\n--- a/src/client/BudgetGuard.tsx\n+++ b/src/client/BudgetGuard.tsx\n@@ -0,0 +1,6 @@\n+export function budgetCaps(limit: number) {\n+  // Synthetic preview only.\n+  return { limit, hardStop: true }\n+}\n+const header = "authorization: Bearer synthetic-diff-secret-0004"\n' })
    if (action === 'draft') return reply(200, { title: item.title, body: '## Summary\n\nAdds the budget guard and explicit cap checks.\n\n## Verification\n\n- Unit tests passed in the synthetic proof.\n- This body is a synthetic local draft preview.\n\nAuthorization header example: Bearer synthetic-draft-secret-0005', baseBranch: 'main', headBranch: item.worktreeBranch, itemId: item.id, agentId: item.agentId, revision: item.revision, baseCommit: item.baseCommit, headCommit: item.headCommit, diffDigest: item.diffDigest, taskIds: item.taskId ? [item.taskId] : [], taskLinks: [], testSummary: { status: 'passed', checks: [{ name: 'unit tests', status: 'passed', exitCode: 0, durationMs: 1820 }] }, files: item.changedFiles, generatedAt: new Date().toISOString(), networkCreated: false })
    if (action === 'approve') {
      if (item.status !== 'proof_ready' || !item.proof || item.proof.status !== 'clean') return fail(409, 'approval_not_ready', 'Only a clean proof can be approved.')
      if (body.expectedRevision !== item.revision || body.expectedHead !== item.headCommit || body.expectedBase !== item.baseCommit || body.expectedTargetCommit !== item.proof.targetCommit) return fail(409, 'revision_conflict', 'The item changed since this approval was opened.')
      if (Object.prototype.hasOwnProperty.call(body, 'approver')) return fail(400, 'invalid_request', 'The approver is selected by the server.')
      item.approval = { approvalId: 'apr_iq_pending_01', itemId: item.id, approver: 'owner', approvedAt: new Date().toISOString(), revision: item.revision, baseCommit: item.baseCommit, headCommit: item.headCommit, targetBranch: 'main', targetCommit: item.proof.targetCommit, diffDigest: item.diffDigest, candidateCommit: item.proof.candidateCommit, candidateTree: item.proof.candidateTree }
      if (typeof body.note === 'string' && body.note.trim()) item.approval.note = body.note
      if (typeof body.ttlMs === 'number') item.approval.expiresAt = new Date(Date.now() + body.ttlMs).toISOString()
      item.status = 'approved'; item.updatedAt = Date.now()
      return reply(200, item.approval)
    }
    if (action === 'withdraw') {
      if (item.status === 'integrated' || item.status === 'withdrawn') return fail(409, 'integration_not_withdrawable', 'A final integration item cannot be withdrawn.')
      item.status = 'withdrawn'; item.withdrawnAt = new Date().toISOString(); item.updatedAt = item.withdrawnAt; delete item.approval; item.lastError = 'withdrawn by caller'
      return reply(200, item)
    }
    if (action === 'integrate') {
      if (item.status !== 'approved' || !item.approval || body.approvalId !== item.approval.approvalId) return fail(409, 'approval_invalid', 'The approval does not match this item.')
      item.integration = { approvalId: item.approval.approvalId, integratedAt: new Date().toISOString(), targetBranch: 'main', targetRef: 'refs/heads/main', previousTargetCommit: item.proof.targetCommit, newTargetCommit: h('9'), reviewedHead: item.approval.headCommit, candidateTree: item.approval.candidateTree, strategy: 'fast_forward_rebased' }
      item.approval.consumedAt = item.integration.integratedAt; item.status = 'integrated'; item.integratedAt = item.integration.integratedAt; item.updatedAt = Date.now()
      return reply(200, item)
    }
    return fail(400, 'invalid_request', 'Unknown queue action.')
  }
  async function insightsPost(body) {
    if (body.action !== 'snapshot') return fail(400, 'invalid_request', 'Only an explicit snapshot is supported; there is no apply action.')
    if (Object.keys(body).some(function (key) { return ['sessionId', 'teamId', 'action', 'minSamples'].indexOf(key) < 0 })) return fail(400, 'invalid_request', 'Unexpected snapshot input.')
    var report = state.insightsMode === 'zero' ? zeroReport() : sampleReport()
    state.stored = { ok: true, schema: 'agent-teams-insights-snapshot', version: 1, teamId: 'team_demo', archived: false, readOnlySource: true, advisoryOnly: true, revision: 1, savedAtMs: NOW + 1000, digest: { algorithm: 'sha256', value: INSIGHTS_HASH }, bytes: 18432, evidence: evidence() }
    state.storedRecord = { schema: 'agent-teams-insights-stored', version: 1, teamId: 'team_demo', readOnly: true, advisoryOnly: true, record: { schema: 'agent-teams-insights', version: 1, revision: 1, savedAtMs: NOW + 1000, digest: { algorithm: 'sha256', value: INSIGHTS_HASH }, report: report } }
    return reply(200, state.stored)
  }
  function recoveryPost(body) {
    var allowed = ['sessionId', 'teamId', 'worktreeId', 'action', 'confirm', 'receiptIds', 'force']
    if (Object.keys(body).some(function (key) { return allowed.indexOf(key) < 0 })) return fail(400, 'invalid_request', 'Unexpected rollback fields.')
    if (body.action !== 'rollback' || body.confirm !== 'ROLLBACK_FILE_EFFECTS' || !Array.isArray(body.receiptIds) || body.receiptIds.length < 1 || body.receiptIds.length > 64 || typeof body.force !== 'boolean' || new Set(body.receiptIds).size !== body.receiptIds.length) return fail(400, 'confirmation_required', 'Explicit rollback confirmation for unique receipts is required.')
    var target
    if (body.worktreeId !== undefined) { target = state.recovery.worktrees[body.worktreeId]; if (!target) return fail(404, 'worktree_not_found', 'The requested worktree is not known for this team.') } else target = state.recovery.primary
    var results = []
    target.receipts.forEach(function (r) { r.restoreAvailable = r.status === 'committed' || r.status === 'unknown' })
    body.receiptIds.forEach(function (id) {
      var r = target.receipts.find(function (x) { return x.id === id })
      if (!r) { results.push({ receiptId: id, status: 'refused', changed: false, code: 'receipt_not_found', message: 'No receipt with this id exists in the selected scope.' }); return }
      var refuseAt = config.refuseOnceIds.indexOf(id); if (refuseAt >= 0) { config.refuseOnceIds.splice(refuseAt, 1); results.push({ receiptId: id, status: 'refused', changed: false, code: 'pre_image_integrity_mismatch', message: 'The recorded pre-image failed integrity validation; even explicit force cannot bypass this safety check. authorization: Bearer synthetic-integrity-secret-0010' }); return }
      if (r.status === 'pending') { results.push({ receiptId: id, status: 'refused', changed: false, code: 'receipt_pending_unconfirmed', message: 'The in-flight effect is not eligible for rollback.' }); return }
      if (r.status === 'rolled_back') { results.push({ receiptId: id, status: 'already_rolled_back', changed: false, message: 'The pre-image was already restored.' }); return }
      if (r.status === 'unknown' && r.requiresForce && body.force !== true) { results.push({ receiptId: id, status: 'refused', changed: false, code: 'post_image_unverified', message: 'Post-write state could not be verified; explicit force is required. authorization: Bearer synthetic-refusal-secret-0006' }); return }
      var restored = r.restoreCount === 0
      r.status = 'rolled_back'; r.restoreCount += 1; r.rolledBackAt = Date.now(); r.updatedAt = Date.now(); r.restoreAvailable = false
      results.push({ receiptId: id, status: restored ? 'restored' : 'already_at_pre_image', changed: restored, receipt: clone(r) })
    })
    var refused = results.some(function (x) { return x.status === 'refused' })
    target.unconfirmedReceiptIds = target.unconfirmedReceiptIds.filter(function (id) { var r = target.receipts.find(function (x) { return x.id === id }); return r && r.status === 'unknown' })
    target.journal.pendingReceiptIds = target.receipts.filter(function (r) { return r.status === 'pending' }).map(function (r) { return r.id })
    target.journal.receiptCount = target.receipts.length
    target.generatedAt = Date.now()
    var base = { schema: 'agent-teams-recovery-rollback-result', version: 1, generatedAt: Date.now(), ok: !refused, status: refused ? 'refused' : 'completed', force: body.force, results: results, boundary: clone(target.boundary) }
    if (refused) { base.code = 'rollback_refused'; base.error = 'One or more receipts were refused. authorization: Bearer synthetic-rollback-secret-0008' }
    return reply(refused ? 409 : 200, base)
  }
  function takeFailure(list, predicate) { for (var i = 0; i < list.length; i++) { if (predicate(list[i])) { var e = list[i]; if (e.once !== false) list.splice(i, 1); return e } } return null }
  async function mockFetch(input, init) {
    var url = String(input); var parsed = new URL(url, 'http://hub-evidence.invalid'); var method = (init && init.method) || 'GET'; var path = parsed.pathname
    var rawBody = init && typeof init.body === 'string' ? init.body : null; var body = rawBody ? JSON.parse(rawBody) : null
    stats.calls.push({ path: path, method: method, keys: body ? Object.keys(body).sort() : [] })
    if (method === 'GET') {
      var signal = init && init.signal
      stats.gets.push({ path: path, search: parsed.search })
      var getFailure = takeFailure(config.getFailures, function (f) { return (f.match === undefined || path.endsWith(f.match)) && (f.view === undefined || parsed.searchParams.get('view') === f.view) })
      if (getFailure) { await paused(config.getDelayMs, signal); return fail(getFailure.status || 503, getFailure.code || 'internal_error', getFailure.error) }
      await paused(config.getDelayMs, signal)
      var scope = scopeParams(parsed)
      if (scope.sessionId !== 'sess_demo' || scope.teamId !== 'team_demo') return fail(404, 'team_not_found', 'The authorized team was not found.')
      if (path === ROOT + '/integration-queue') return reply(200, { enabled: true, generatedAtMs: Date.now(), items: state.queue })
      if (path === ROOT + '/insights') {
        if (parsed.searchParams.get('view') === 'stored') return state.storedRecord ? reply(200, state.storedRecord) : fail(404, 'insights_not_saved', 'No saved insights snapshot exists for this team.')
        return reply(200, currentInsights())
      }
      if (path === ROOT + '/security/audit/verify') return reply(200, state.audit)
      if (path === ROOT + '/recovery') {
        var requestedWt = parsed.searchParams.get('worktreeId')
        if (requestedWt !== null && requestedWt !== '') { var wtSnap = state.recovery.worktrees[requestedWt]; return wtSnap ? reply(200, wtSnap) : fail(404, 'worktree_not_found', 'The requested worktree is not known for this team.') }
        return reply(200, state.recovery.primary)
      }
      return fail(404, 'not_found', 'Unknown synthetic GET.')
    }
    if (method === 'POST') {
      stats.posts.push({ path: path, body: body })
      await paused(config.postDelayMs, init && init.signal)
      var pf = takeFailure(config.postFailures, function (f) { return (f.match === body.action || f.match === 'path:' + path) })
      if (pf) { var payload = { error: pf.error || 'Synthetic upstream failure', code: pf.code || 'request_failed' }; if (pf.reason) payload.details = { reason: pf.reason }; return reply(pf.status || 503, payload) }
      return handlePost(parsed, body, init)
    }
    return fail(405, 'method_not_allowed', 'Method not allowed.')
  }
  var api = {
    fetch: mockFetch,
    reset: function () { state = seed(); stats.gets = []; stats.posts = []; stats.calls = []; stats.aborted = 0; config.getDelayMs = 0; config.postDelayMs = 0; config.getFailures = []; config.postFailures = [] },
    inspect: function () { return clone({ state: state, stats: stats, config: config }) },
    stats: stats, config: config,
    setInsightsMode: function (mode) { state.insightsMode = mode },
    setAudit: function (name) {
      if (name === 'tampered') { state.audit = { schema: 'agent-teams-security-audit-verification', version: 1, generatedAtMs: Date.now(), ok: false, status: 'tampered', algorithm: 'sha256', verification: { ok: false, status: 'tampered', algorithm: 'sha256', segments: 2, records: 48, chained: 46, unchained: 2, issues: [{ code: 'hash_mismatch', severity: 'tamper', segment: 'audit-0002.jsonl', line: 17, seq: 31, detail: 'Record hash does not match the recorded digest. authorization: Bearer synthetic-audit-secret-0009' }, { code: 'anchor_drift', severity: 'warning', segment: 'anchor', detail: 'The local anchor differs from the computed head.' }], head: { seq: 48, hash: h('b'), count: 48 }, anchorHead: { seq: 48, hash: h('a'), count: 48 }, note: 'Metadata-only verification. No record bodies were returned.' } } }
      else if (name === 'legacy') { state.audit = { schema: 'agent-teams-security-audit-verification', version: 1, generatedAtMs: Date.now(), ok: true, status: 'legacy', algorithm: 'sha256', verification: { ok: true, status: 'legacy', algorithm: 'sha256', segments: 1, records: 12, chained: 0, unchained: 12, issues: [{ code: 'unchained_records', severity: 'warning', segment: 'audit-0001.jsonl', line: 1, detail: 'Legacy records predate hash chaining.' }], note: 'Legacy unchained records are accepted with a warning.' } } }
      else if (name === 'empty') { state.audit = { schema: 'agent-teams-security-audit-verification', version: 1, generatedAtMs: Date.now(), ok: true, status: 'empty', algorithm: 'sha256', verification: { ok: true, status: 'empty', algorithm: 'sha256', segments: 0, records: 0, chained: 0, unchained: 0, issues: [] } } }
    }
  }
  window.__hubMock = api
})()
