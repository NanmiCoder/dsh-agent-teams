/** Synthetic runtime-observability HTTP payloads for UI tests and the local browser evidence harness. NOT real host data. */
export const DEMO = Object.freeze({
  sessionId: 'session-demo-0001', teamId: 'team-demo', projectId: 'project-demo', stateRoot: 'E:/demo/dsh-agent-teams-state', traceDir: 'E:/demo/dsh-agent-teams-state/traces',
  now: Date.UTC(2026, 11, 31, 12, 0, 0), activeDay: '2026-12-31', dummySecret: 'sk-proj-DEMOONLY1234567890abcdef',
})

const tokens = (input, output, cacheRead, cacheWrite) => ({ input, output, cacheRead, cacheWrite })
const cost = (valueUsd, exactUsd, extra = {}) => ({
  kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd, exactUsd,
  ratesConfigured: true, complete: true, lowerBound: false, incompleteReasons: [], unpricedTokens: 0, pricedTokens: 0, estimatedRequestCount: 0, actualRequestCount: 0, ...extra,
})
const aggregate = ({ byCategory = tokens(0, 0, 0, 0), requestCount = 0, actualRequestCount = requestCount, estimatedRequestCount = 0, cost: estimate, ...rest } = {}) => {
  const categories = tokens(byCategory.input, byCategory.output, byCategory.cacheRead, byCategory.cacheWrite)
  const totalTokens = categories.input + categories.output + categories.cacheRead + categories.cacheWrite
  return { requestCount, actualRequestCount, estimatedRequestCount, totalTokens, tokensByCategory: categories, tokensFromActual: totalTokens, tokensFromEstimate: 0, unpricedTokens: 0, pricedTokens: totalTokens, cost: estimate, ...rest }
}
const scope = ({ scope: kind, scopeId, ruleId, maxTokens = null, maxCostUsd = null, maxCostUsdExact = null, warningRatio = 0.8, state = 'ok', reasons = [], exhaustedReasons = [], warningReasons = [], usage }) => ({
  scope: kind, scopeId, ruleId, active: true, budget: { maxTokens, maxCostUsd, maxCostUsdExact, warningRatio }, state, reasons, exhaustedReasons, warningReasons, usage,
})

export function buildFixture({ budgetEnabled = true, tracingEnabled = true, diagnosticsMode = 'clean' } = {}) {
  const NOW = DEMO.now
  // ---- usage / budget ----
  const totalsCost = cost(1.2345, '1.234500000', {
    complete: false, lowerBound: true, incompleteReasons: ['unpriced_tokens'], unpricedTokens: 3250, pricedTokens: 166750, estimatedRequestCount: 3, actualRequestCount: 15,
  })
  const totals = aggregate({ byCategory: tokens(100000, 40000, 25000, 5000), requestCount: 18, actualRequestCount: 15, estimatedRequestCount: 3, cost: totalsCost })
  totals.unpricedTokens = 3250
  totals.pricedTokens = 166750
  totals.tokensFromActual = 160000
  totals.tokensFromEstimate = 10000
  const chatCost = cost(1.2345, '1.234500000', { unpricedTokens: 0, pricedTokens: 140000, actualRequestCount: 13, estimatedRequestCount: 2 })
  const chatUsage = aggregate({ byCategory: tokens(85000, 33000, 20000, 2000), requestCount: 15, actualRequestCount: 13, estimatedRequestCount: 2, cost: chatCost })
  const reasonerCost = cost(null, null, {
    ratesConfigured: false, complete: false, lowerBound: true, incompleteReasons: ['no_explicit_rates', 'unpriced_tokens'], unpricedTokens: 3250, pricedTokens: 0, estimatedRequestCount: 1, actualRequestCount: 2,
  })
  const reasonerUsage = aggregate({ byCategory: tokens(15000, 7000, 5000, 3000), requestCount: 3, actualRequestCount: 2, estimatedRequestCount: 1, cost: reasonerCost })
  const teamBudget = scope({ scope: 'team', scopeId: DEMO.teamId, ruleId: 'rule-team-cost', maxTokens: 200000, maxCostUsd: 2, maxCostUsdExact: '2.00', warningRatio: 0.8, state: 'warning', reasons: ['cost'], warningReasons: ['cost'], usage: totals })
  const projectBudget = scope({ scope: 'project', scopeId: DEMO.projectId, ruleId: 'rule-project-tokens', maxTokens: 150000, warningRatio: 0.9, state: 'exhausted', reasons: ['token'], exhaustedReasons: ['token'], usage: totals })
  const dayBudget = scope({ scope: 'day', scopeId: DEMO.activeDay, ruleId: 'rule-day-tokens', maxTokens: 300000, maxCostUsd: 5, maxCostUsdExact: '5.00', warningRatio: 0.75, usage: totals })
  const yesterdayUsage = aggregate({ byCategory: tokens(12000, 4000, 1500, 500), requestCount: 4, cost: cost(0.12, '0.120000000') })
  const requests = Array.from({ length: 14 }, (_, index) => {
    const n = index + 1
    const estimated = n % 5 === 0
    const model = n % 4 === 0 ? 'deepseek-reasoner' : 'deepseek-chat'
    const atMs = NOW - (14 - index) * 90_000
    return {
      teamId: DEMO.teamId, projectId: DEMO.projectId, requestId: 'req-' + String(n).padStart(3, '0'), source: estimated ? 'estimate' : 'actual', model, atMs, updatedAtMs: atMs + 2500, day: DEMO.activeDay,
      tokens: estimated ? tokens(600, 100, 0, 0) : tokens(3500, 900, 600, 100), totalTokens: estimated ? 700 : 5100,
    }
  })
  const report = {
    schema: 'agent-teams-usage-budget-report', version: 1, generatedAtMs: NOW, requestedNowMs: NOW, clockAdjusted: false, activeDay: DEMO.activeDay, state: 'warning',
    summary: { ok: 1, warning: 1, exhausted: 1 },
    costNotice: 'Costs are rate-card estimates, not billed amounts. Unpriced models stay unavailable.',
    totals, activeScopes: [teamBudget, projectBudget, dayBudget],
    days: [{ day: DEMO.activeDay, active: true, usage: totals, budget: dayBudget }, { day: '2026-12-30', active: false, usage: yesterdayUsage, budget: null }],
    models: [{ model: 'deepseek-chat', usage: chatUsage }, { model: 'deepseek-reasoner', usage: reasonerUsage }],
    requests,
    actions: [
      { id: 'act-001', kind: 'downgrade_model', scope: 'team', scopeId: DEMO.teamId, ruleId: 'rule-team-cost', state: 'warning', reasons: ['cost'], evaluatedAtMs: NOW - 45_000, suggestedModel: 'deepseek-chat-lite', summary: 'Team cost estimate crossed the warning ratio; suggest the lighter model.' },
      { id: 'act-002', kind: 'pause', scope: 'project', scopeId: DEMO.projectId, ruleId: 'rule-project-tokens', state: 'exhausted', reasons: ['token'], evaluatedAtMs: NOW - 30_000, suggestedModel: null, summary: 'Project token budget is exhausted.' },
    ],
  }
  const budget = budgetEnabled
    ? { enabled: true, schema: 'agent-teams-runtime-observability', version: 1, generatedAtMs: NOW, stateRoot: DEMO.stateRoot, projectId: DEMO.projectId, ledgerFile: 'usage-budget/ledger.json', report }
    : { enabled: false }
  // ---- runtime status ----
  const status = {
    tracing: { enabled: tracingEnabled, dir: DEMO.traceDir },
    budgets: {
      enabled: true, projectId: DEMO.projectId, pollIntervalMs: 5000, running: true, lastPollAtMs: NOW - 1000, lastPollError: 'authorization: Bearer demo-budget-poll-secret-0002 (upstream policy denied the poll)',
      evaluations: {
        [DEMO.stateRoot]: { atMs: NOW - 1000, state: 'warning', summary: { ok: 1, warning: 1, exhausted: 1 }, actionIds: ['act-001', 'act-002'] },
        'E:/other-state/agent-teams': { atMs: NOW - 5000, state: 'ok', summary: { ok: 2, warning: 0, exhausted: 0 }, actionIds: [] },
      },
    },
    diagnostics: [
      { atMs: NOW - 20_000, code: 'budget_poll_failed', message: 'Upstream rejected the poll with api_key=demo-poll-secret-0003; retrying next tick.', stateRoot: DEMO.stateRoot },
    ],
    notices: [
      { id: 'notice-001', atMs: NOW - 30_000, stateRoot: DEMO.stateRoot, teamId: DEMO.teamId, actionId: 'act-001', kind: 'downgrade_model', budgetState: 'warning', scope: 'team', scopeId: DEMO.teamId, ruleId: 'rule-team-cost', reasons: ['cost'], summary: 'Cost warning: consider the suggested lighter model.', suggestedModel: 'deepseek-chat-lite' },
    ],
  }
  // ---- trace records (raw route shape) ----
  const tracesRaw = [
    { seq: 101, at: NOW - 60_000, kind: 'model', status: 'ok', teamId: DEMO.teamId, memberId: 'mem-alice', taskId: 't4', attemptId: 'attempt-a1', requestId: 'req-101', spanId: 'span-101', durationMs: 1250, model: 'deepseek-chat', provider: 'deepseek', metadata: { phase: 'implement', usageSource: 'actual', outputChars: 4200, estimatedInputTokens: 900, inputTokens: 1200 } },
    { seq: 102, at: NOW - 59_000, kind: "tool", status: "error", teamId: DEMO.teamId, memberId: "mem-bob", taskId: "t5", attemptId: "attempt-b1", requestId: "req-102", spanId: "span-102", parentSpanId: "span-101", durationMs: 310, toolName: "shell", metadata: { phase: "verify", errorCode: "E_TOOL_TIMEOUT", detail: "Rotation used " + DEMO.dummySecret + "; api_key=demo-secret-value-0001" } },
    { seq: 103, at: NOW - 58_000, kind: 'retry', status: 'pending', teamId: DEMO.teamId, memberId: 'mem-bob', taskId: 't5', attemptId: 'attempt-b1', requestId: 'req-102', spanId: 'span-103', parentSpanId: 'span-102', retryIndex: 1, errorCode: 'rate_limited', metadata: { delayMs: 2000, maxRetries: 3 } },
    { seq: 104, at: NOW - 56_000, kind: 'approval', status: 'cancelled', teamId: DEMO.teamId, memberId: 'mem-bob', taskId: 't5', attemptId: 'attempt-b1', requestId: 'req-102', spanId: 'span-104', durationMs: 0, approvalId: 'approval-77', decision: 'expired', metadata: { reason: 'Approval window elapsed before a decision.' } },
    { seq: 105, at: NOW - 55_000, kind: 'task', status: 'ok', teamId: DEMO.teamId, memberId: 'mem-carol', taskId: 't6', taskAction: 'claim', metadata: { taskStatus: 'in_progress', assignee: 'mem-carol' } },
    { seq: 106, at: NOW - 54_000, kind: 'status', status: 'skipped', teamId: DEMO.teamId, memberId: 'mem-carol', taskId: 't6', state: 'budget-downgrade_model', metadata: { actionKind: 'downgrade_model', budgetScope: 'team', budgetScopeId: DEMO.teamId, budgetRuleId: 'rule-team-cost', budgetState: 'warning', budgetReasons: 'cost', suggestedModel: 'deepseek-chat-lite' } },
    { seq: 107, at: NOW - 53_000, kind: 'status', status: 'ok', teamId: DEMO.teamId, memberId: 'mem-carol', taskId: 't6', state: 'live', durationMs: 12500, metadata: { epoch: 3, outputChars: 12, optionalNote: null } },
  ]
  const diagnostics = diagnosticsMode === 'warn'
    ? { segmentsScanned: 3, linesScanned: 245, corruptLines: 2, oversizeLines: 1, outOfOrderLines: 4 }
    : { segmentsScanned: 2, linesScanned: 180, corruptLines: 0, oversizeLines: 0, outOfOrderLines: 0 }
  const page = (records, nextCursor, hasMore, enabled = tracingEnabled) => ({ enabled, records, nextCursor, hasMore, diagnostics })
  const base = { schema: 'agent-teams-runtime-observability', version: 1, generatedAtMs: NOW, teamId: DEMO.teamId, stateRoot: DEMO.stateRoot }
  return {
    DEMO, overview: { ...base, status, traces: page(tracesRaw.slice(0, 4), 'cursor-demo-2', true), budget },
    tracesByCursor: { '': page(tracesRaw.slice(0, 4), 'cursor-demo-2', true), 'cursor-demo-2': page(tracesRaw.slice(4), null, false) },
    rawRecords: tracesRaw,
    filteredEmpty: page([], null, false),
    disabledPage: page([], null, false, false),
    exportHeaders: { 'x-agent-teams-trace-events': '7', 'x-agent-teams-trace-schema-version': '1', 'content-disposition': 'attachment; filename="agent-teams-traces-demo.json"' },
    traceExportText: JSON.stringify({ schema: 'agent-teams-trace-bundle', version: 1, teamId: DEMO.teamId, events: tracesRaw }, null, 2),
    budgetExportHeaders: { 'content-disposition': 'attachment; filename="agent-teams-budget-demo.json"' },
    budgetExportText: JSON.stringify({ schema: 'agent-teams-usage-budget-report', version: 1, report }, null, 2),
  }
}
