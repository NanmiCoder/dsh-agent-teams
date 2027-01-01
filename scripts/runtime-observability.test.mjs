// Runtime observability contract: correlated traces, durable scoped budgets and authenticated read/export routes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeObservabilityConfig,
  parseObservabilityConfig,
  ObservabilityConfigError,
  RuntimeObservability,
  OBSERVABILITY_SCHEMA,
  OBSERVABILITY_VERSION,
  OBSERVABILITY_JOURNAL_SCHEMA,
  OBSERVABILITY_JOURNAL_VERSION,
  OBSERVABILITY_JOURNAL_FILE,
  OBSERVABILITY_LEDGER_FILE,
  traceRequestIdForStep,
  estimateTokensFromChars,
} from '../lib/runtime-observability.js'
import { UsageBudgetLedgerError } from '../lib/usage-budget-ledger.js'
import { TraceStoreError } from '../lib/trace-store.js'
import {
  OBSERVABILITY_ROUTE_PATH,
  OBSERVABILITY_EXPORT_ROUTE_PATH,
  createObservabilityRoute,
  createObservabilityExportRoute,
} from '../lib/observability-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir, writeTeam, readTeam, initialRunningRuntimeControl } from '../lib/state.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, limitMs = 3000) {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(5)
  }
  return predicate()
}

function newCalls() {
  return { notify: [], pause: [], stop: [], downgrade: [], warn: [] }
}

function teamState(now, overrides = {}) {
  return {
    id: 'alpha',
    name: 'Alpha',
    captainSessionId: 'captain-1',
    createdAt: now,
    phase: 'running',
    taskSeq: 9,
    runtimeControl: initialRunningRuntimeControl(now),
    members: [
      { id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: 'working' },
    ],
    tasks: [
      { id: 't1', subject: 'API', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: now, updatedAt: now },
    ],
    ...overrides,
  }
}

async function workspace(t, label, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-obs-' + label + '-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const ws = { workspace: dir, stateRoot: join(dir, '.agent-teams') }
  await createTeamDir(ws.stateRoot, teamState(1000, overrides))
  return ws
}

const rootsOf = ws => [{ workspacePath: ws.workspace, stateRoot: ws.stateRoot }]

function traceRequestId(sessionId, turn, step) {
  return traceRequestIdForStep(sessionId, turn, step)
}

async function sendUsage(obs, calls, clock, tokens, turn = 1, step = 1, extra = {}) {
  obs.handleSessionEvent('child-a', {
    type: 'assistant/message',
    data: {
      turn,
      step,
      message: { role: 'assistant', model: 'deepseek-chat', content: 'ok' },
      usage: { inputTokens: tokens.input ?? 0, outputTokens: tokens.output ?? 0, ...extra },
    },
  })
  await obs.flush()
}

function makeRouteHarness(observability, resolveTeamTarget) {
  let gate
  const routes = []
  const warnings = []
  const host = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate)
  const deps = { observability, resolveTeamTarget, warn: message => warnings.push(message) }
  host.register({ kind: 'exact', path: OBSERVABILITY_ROUTE_PATH, handler: createObservabilityRoute(deps) })
  host.register({ kind: 'exact', path: OBSERVABILITY_EXPORT_ROUTE_PATH, handler: createObservabilityExportRoute(deps) })
  async function call(method, url, peer) {
    const parsed = new URL(url, 'http://localhost')
    const route = routes.find(candidate => candidate.kind === 'exact' && candidate.path === parsed.pathname)
    if (route === undefined) return { status: 0, headers: {}, text: 'route not registered', json: () => ({}) }
    const req = { method, url, headers: {} }
    let resolveEnd
    const done = new Promise(resolve => { resolveEnd = resolve })
    const res = {
      status: 0,
      headers: {},
      body: '',
      ended: false,
      headersSent: false,
      writeHead(code, extra) {
        this.status = code
        this.headersSent = true
        if (extra !== undefined) this.headers = Object.fromEntries(Object.entries(extra).map(([key, value]) => [key.toLowerCase(), value]))
        return this
      },
      end(data) {
        if (data !== undefined && data !== null) this.body = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
        this.ended = true
        resolveEnd(this)
      },
    }
    await route.handler(req, res, peer)
    if (!res.ended) await done
    const result = { status: res.status, headers: res.headers, text: res.body }
    result.json = () => JSON.parse(result.text)
    return result
  }
  return { routes, warnings, call, setGate(next) { gate = next } }
}

const allowGate = { requestRejection: () => undefined }
const ownerPeer = { principal: { kind: 'owner' } }

/* -------------------------------------------------------------------------- */
/* 1. Configuration validation                                                */
/* -------------------------------------------------------------------------- */

test('observability config defaults, full normalization and validation errors', () => {
  const defaults = normalizeObservabilityConfig(undefined)
  assert.equal(defaults.traces.enabled, false)
  assert.equal(defaults.traces.dir, 'traces')
  assert.equal(defaults.budgetsEnabled, false)
  assert.equal(defaults.projectId, 'default')
  assert.equal(defaults.pollIntervalMs, 2000)
  assert.equal(defaults.estimateCharsPerToken, 4)
  assert.equal('budgets' in defaults, false)
  assert.ok(Object.isFrozen(defaults))
  assert.ok(Object.isFrozen(defaults.traces))
  assert.equal(parseObservabilityConfig, normalizeObservabilityConfig)

  const minimal = normalizeObservabilityConfig({ traces: { enabled: true } })
  assert.equal(minimal.traces.enabled, true)
  assert.equal(minimal.traces.dir, 'traces')
  assert.equal(minimal.budgetsEnabled, false)

  const raw = {
    traces: { enabled: true, dir: 'custom/traces', maxSegmentBytes: 2048, maxSegments: 5, maxEventBytes: 512, maxQueryLimit: 10 },
    budgets: {
      budgets: [{ scope: 'team', id: 'alpha', maxTokens: 1000, onWarning: ['notify'], onExhausted: ['notify', 'pause'] }],
      warningRatio: 0.75,
    },
    projectId: 'proj-a',
    pollIntervalMs: 250,
    estimateCharsPerToken: 3,
  }
  const full = normalizeObservabilityConfig(raw)
  assert.equal(full.traces.enabled, true)
  assert.equal(full.traces.dir, 'custom/traces')
  assert.equal(full.traces.maxSegmentBytes, 2048)
  assert.equal(full.traces.maxSegments, 5)
  assert.equal(full.traces.maxEventBytes, 512)
  assert.equal(full.traces.maxQueryLimit, 10)
  assert.equal(full.budgetsEnabled, true)
  assert.equal(full.projectId, 'proj-a')
  assert.equal(full.pollIntervalMs, 250)
  assert.equal(full.estimateCharsPerToken, 3)
  assert.equal(full.budgets.warningRatio, 0.75)
  assert.equal(full.budgets.budgets.length, 1)
  assert.ok(Object.isFrozen(full))

  const rejected = [
    [null, undefined, /must be an object/],
    [[], undefined, /must be an object/],
    ['enabled', undefined, /must be an object/],
    [{ unknownField: true }, 'unknownField', /unknown field/],
    [{ traces: 'yes' }, 'traces', /must be an object/],
    [{ traces: { enabled: true, bogus: 1 } }, 'traces.bogus', /unknown field/],
    [{ traces: { enabled: 'yes' } }, 'traces.enabled', /boolean/],
    [{ traces: { dir: '/absolute' } }, 'traces.dir', /relative directory/],
    [{ traces: { dir: '../escape' } }, 'traces.dir', /relative directory/],
    [{ traces: { dir: '' } }, 'traces.dir', /relative directory/],
    [{ traces: { dir: 'a\\b' } }, 'traces.dir', /relative directory/],
    [{ traces: { maxSegments: 0 } }, 'traces.maxSegments', /must be an integer between 1 and 10000/],
    [{ traces: { maxSegmentBytes: 1023 } }, 'traces.maxSegmentBytes', /must be an integer between 1024 and/],
    [{ pollIntervalMs: 199 }, 'pollIntervalMs', /must be an integer between 200 and 3600000/],
    [{ pollIntervalMs: 3600001 }, 'pollIntervalMs', /must be an integer between 200 and 3600000/],
    [{ pollIntervalMs: '2000' }, 'pollIntervalMs', /integer/],
    [{ estimateCharsPerToken: 0 }, 'estimateCharsPerToken', /must be an integer between 1 and 64/],
    [{ estimateCharsPerToken: 65 }, 'estimateCharsPerToken', /must be an integer between 1 and 64/],
    [{ estimateCharsPerToken: 2.5 }, 'estimateCharsPerToken', /integer/],
    [{ projectId: '' }, 'projectId', /non-empty string/],
    [{ projectId: '   ' }, 'projectId', /non-empty string/],
    [{ projectId: 'p'.repeat(161) }, 'projectId', /at most 160/],
    [{ projectId: 'bad\nid' }, 'projectId', /control characters/],
    [{ budgets: 'nope' }, 'budgets', /budgets: .*object/],
    [{ budgets: { budgets: [{ scope: 'bogus', id: 'x', maxTokens: 1 }] } }, 'budgets', /scope must be team, project or day/],
    [{ budgets: { budgets: [{ scope: 'team', id: 'alpha' }] } }, 'budgets', /at least one of maxTokens or maxCostUsd/],
    [{ budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 1, onExhausted: ['downgrade_model'] }] } }, 'budgets', /downgradeModel is required/],
    [{ budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 1 }], warningRatio: 1 } }, 'budgets', /warningRatio/],
    [{ budgets: { budgets: [{ scope: 'day', id: 'not-a-day', maxTokens: 1 }] } }, 'budgets', /day rule id/],
  ]
  for (const [input, field, pattern] of rejected) {
    assert.throws(() => normalizeObservabilityConfig(input), error => {
      assert.ok(error instanceof ObservabilityConfigError, 'expected ObservabilityConfigError for ' + JSON.stringify(input))
      assert.equal(error.code, 'invalid_config')
      assert.equal(error.field, field)
      assert.match(error.message, pattern)
      return true
    })
  }
  // Boundary values are accepted.
  const boundary = normalizeObservabilityConfig({ traces: { maxSegments: 1 }, pollIntervalMs: 200, estimateCharsPerToken: 64 })
  assert.equal(boundary.traces.maxSegments, 1)
  assert.equal(boundary.pollIntervalMs, 200)
  assert.equal(boundary.estimateCharsPerToken, 64)
  assert.equal(estimateTokensFromChars(0, 4), 0)
  assert.equal(estimateTokensFromChars(1, 4), 1)
  assert.equal(estimateTokensFromChars(400, 4), 100)
  assert.equal(traceRequestIdForStep('child-a', 1, 2), 'child-a:t1:s2')
})

/* -------------------------------------------------------------------------- */
/* 2. Disabled observability is inert                                         */
/* -------------------------------------------------------------------------- */

test('disabled observability records nothing and creates no files', async t => {
  const ws = await workspace(t, 'disabled')
  const clock = { now: 1000 }
  const calls = newCalls()
  const obs = new RuntimeObservability(undefined, { now: () => clock.now, listRoots: () => rootsOf(ws), warn: m => calls.warn.push(m) })
  t.after(() => obs.dispose())
  obs.start()
  const status = obs.status()
  assert.equal(status.schema, OBSERVABILITY_SCHEMA)
  assert.equal(status.version, OBSERVABILITY_VERSION)
  assert.deepEqual(status.tracing, { enabled: false, dir: 'traces' })
  assert.equal(status.budgets.enabled, false)
  assert.equal(status.budgets.running, false)
  assert.equal(status.budgets.lastPollAtMs, null)
  assert.equal(status.budgets.lastPollError, null)
  assert.deepEqual(status.budgets.evaluations, {})
  assert.deepEqual(status.diagnostics, [])
  assert.deepEqual(status.notices, [])

  obs.handleSessionEvent('child-a', { type: 'request/context', data: { model: 'deepseek-chat', provider: 'deepseek-official' } })
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: 'disabled-secret-input' } })
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 1, step: 1 } })
  obs.handleSessionEvent('child-a', { type: 'tool/call', data: { callId: 'c1', name: 'tool', arguments: '{}' } })
  obs.handleSessionEvent('child-a', { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: 'out' }, usage: { inputTokens: 5, outputTokens: 2 } } })
  obs.handleSessionEvent('child-a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  obs.recordTeamEvent('agent-teams/task-updated', { teamId: 'alpha', taskId: 't1', status: 'completed' }, { stateRoot: ws.stateRoot })
  obs.recordRuntimeStatus({ stateRoot: ws.stateRoot, teamId: 'alpha', action: 'member-dispatched', memberId: 'alice' })
  obs.noteAgentStatus('child-a', 'idle')
  obs.noteRequestError('child-a', { failure: { code: 'timeout' } })
  await delay(10)
  await obs.flush()

  const poll = await obs.pollBudgets()
  assert.deepEqual(poll, { ran: false, reason: 'disabled', atMs: 1000, executedActionIds: [], failures: [] })
  const page = await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })
  assert.equal(page.enabled, false)
  assert.deepEqual(page.records, [])
  assert.equal(page.nextCursor, null)
  assert.equal(page.hasMore, false)
  assert.deepEqual(page.diagnostics, { segmentsScanned: 0, linesScanned: 0, corruptLines: 0, oversizeLines: 0, outOfOrderLines: 0 })
  assert.equal(await obs.exportTraces(ws.stateRoot, { teamId: 'alpha' }), undefined)
  assert.equal(await obs.budgetReport(ws.stateRoot), undefined)
  assert.equal(await obs.exportBudgetReport(ws.stateRoot), undefined)
  assert.deepEqual(calls.warn, [])
  assert.deepEqual(readdirSync(ws.stateRoot), ['alpha'])
  assert.equal(existsSync(join(ws.stateRoot, 'traces')), false)
  assert.equal(existsSync(join(ws.stateRoot, OBSERVABILITY_LEDGER_FILE)), false)
  assert.equal(existsSync(join(ws.stateRoot, OBSERVABILITY_JOURNAL_FILE)), false)
})

/* -------------------------------------------------------------------------- */
/* 3. Correlated trace pipeline (real runtime instance, durable store)        */
/* -------------------------------------------------------------------------- */

test('session, tool, approval, retry, member, task and budget traces correlate without leaking content', async t => {
  const ws = await workspace(t, 'traces')
  const clock = { now: 1000 }
  const calls = newCalls()
  const config = {
    traces: { enabled: true },
    budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100000, onWarning: ['notify'], onExhausted: ['notify'] }] },
    projectId: 'proj-trace',
  }
  const deps = { now: () => clock.now, listRoots: () => rootsOf(ws), warn: m => calls.warn.push(m) }
  const obs = new RuntimeObservability(config, deps)
  t.after(() => obs.dispose())
  const input = secret => ({ type: 'assistant/message', data: {} })

  const userSecret = 'USER_SECRET_INPUT_' + 'u'.repeat(200)
  const toolArgs = JSON.stringify({ query: 'TOOL_ARGS_SECRET_TOKEN', apiKey: 'sk-toolargs-SECRET' })
  const toolResultSecret = 'TOOL_RESULT_SECRET_' + 'r'.repeat(100)
  const assistantSecret = 'ASSISTANT_SECRET_OUTPUT_' + 'a'.repeat(300)
  const r1 = traceRequestId('child-a', 1, 1)
  const r2 = traceRequestId('child-a', 2, 1)
  const r3 = traceRequestId('child-a', 3, 1)

  clock.now = 1000
  obs.handleSessionEvent('child-a', { type: 'request/context', data: { model: 'deepseek-chat', provider: 'deepseek-official' } })
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: userSecret } })
  clock.now = 1005
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 1, step: 1 } })
  clock.now = 1010
  obs.handleSessionEvent('child-a', { type: 'tool/call', data: { callId: 'call-1', name: 'web_search', arguments: toolArgs } })
  clock.now = 1025
  obs.handleSessionEvent('child-a', { type: 'tool/result', data: { message: { toolCallId: 'call-1', name: 'web_search', content: toolResultSecret } } })
  clock.now = 1030
  obs.handleSessionEvent('child-a', { type: 'llm/retry', data: { turn: 1, step: 1, retry: 1, failure: { code: 'rate_limited', message: 'RETRY_SECRET_MESSAGE' }, delayMs: 250, maxRetries: 3, retryId: 'retry-1' } })
  clock.now = 1035
  obs.handleSessionEvent('child-a', { type: 'llm/retry-started', data: { turn: 1, step: 1, retry: 1, retryId: 'retry-1' } })
  clock.now = 1040
  obs.handleSessionEvent('child-a', { type: 'approval/asked', data: { approvalId: 'approval-1', toolName: 'shell' } })
  clock.now = 1055
  obs.handleSessionEvent('child-a', { type: 'approval/decided', data: { approvalId: 'approval-1', decision: 'approved' } })
  clock.now = 1056
  obs.handleSessionEvent('child-a', { type: 'approval/asked', data: { approvalId: 'approval-2', toolName: 'write_file' } })
  clock.now = 1060
  obs.handleSessionEvent('child-a', { type: 'approval/decided', data: { approvalId: 'approval-2', decision: 'denied' } })
  clock.now = 1061
  obs.handleSessionEvent('child-a', { type: 'approval/asked', data: { approvalId: 'approval-3', toolName: 'bash' } })
  clock.now = 1070
  obs.handleSessionEvent('child-a', { type: 'approval/decided', data: { approvalId: 'approval-3', decision: 'expired' } })
  clock.now = 1100
  obs.handleSessionEvent('child-a', {
    type: 'assistant/message',
    data: {
      turn: 1, step: 1,
      message: { role: 'assistant', model: 'deepseek-chat', provider: 'deepseek-official', content: assistantSecret },
      usage: { inputTokens: 60, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 2, reasoningTokens: 3 },
    },
  })
  clock.now = 1110
  obs.handleSessionEvent('child-a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })

  // Turn 2: a failed attempt commits no message; exactly one estimate is charged at turn end.
  clock.now = 1300
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: 'x'.repeat(100) } })
  clock.now = 1305
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 2, step: 1 } })
  clock.now = 1330
  obs.handleSessionEvent('child-a', { type: 'assistant/attempt', data: { turn: 2, step: 1 } })
  clock.now = 1340
  obs.handleSessionEvent('child-a', { type: 'turn/end', data: { reason: { kind: 'error' } } })

  // Turn 3: aborted turn, estimate recorded with cancelled status.
  clock.now = 1400
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: 'y'.repeat(40) } })
  clock.now = 1405
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 3, step: 1 } })
  clock.now = 1410
  obs.handleSessionEvent('child-a', { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  await obs.flush()

  obs.recordTeamEvent('agent-teams/task-updated', { teamId: 'alpha', taskId: 't1', attemptId: 'att-a1', status: 'completed', assignee: 'alice', verdict: 'pass', retryCount: 1, retryCode: 'flaky' }, { stateRoot: ws.stateRoot, atMs: 1500 })
  obs.recordTeamEvent('agent-teams/task-updated', { teamId: 'alpha', taskId: 't2', attemptId: 'att-a2', status: 'failed', assignee: 'alice', verdict: 'reject', retryCount: 2, retryCode: 'timeout' }, { stateRoot: ws.stateRoot, atMs: 1501 })
  obs.recordTeamEvent('agent-teams/member-added', { teamId: 'alpha', memberId: 'child-b', name: 'bob', role: 'reviewer' }, { stateRoot: ws.stateRoot, atMs: 1502 })
  obs.recordTeamEvent('agent-teams/message-sent', { teamId: 'alpha', from: 'alice', to: 'bob', content: 'MESSAGE_SECRET_CONTENT' }, { stateRoot: ws.stateRoot, atMs: 1503 })
  obs.recordRuntimeStatus({ stateRoot: ws.stateRoot, teamId: 'alpha', action: 'member-dispatched', memberId: 'alice', taskId: 't1', attemptId: 'att-a1', requestId: 'manual-req-1', atMs: 1504, metadata: { phase: 'dispatch' } })
  obs.noteAgentStatus('child-a', 'idle', 1510)
  obs.noteRequestError('child-a', { turn: 9, step: 2, failure: { code: 'upstream_timeout', message: 'REQUEST_SECRET_MESSAGE' } }, 'request-error', 1511)
  obs.noteRequestError('child-a', { turn: 9, step: 2, errorCode: 'finish_error' }, 'request-finish', 1512)
  await delay(10)
  await obs.flush()

  const page = await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })
  assert.equal(page.enabled, true)
  const all = page.records
  assert.equal(all.length, 21)
  assert.equal(all.some(record => record.metadata?.phase === 'message-sent'), false)
  assert.ok(all.every(record => record.teamId === 'alpha'))
  for (let i = 1; i < all.length; i += 1) assert.ok(all[i].seq > all[i - 1].seq)
  const pick = (predicate, label) => {
    const found = all.find(predicate)
    assert.ok(found !== undefined, 'missing trace: ' + label)
    return found
  }
  const byKind = kind => all.filter(record => record.kind === kind)

  const toolCall = pick(r => r.kind === 'tool' && r.status === 'pending', 'tool call')
  assert.equal(toolCall.spanId, 'call-1')
  assert.equal(toolCall.parentSpanId, r1)
  assert.equal(toolCall.requestId, r1)
  assert.equal(toolCall.toolName, 'web_search')
  assert.equal(toolCall.at, 1010)
  assert.deepEqual(toolCall.metadata, { phase: 'call' })
  assert.equal(toolCall.memberId, 'alice')
  assert.equal(toolCall.taskId, 't1')
  assert.equal(toolCall.attemptId, 'att-a1')

  const toolResult = pick(r => r.kind === 'tool' && r.status === 'ok', 'tool result')
  assert.equal(toolResult.spanId, 'call-1')
  assert.equal(toolResult.requestId, r1)
  assert.equal(toolResult.durationMs, 15)
  assert.deepEqual(toolResult.metadata, { phase: 'result' })
  assert.equal(byKind('tool').length, 2)

  const retries = byKind('retry')
  assert.equal(retries.length, 2)
  assert.equal(retries[0].status, 'pending')
  assert.equal(retries[0].retryIndex, 1)
  assert.equal(retries[0].errorCode, 'rate_limited')
  assert.equal(retries[0].requestId, r1)
  assert.deepEqual(retries[0].metadata, { phase: 'scheduled', delayMs: 250, maxRetries: 3, retryId: 'retry-1' })
  assert.equal(retries[1].status, 'ok')
  assert.equal(retries[1].retryIndex, 1)
  assert.equal(retries[1].errorCode, 'retry')
  assert.equal(retries[1].requestId, r1)
  assert.deepEqual(retries[1].metadata, { phase: 'started', retryId: 'retry-1' })

  const approvals = byKind('approval')
  assert.equal(approvals.length, 6)
  const approval1Asked = pick(r => r.kind === 'approval' && r.approvalId === 'approval-1' && r.status === 'pending', 'approval-1 asked')
  const approval1Decided = pick(r => r.kind === 'approval' && r.approvalId === 'approval-1' && r.status === 'ok', 'approval-1 decided')
  assert.equal(approval1Asked.requestId, r1)
  assert.deepEqual(approval1Asked.metadata, { phase: 'asked', toolName: 'shell' })
  assert.equal(approval1Decided.decision, 'approved')
  assert.equal(approval1Decided.requestId, r1)
  assert.equal(approval1Decided.durationMs, 15)
  assert.deepEqual(approval1Decided.metadata, { phase: 'decided' })
  assert.equal(pick(r => r.kind === 'approval' && r.approvalId === 'approval-2' && r.status === 'pending', 'approval-2 asked').metadata.toolName, 'write_file')
  const approval2 = pick(r => r.kind === 'approval' && r.approvalId === 'approval-2' && r.status === 'error', 'approval-2 denied')
  assert.equal(approval2.decision, 'denied')
  assert.equal(approval2.durationMs, 4)
  assert.equal(pick(r => r.kind === 'approval' && r.approvalId === 'approval-3' && r.status === 'pending', 'approval-3 asked').metadata.toolName, 'bash')
  const approval3 = pick(r => r.kind === 'approval' && r.approvalId === 'approval-3' && r.status === 'cancelled', 'approval-3 expired')
  assert.equal(approval3.decision, 'expired')
  assert.equal(approval3.durationMs, 9)

  const models = byKind('model')
  assert.equal(models.length, 6)
  const actual = pick(r => r.kind === 'model' && r.requestId === r1 && r.status === 'ok', 'actual model message')
  assert.equal(actual.at, 1100)
  assert.equal(actual.durationMs, 95)
  assert.equal(actual.model, 'deepseek-chat')
  assert.equal(actual.provider, 'deepseek-official')
  assert.equal(actual.memberId, 'alice')
  assert.equal(actual.taskId, 't1')
  assert.equal(actual.attemptId, 'att-a1')
  assert.deepEqual(actual.metadata, {
    phase: 'message', usageSource: 'actual', outputChars: assistantSecret.length,
    inputTokens: 60, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 2, reasoningTokens: 3,
  })

  const attempt = pick(r => r.requestId === r2 && r.status === 'error' && r.metadata?.phase === 'attempt', 'assistant attempt')
  assert.equal(attempt.at, 1330)
  assert.equal(attempt.durationMs, 25)
  assert.deepEqual(attempt.metadata, { phase: 'attempt', usageSource: 'none' })

  const turnEndError = pick(r => r.requestId === r2 && r.metadata?.phase === 'turn-end', 'turn-end error estimate')
  assert.equal(turnEndError.kind, 'model')
  assert.equal(turnEndError.status, 'error')
  assert.equal(turnEndError.at, 1340)
  assert.equal(turnEndError.durationMs, 35)
  assert.deepEqual(turnEndError.metadata, { phase: 'turn-end', usageSource: 'estimate', endReason: 'error', estimatedInputTokens: 25, estimatedOutputTokens: 0 })

  const turnEndCancelled = pick(r => r.requestId === r3, 'turn-end aborted estimate')
  assert.equal(turnEndCancelled.kind, 'model')
  assert.equal(turnEndCancelled.status, 'cancelled')
  assert.equal(turnEndCancelled.at, 1410)
  assert.equal(turnEndCancelled.durationMs, 5)
  assert.deepEqual(turnEndCancelled.metadata, { phase: 'turn-end', usageSource: 'estimate', endReason: 'aborted', estimatedInputTokens: 10, estimatedOutputTokens: 0 })

  const requestErrorId = traceRequestId('child-a', 9, 2)
  const requestError = pick(r => r.kind === 'model' && r.metadata?.phase === 'request-error', 'request-error trace')
  assert.equal(requestError.status, 'error')
  assert.equal(requestError.requestId, requestErrorId)
  assert.equal(requestError.model, 'deepseek-chat')
  assert.equal(requestError.provider, 'deepseek-official')
  assert.equal(requestError.at, 1511)
  assert.deepEqual(requestError.metadata, { phase: 'request-error', errorCode: 'upstream_timeout' })
  const requestFinish = pick(r => r.kind === 'model' && r.metadata?.phase === 'request-finish', 'request-finish trace')
  assert.equal(requestFinish.status, 'error')
  assert.equal(requestFinish.requestId, requestErrorId)
  assert.equal(requestFinish.at, 1512)
  assert.deepEqual(requestFinish.metadata, { phase: 'request-finish', errorCode: 'finish_error' })

  const agentStatus = pick(r => r.kind === 'status' && r.state === 'agent-idle', 'agent status trace')
  assert.equal(agentStatus.status, 'ok')
  assert.equal(agentStatus.at, 1510)
  assert.equal(agentStatus.memberId, 'alice')
  assert.equal(agentStatus.taskId, 't1')
  assert.equal(agentStatus.attemptId, 'att-a1')
  assert.deepEqual(agentStatus.metadata, { phase: 'agent-status' })

  const statuses = byKind('status')
  assert.equal(statuses.length, 3)
  const taskCompleted = pick(r => r.kind === 'task' && r.taskAction === 'completed', 'task completed')
  assert.equal(taskCompleted.status, 'ok')
  assert.equal(taskCompleted.at, 1500)
  assert.equal(taskCompleted.taskId, 't1')
  assert.equal(taskCompleted.attemptId, 'att-a1')
  assert.equal('memberId' in taskCompleted, false)
  assert.deepEqual(taskCompleted.metadata, { taskStatus: 'completed', assignee: 'alice', verdict: 'pass', retryCount: 1, retryCode: 'flaky' })
  const taskFailed = pick(r => r.kind === 'task' && r.taskAction === 'failed', 'task failed')
  assert.equal(taskFailed.status, 'error')
  assert.equal(taskFailed.taskId, 't2')
  assert.equal(taskFailed.attemptId, 'att-a2')
  assert.deepEqual(taskFailed.metadata, { taskStatus: 'failed', assignee: 'alice', verdict: 'reject', retryCount: 2, retryCode: 'timeout' })
  const memberAdded = pick(r => r.kind === 'status' && r.state === 'member-added', 'member added')
  assert.equal(memberAdded.memberId, 'child-b')
  assert.deepEqual(memberAdded.metadata, { memberName: 'bob', role: 'reviewer' })
  const dispatched = pick(r => r.kind === 'status' && r.state === 'member-dispatched', 'runtime status')
  assert.equal(dispatched.status, 'ok')
  assert.equal(dispatched.memberId, 'alice')
  assert.equal(dispatched.taskId, 't1')
  assert.equal(dispatched.attemptId, 'att-a1')
  assert.equal(dispatched.requestId, 'manual-req-1')
  assert.deepEqual(dispatched.metadata, { phase: 'dispatch' })

  // Content privacy: prompts, tool arguments/results, model output, retry/request error messages and message bodies never persist.
  const raw = JSON.stringify(all)
  for (const secret of ['USER_SECRET_INPUT', 'TOOL_ARGS_SECRET_TOKEN', 'sk-toolargs-SECRET', 'TOOL_RESULT_SECRET', 'ASSISTANT_SECRET_OUTPUT', 'RETRY_SECRET_MESSAGE', 'REQUEST_SECRET_MESSAGE', 'MESSAGE_SECRET_CONTENT']) {
    assert.equal(raw.includes(secret), false, 'trace store leaked ' + secret)
  }
  assert.deepEqual(calls.warn, [])
  assert.deepEqual(obs.status().diagnostics, [])

  const budget = await obs.budgetReport(ws.stateRoot)
  assert.equal(budget.schema, OBSERVABILITY_SCHEMA)
  assert.equal(budget.stateRoot, ws.stateRoot)
  assert.equal(budget.projectId, 'proj-trace')
  assert.equal(budget.ledgerFile, OBSERVABILITY_LEDGER_FILE)
  const report = budget.report
  assert.equal(report.summary.ok, 1)
  assert.equal(report.summary.exhausted, 0)
  assert.equal(report.totals.requestCount, 3)
  assert.equal(report.totals.actualRequestCount, 1)
  assert.equal(report.totals.estimatedRequestCount, 2)
  assert.equal(report.totals.totalTokens, 112)
  assert.equal(report.totals.tokensFromActual, 77)
  assert.equal(report.totals.tokensFromEstimate, 35)
  assert.deepEqual(report.totals.tokensByCategory, { input: 95, output: 5, cacheRead: 10, cacheWrite: 2 })
  const stored1 = report.requests.find(item => item.requestId === r1)
  assert.equal(stored1.source, 'actual')
  assert.equal(stored1.totalTokens, 77)
  assert.equal(stored1.atMs, 1100)
  assert.deepEqual(stored1.tokens, { input: 60, output: 5, cacheRead: 10, cacheWrite: 2 })
  const stored2 = report.requests.find(item => item.requestId === r2)
  assert.equal(stored2.source, 'estimate')
  assert.equal(stored2.totalTokens, 25)
  assert.equal(stored2.atMs, 1340)
  assert.deepEqual(stored2.tokens, { input: 25, output: 0, cacheRead: 0, cacheWrite: 0 })
  const stored3 = report.requests.find(item => item.requestId === r3)
  assert.equal(stored3.source, 'estimate')
  assert.equal(stored3.totalTokens, 10)
  assert.equal(stored3.atMs, 1410)

  // Restart: a fresh runtime instance reloads durable traces and ledger state with identical content.
  const obs2 = new RuntimeObservability(config, { now: () => clock.now, listRoots: () => rootsOf(ws), warn: m => calls.warn.push(m) })
  t.after(() => obs2.dispose())
  const page2 = await obs2.queryTraces(ws.stateRoot, { teamId: 'alpha' })
  assert.equal(page2.enabled, true)
  assert.deepEqual(page2.records, all)
  const budget2 = await obs2.budgetReport(ws.stateRoot)
  assert.deepEqual(budget2.report, report)
  assert.deepEqual(calls.warn, [])
})

/* -------------------------------------------------------------------------- */
/* 4. Estimate vs actual reconciliation                                       */
/* -------------------------------------------------------------------------- */

test('estimate is reconciled by actual without double charge; duplicate/late estimates never reset usage', async t => {
  const ws = await workspace(t, 'reconcile')
  const clock = { now: 5000 }
  const calls = newCalls()
  const config = { traces: { enabled: true }, budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 300 }] } }
  const obs = new RuntimeObservability(config, { now: () => clock.now, listRoots: () => rootsOf(ws), warn: m => calls.warn.push(m) })
  t.after(() => obs.dispose())
  const r1 = traceRequestId('child-a', 1, 1)
  const r2 = traceRequestId('child-a', 2, 1)
  const assistant = extra => ({
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', model: 'deepseek-chat', content: 'o'.repeat(40) }, ...extra },
  })

  clock.now = 5000
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: 'u'.repeat(400) } })
  clock.now = 5010
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 1, step: 1 } })
  clock.now = 5020
  obs.handleSessionEvent('child-a', assistant({}))
  await obs.flush()

  let report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.summary.ok, 1)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.estimatedRequestCount, 1)
  assert.equal(report.totals.actualRequestCount, 0)
  assert.equal(report.totals.totalTokens, 110)
  assert.equal(report.totals.tokensFromEstimate, 110)
  assert.equal(report.totals.tokensFromActual, 0)
  assert.deepEqual(report.totals.tokensByCategory, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.requests[0].requestId, r1)
  assert.equal(report.requests[0].source, 'estimate')
  assert.equal(report.requests[0].totalTokens, 110)
  let r1Traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha', requestId: r1 })).records
  assert.equal(r1Traces.length, 1)
  assert.equal(r1Traces[0].metadata.usageSource, 'estimate')
  assert.equal(r1Traces[0].metadata.estimatedInputTokens, 100)
  assert.equal(r1Traces[0].metadata.estimatedOutputTokens, 10)
  assert.equal(r1Traces[0].metadata.outputChars, 40)

  // The provider reports actual usage for the same turn/step: the estimate is replaced, never added.
  clock.now = 5030
  obs.handleSessionEvent('child-a', assistant({ usage: { inputTokens: 60, outputTokens: 5 } }))
  await obs.flush()
  report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.equal(report.totals.actualRequestCount, 1)
  assert.equal(report.totals.totalTokens, 65)
  assert.equal(report.totals.tokensFromEstimate, 0)
  assert.equal(report.totals.tokensFromActual, 65)
  assert.deepEqual(report.totals.tokensByCategory, { input: 60, output: 5, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.requests[0].source, 'actual')
  assert.equal(report.requests[0].totalTokens, 65)
  assert.equal(report.requests[0].atMs, 5020)
  r1Traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha', requestId: r1 })).records
  assert.equal(r1Traces.length, 2)
  assert.equal(r1Traces[0].metadata.usageSource, 'estimate')
  assert.equal(r1Traces[1].status, 'ok')
  assert.equal(r1Traces[1].metadata.usageSource, 'actual')
  assert.equal(r1Traces[1].metadata.inputTokens, 60)
  assert.equal(r1Traces[1].metadata.outputTokens, 5)
  assert.equal(r1Traces[1].metadata.cacheReadTokens, 0)
  assert.equal(r1Traces[1].metadata.cacheWriteTokens, 0)
  assert.equal('estimatedInputTokens' in r1Traces[1].metadata, false)
  assert.equal(r1Traces[1].durationMs, 20)

  // Replaying the same actual is a duplicate: recorded for audit as a trace, rejected by the ledger, no second charge.
  clock.now = 5040
  obs.handleSessionEvent('child-a', assistant({ usage: { inputTokens: 60, outputTokens: 5 } }))
  await obs.flush()
  report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.totalTokens, 65)
  assert.equal(report.totals.tokensFromActual, 65)
  let diagnostics = obs.status().diagnostics
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].code, 'usage_record_rejected')
  assert.match(diagnostics[0].message, /duplicate/)
  assert.equal(diagnostics[0].stateRoot, ws.stateRoot)
  r1Traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha', requestId: r1 })).records
  assert.equal(r1Traces.length, 3)

  // turn/end after a committed message adds neither a trace nor usage.
  clock.now = 5050
  obs.handleSessionEvent('child-a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await obs.flush()
  report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 65)
  assert.equal((await obs.queryTraces(ws.stateRoot, { teamId: 'alpha', requestId: r1 })).records.length, 3)

  // Turn 2: actual arrives first; a later estimate for the same request is ignored and never overwrites actual.
  clock.now = 5100
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: 'v'.repeat(80) } })
  clock.now = 5105
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 2, step: 1 } })
  clock.now = 5110
  obs.handleSessionEvent('child-a', { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', model: 'deepseek-chat', content: 'w'.repeat(12) }, usage: { inputTokens: 7, outputTokens: 3 } } })
  await obs.flush()
  clock.now = 5120
  obs.handleSessionEvent('child-a', { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', model: 'deepseek-chat', content: 'w'.repeat(12) } } })
  clock.now = 5130
  obs.handleSessionEvent('child-a', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await obs.flush()
  report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.totals.actualRequestCount, 2)
  assert.equal(report.totals.estimatedRequestCount, 0)
  assert.equal(report.totals.totalTokens, 75)
  assert.equal(report.totals.tokensFromActual, 75)
  assert.equal(report.totals.tokensFromEstimate, 0)
  assert.deepEqual(report.totals.tokensByCategory, { input: 67, output: 8, cacheRead: 0, cacheWrite: 0 })
  const stored2 = report.requests.find(item => item.requestId === r2)
  assert.equal(stored2.source, 'actual')
  assert.equal(stored2.totalTokens, 10)
  const r2Traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha', requestId: r2 })).records
  assert.equal(r2Traces.length, 2)
  assert.equal(r2Traces[0].metadata.usageSource, 'actual')
  assert.equal(r2Traces[1].metadata.usageSource, 'estimate')
  assert.equal(r2Traces[1].metadata.estimatedInputTokens, 20)
  assert.equal(r2Traces[1].metadata.estimatedOutputTokens, 3)
  diagnostics = obs.status().diagnostics
  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1].code, 'usage_record_rejected')
  assert.match(diagnostics[1].message, /ignored/)
  assert.deepEqual(calls.warn, [])
})

/* -------------------------------------------------------------------------- */
/* 5. Durable enforcement: notify, pause, latch, restart, resume, concurrency */
/* -------------------------------------------------------------------------- */

function enforcementDeps(ws, clock, calls, options = {}) {
  const deps = { now: () => clock.now, listRoots: () => rootsOf(ws), warn: m => calls.warn.push(m) }
  if (options.notify !== false) {
    deps.notify = async notice => {
      calls.notify.push(notice)
      if (options.onNotify) await options.onNotify(notice)
    }
  }
  if (options.pause !== false) {
    deps.pauseTeam = async context => {
      calls.pause.push(context)
      if (options.onPause) await options.onPause(context)
      const team = await readTeam(context.stateRoot, context.teamId)
      const base = team.runtimeControl ?? initialRunningRuntimeControl(clock.now)
      team.runtimeControl = { ...base, status: 'paused', revision: base.revision + 1, updatedAt: clock.now }
      await writeTeam(context.stateRoot, team)
      return { applied: true, detail: 'paused' }
    }
  }
  return deps
}

async function resumeTeam(ws, clock) {
  const team = await readTeam(ws.stateRoot, 'alpha')
  const base = team.runtimeControl ?? initialRunningRuntimeControl(clock.now)
  team.runtimeControl = { ...base, status: 'running', revision: base.revision + 1, updatedAt: clock.now }
  await writeTeam(ws.stateRoot, team)
}

function readJournal(stateRoot) {
  return JSON.parse(readFileSync(join(stateRoot, OBSERVABILITY_JOURNAL_FILE), 'utf8'))
}

test('warning notifies once; exhaustion notifies and pauses once; restart does not double-stop; explicit resume re-arms without resetting usage', async t => {
  const ws = await workspace(t, 'latch')
  const clock = { now: 100000 }
  const calls = newCalls()
  const config = { traces: { enabled: true }, budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 300 }] } }
  const obs = new RuntimeObservability(config, enforcementDeps(ws, clock, calls))
  t.after(() => obs.dispose())
  const journalPath = join(ws.stateRoot, OBSERVABILITY_JOURNAL_FILE)
  const warningNotifyId = 'usage-budget:team:alpha:alpha:warning:notify'
  const exhaustedNotifyId = 'usage-budget:team:alpha:alpha:exhausted:notify'
  const exhaustedPauseId = 'usage-budget:team:alpha:alpha:exhausted:pause'

  await sendUsage(obs, calls, clock, { input: 250, output: 5 }, 1, 1)
  assert.equal((await obs.budgetReport(ws.stateRoot)).report.summary.warning, 1)
  assert.equal(existsSync(journalPath), false)

  clock.now = 101000
  const first = await obs.pollBudgets()
  await obs.flush()
  assert.equal(first.ran, true)
  assert.deepEqual(first.failures, [])
  assert.deepEqual(first.executedActionIds, ['alpha|' + warningNotifyId])
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.pause.length, 0)
  const warningNotice = calls.notify[0]
  assert.equal(warningNotice.id, 'budget-notice:alpha:' + warningNotifyId)
  assert.equal(warningNotice.atMs, 101000)
  assert.equal(warningNotice.stateRoot, ws.stateRoot)
  assert.equal(warningNotice.teamId, 'alpha')
  assert.equal(warningNotice.actionId, warningNotifyId)
  assert.equal(warningNotice.kind, 'notify')
  assert.equal(warningNotice.budgetState, 'warning')
  assert.equal(warningNotice.scope, 'team')
  assert.equal(warningNotice.scopeId, 'alpha')
  assert.equal(warningNotice.ruleId, 'alpha')
  assert.deepEqual(warningNotice.reasons, ['token'])
  assert.equal(typeof warningNotice.summary, 'string')
  assert.ok(warningNotice.summary.length > 0)
  assert.equal(warningNotice.suggestedModel, null)
  let journal = readJournal(ws.stateRoot)
  assert.equal(journal.schema, OBSERVABILITY_JOURNAL_SCHEMA)
  assert.equal(journal.version, OBSERVABILITY_JOURNAL_VERSION)
  assert.equal(journal.teams.alpha.epoch, 1)
  assert.equal(journal.teams.alpha.latched, false)
  assert.equal(journal.teams.alpha.actions[warningNotifyId].status, 'done')
  assert.equal(journal.teams.alpha.actions[warningNotifyId].detail, 'notified')
  assert.equal(journal.teams.alpha.actions[exhaustedNotifyId], undefined)
  assert.equal(obs.status().notices.length, 1)
  let traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records
  assert.equal(traces.filter(r => r.state === 'budget-notify').length, 1)
  assert.equal(traces.find(r => r.state === 'budget-notify').status, 'ok')
  assert.equal(traces.find(r => r.state === 'budget-notify').metadata.budgetState, 'warning')
  assert.equal(traces.find(r => r.state === 'budget-notify').metadata.actionKind, 'notify')

  // Repeated polling at the same warning level never re-notifies.
  clock.now = 102000
  let result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.pause.length, 0)

  // More actual usage crosses the cap.
  clock.now = 102500
  await sendUsage(obs, calls, clock, { input: 60, output: 0 }, 1, 2)
  assert.equal((await obs.budgetReport(ws.stateRoot)).report.summary.exhausted, 1)
  clock.now = 104000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.executedActionIds, ['alpha|' + exhaustedNotifyId, 'alpha|' + exhaustedPauseId])
  assert.equal(calls.notify.length, 2)
  assert.equal(calls.pause.length, 1)
  const exhaustedNotice = calls.notify[1]
  assert.equal(exhaustedNotice.kind, 'notify')
  assert.equal(exhaustedNotice.budgetState, 'exhausted')
  assert.equal(exhaustedNotice.actionId, exhaustedNotifyId)
  assert.equal(exhaustedNotice.id, 'budget-notice:alpha:' + exhaustedNotifyId)
  const pauseContext = calls.pause[0]
  assert.equal(pauseContext.teamId, 'alpha')
  assert.equal(pauseContext.stateRoot, ws.stateRoot)
  assert.equal(pauseContext.workspacePath, ws.workspace)
  assert.equal(pauseContext.action.kind, 'pause')
  assert.equal(pauseContext.action.id, exhaustedPauseId)
  assert.equal(pauseContext.action.state, 'exhausted')
  assert.deepEqual(pauseContext.action.reasons, ['token'])
  assert.equal((await readTeam(ws.stateRoot, 'alpha')).runtimeControl.status, 'paused')
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.latched, true)
  assert.equal(journal.teams.alpha.actions[exhaustedNotifyId].status, 'done')
  assert.equal(journal.teams.alpha.actions[exhaustedPauseId].status, 'done')
  assert.equal(journal.teams.alpha.actions[exhaustedPauseId].detail, 'paused')
  assert.equal(obs.status().notices.length, 2)
  const pauseTrace = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.find(r => r.state === 'budget-pause')
  assert.equal(pauseTrace.kind, 'status')
  assert.equal(pauseTrace.status, 'ok')
  assert.equal(pauseTrace.metadata.actionKind, 'pause')
  assert.equal(pauseTrace.metadata.budgetState, 'exhausted')
  assert.equal(pauseTrace.metadata.budgetReasons, 'token')
  assert.equal(pauseTrace.metadata.detail, 'paused')

  // Polling a latched paused team again executes nothing.
  clock.now = 105000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls.notify.length, 2)
  assert.equal(calls.pause.length, 1)
  let report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 315)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.summary.exhausted, 1)
  assert.deepEqual(calls.warn, [])
  assert.deepEqual(obs.status().diagnostics, [])
  const traceCountBeforeRestart = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.length

  // Restart: durable journal + paused runtime control prevent any repeated notification, pause or charge.
  obs.dispose()
  const calls2 = newCalls()
  const obs2 = new RuntimeObservability(config, enforcementDeps(ws, clock, calls2))
  t.after(() => obs2.dispose())
  clock.now = 106000
  result = await obs2.pollBudgets()
  await obs2.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls2.notify.length, 0)
  assert.equal(calls2.pause.length, 0)
  assert.equal(calls.notify.length, 2)
  assert.equal(calls.pause.length, 1)
  assert.deepEqual(obs2.status().diagnostics, [])
  assert.deepEqual(calls2.warn, [])
  report = (await obs2.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 315)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.summary.exhausted, 1)
  assert.equal((await obs2.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.length, traceCountBeforeRestart)
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.epoch, 1)
  assert.equal(journal.teams.alpha.latched, true)

  // Explicit operator resume re-arms the latched team once: new epoch, actions applied again, usage untouched.
  await resumeTeam(ws, clock)
  clock.now = 107000
  result = await obs2.pollBudgets()
  await obs2.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.executedActionIds, ['alpha|' + exhaustedNotifyId, 'alpha|' + exhaustedPauseId])
  assert.equal(calls2.notify.length, 1)
  assert.equal(calls2.pause.length, 1)
  assert.equal(calls2.notify[0].budgetState, 'exhausted')
  assert.equal(calls2.notify[0].id, 'budget-notice:alpha:' + exhaustedNotifyId)
  assert.equal((await readTeam(ws.stateRoot, 'alpha')).runtimeControl.status, 'paused')
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.epoch, 2)
  assert.equal(journal.teams.alpha.latched, true)
  assert.deepEqual(Object.keys(journal.teams.alpha.actions).sort(), [exhaustedNotifyId, exhaustedPauseId].sort())
  report = (await obs2.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 315)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.summary.exhausted, 1)
  traces = (await obs2.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records
  const rearmed = traces.filter(r => r.state === 'budget-rearmed')
  assert.equal(rearmed.length, 1)
  assert.equal(rearmed[0].status, 'ok')
  assert.equal(rearmed[0].kind, 'status')
  assert.equal(rearmed[0].teamId, 'alpha')
  assert.deepEqual(rearmed[0].metadata, { epoch: 2, reason: 'explicit-resume' })
  assert.equal(traces.filter(r => r.state === 'budget-notify').length, 3)
  assert.equal(traces.filter(r => r.state === 'budget-notify' && r.metadata.budgetState === 'warning').length, 1)
  assert.equal(traces.filter(r => r.state === 'budget-pause').length, 2)
  assert.equal(traces.length, traceCountBeforeRestart + 3)

  // Once paused again the second epoch stays latched.
  clock.now = 108000
  result = await obs2.pollBudgets()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls2.notify.length, 1)
  assert.equal(calls2.pause.length, 1)
  assert.deepEqual(calls2.warn, [])
  assert.deepEqual(obs2.status().diagnostics, [])

  // A second restart after the resumed pause is again inert.
  obs2.dispose()
  const calls3 = newCalls()
  const obs3 = new RuntimeObservability(config, enforcementDeps(ws, clock, calls3))
  t.after(() => obs3.dispose())
  clock.now = 109000
  result = await obs3.pollBudgets()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls3.notify.length, 0)
  assert.equal(calls3.pause.length, 0)
  assert.equal(readJournal(ws.stateRoot).teams.alpha.epoch, 2)
  report = (await obs3.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 315)
  assert.equal(report.totals.requestCount, 2)
})

test('concurrent budget polls cannot double-execute an exhausted pause', async t => {
  const ws = await workspace(t, 'concurrent')
  const clock = { now: 100000 }
  const calls = newCalls()
  let release
  const gateOpen = new Promise(resolve => { release = resolve })
  let entered
  const reachedPause = new Promise(resolve => { entered = resolve })
  const config = { traces: { enabled: true }, budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100 }] } }
  const deps = enforcementDeps(ws, clock, calls, {
    onPause: async () => { entered(); await gateOpen },
  })
  const obs = new RuntimeObservability(config, deps)
  t.after(() => { release(); obs.dispose() })
  await sendUsage(obs, calls, clock, { input: 120, output: 0 }, 1, 1)

  const firstPromise = obs.pollBudgets(100100)
  assert.equal(await waitFor(() => calls.pause.length === 1), true)
  const second = await obs.pollBudgets(100200)
  assert.equal(second.ran, false)
  assert.equal(second.reason, 'poll_in_progress')
  assert.deepEqual(second.executedActionIds, [])
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.pause.length, 1)
  await reachedPause
  release()
  const first = await firstPromise
  await obs.flush()
  assert.equal(first.ran, true)
  assert.deepEqual(first.failures, [])
  const notifyId = 'usage-budget:team:alpha:alpha:exhausted:notify'
  const pauseId = 'usage-budget:team:alpha:alpha:exhausted:pause'
  assert.deepEqual(first.executedActionIds, ['alpha|' + notifyId, 'alpha|' + pauseId])
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.pause.length, 1)
  const journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.latched, true)
  assert.equal(journal.teams.alpha.actions[notifyId].status, 'done')
  assert.equal(journal.teams.alpha.actions[pauseId].status, 'done')
  assert.equal((await readTeam(ws.stateRoot, 'alpha')).runtimeControl.status, 'paused')

  const third = await obs.pollBudgets(100300)
  await obs.flush()
  assert.deepEqual(third.executedActionIds, [])
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.pause.length, 1)
  const report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 120)
  assert.equal(report.totals.requestCount, 1)
  const traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records
  assert.equal(traces.filter(r => r.state === 'budget-notify').length, 1)
  assert.equal(traces.filter(r => r.state === 'budget-pause').length, 1)
  assert.deepEqual(calls.warn, [])
  assert.deepEqual(obs.status().diagnostics, [])
})

/* -------------------------------------------------------------------------- */
/* 6. Other supported enforcement actions                                     */
/* -------------------------------------------------------------------------- */

test('exhausted stop action runs stopTeam once, latches and survives restart', async t => {
  const ws = await workspace(t, 'stop')
  const clock = { now: 100000 }
  const calls = newCalls()
  const config = { traces: { enabled: true }, budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100, onExhausted: ['notify', 'stop'] }] } }
  const stopTeam = async context => {
    calls.stop.push(context)
    const team = await readTeam(context.stateRoot, context.teamId)
    team.halted = true
    await writeTeam(context.stateRoot, team)
    return { applied: true, detail: 'stopped' }
  }
  const obs = new RuntimeObservability(config, { ...enforcementDeps(ws, clock, calls), stopTeam })
  t.after(() => obs.dispose())
  await sendUsage(obs, calls, clock, { input: 120, output: 0 }, 1, 1)
  clock.now = 101000
  let result = await obs.pollBudgets()
  await obs.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.failures, [])
  const notifyId = 'usage-budget:team:alpha:alpha:exhausted:notify'
  const stopId = 'usage-budget:team:alpha:alpha:exhausted:stop'
  assert.deepEqual(result.executedActionIds, ['alpha|' + notifyId, 'alpha|' + stopId])
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.stop.length, 1)
  assert.equal(calls.pause.length, 0)
  const context = calls.stop[0]
  assert.equal(context.teamId, 'alpha')
  assert.equal(context.stateRoot, ws.stateRoot)
  assert.equal(context.workspacePath, ws.workspace)
  assert.equal(context.action.kind, 'stop')
  assert.equal(context.action.id, stopId)
  assert.equal(context.action.state, 'exhausted')
  assert.deepEqual(context.action.reasons, ['token'])
  assert.equal((await readTeam(ws.stateRoot, 'alpha')).halted, true)
  let journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.latched, true)
  assert.equal(journal.teams.alpha.actions[stopId].status, 'done')
  assert.equal(journal.teams.alpha.actions[stopId].detail, 'stopped')
  const stopTrace = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.find(r => r.state === 'budget-stop')
  assert.equal(stopTrace.kind, 'status')
  assert.equal(stopTrace.status, 'ok')
  assert.equal(stopTrace.metadata.actionKind, 'stop')
  assert.equal(stopTrace.metadata.budgetState, 'exhausted')
  assert.equal(stopTrace.metadata.detail, 'stopped')

  clock.now = 102000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls.stop.length, 1)
  assert.equal(calls.notify.length, 1)
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.latched, true)
  assert.equal(journal.teams.alpha.epoch, 1)

  const calls2 = newCalls()
  const obs2 = new RuntimeObservability(config, {
    ...enforcementDeps(ws, clock, calls2),
    stopTeam: async context => { calls2.stop.push(context); return { applied: true, detail: 'stopped' } },
  })
  t.after(() => obs2.dispose())
  clock.now = 103000
  result = await obs2.pollBudgets()
  await obs2.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls2.stop.length, 0)
  assert.equal(calls2.notify.length, 0)
  assert.equal(readJournal(ws.stateRoot).teams.alpha.latched, true)
  const report = (await obs2.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 120)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.summary.exhausted, 1)
  assert.deepEqual(calls2.warn, [])
  assert.deepEqual(obs2.status().diagnostics, [])
})

test('exhausted downgrade_model invokes the model hook with the suggested model once and stays done across restart', async t => {
  const ws = await workspace(t, 'downgrade')
  const clock = { now: 100000 }
  const calls = newCalls()
  const config = {
    traces: { enabled: true },
    budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100, onWarning: [], onExhausted: ['downgrade_model'], downgradeModel: 'deepseek-lite' }] },
  }
  const downgradeModel = async context => { calls.downgrade.push(context); return { applied: true, detail: 'downgraded' } }
  const obs = new RuntimeObservability(config, { ...enforcementDeps(ws, clock, calls), downgradeModel })
  t.after(() => obs.dispose())
  await sendUsage(obs, calls, clock, { input: 120, output: 0 }, 1, 1)
  clock.now = 101000
  let result = await obs.pollBudgets()
  await obs.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.failures, [])
  const actionId = 'usage-budget:team:alpha:alpha:exhausted:downgrade_model'
  assert.deepEqual(result.executedActionIds, ['alpha|' + actionId])
  assert.equal(calls.downgrade.length, 1)
  assert.equal(calls.notify.length, 0)
  assert.equal(calls.pause.length, 0)
  const context = calls.downgrade[0]
  assert.equal(context.teamId, 'alpha')
  assert.equal(context.stateRoot, ws.stateRoot)
  assert.equal(context.workspacePath, ws.workspace)
  assert.equal(context.model, 'deepseek-lite')
  assert.equal(context.action.kind, 'downgrade_model')
  assert.equal(context.action.id, actionId)
  assert.equal(context.action.suggestedModel, 'deepseek-lite')
  assert.equal(context.action.state, 'exhausted')
  assert.deepEqual(context.action.reasons, ['token'])
  let journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.latched, false)
  assert.equal(journal.teams.alpha.epoch, 1)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'done')
  assert.equal(journal.teams.alpha.actions[actionId].detail, 'downgraded')
  const trace = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.find(r => r.state === 'budget-downgrade_model')
  assert.equal(trace.kind, 'status')
  assert.equal(trace.status, 'ok')
  assert.equal(trace.metadata.actionKind, 'downgrade_model')
  assert.equal(trace.metadata.suggestedModel, 'deepseek-lite')
  assert.equal(trace.metadata.budgetState, 'exhausted')
  assert.equal(trace.metadata.budgetRuleId, 'alpha')
  assert.equal(trace.metadata.detail, 'downgraded')

  clock.now = 102000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls.downgrade.length, 1)
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.epoch, 1)
  assert.equal(journal.teams.alpha.latched, false)

  obs.dispose()
  const calls2 = newCalls()
  const obs2 = new RuntimeObservability(config, {
    ...enforcementDeps(ws, clock, calls2),
    downgradeModel: async context => { calls2.downgrade.push(context); return { applied: true, detail: 'downgraded' } },
  })
  t.after(() => obs2.dispose())
  clock.now = 103000
  result = await obs2.pollBudgets()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls2.downgrade.length, 0)
  assert.equal(calls2.notify.length, 0)
  const report = (await obs2.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 120)
  assert.equal(report.summary.exhausted, 1)
  assert.deepEqual(calls2.warn, [])
})

test('a downgrade that could not be applied is journaled skipped and retried until it succeeds', async t => {
  const ws = await workspace(t, 'downgrade-retry')
  const clock = { now: 100000 }
  const calls = newCalls()
  const config = {
    traces: { enabled: true },
    budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100, onWarning: [], onExhausted: ['downgrade_model'], downgradeModel: 'deepseek-lite' }] },
  }
  let invocation = 0
  const deps = enforcementDeps(ws, clock, calls)
  deps.downgradeModel = async context => {
    calls.downgrade.push(context)
    invocation += 1
    return invocation === 1 ? { applied: false, detail: 'model_unavailable' } : { applied: true, detail: 'downgraded' }
  }
  const obs = new RuntimeObservability(config, deps)
  t.after(() => obs.dispose())
  await sendUsage(obs, calls, clock, { input: 120, output: 0 }, 1, 1)
  const actionId = 'usage-budget:team:alpha:alpha:exhausted:downgrade_model'

  clock.now = 101000
  let result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, ['alpha|' + actionId])
  assert.deepEqual(result.failures, [])
  assert.equal(calls.downgrade.length, 1)
  let journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'skipped')
  assert.equal(journal.teams.alpha.actions[actionId].detail, 'model_unavailable')
  assert.equal(journal.teams.alpha.latched, false)
  let traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.filter(r => r.state === 'budget-downgrade_model')
  assert.equal(traces.length, 1)
  assert.equal(traces[0].status, 'skipped')
  assert.equal(traces[0].metadata.detail, 'model_unavailable')
  assert.equal(traces[0].metadata.actionKind, 'downgrade_model')
  assert.equal(traces[0].metadata.suggestedModel, 'deepseek-lite')
  assert.deepEqual(obs.status().diagnostics, [])

  clock.now = 102000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, ['alpha|' + actionId])
  assert.deepEqual(result.failures, [])
  assert.equal(calls.downgrade.length, 2)
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'done')
  assert.equal(journal.teams.alpha.actions[actionId].detail, 'downgraded')
  traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.filter(r => r.state === 'budget-downgrade_model')
  assert.equal(traces.length, 2)
  assert.deepEqual(traces.map(r => r.status), ['skipped', 'ok'])

  clock.now = 103000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls.downgrade.length, 2)
  const report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 120)
  assert.deepEqual(calls.warn, [])
})

test('a downgrade without an executor is skipped and remains pending rather than silently done', async t => {
  const ws = await workspace(t, 'downgrade-missing')
  const clock = { now: 100000 }
  const calls = newCalls()
  const config = {
    traces: { enabled: true },
    budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100, onWarning: [], onExhausted: ['downgrade_model'], downgradeModel: 'deepseek-lite' }] },
  }
  // enforcementDeps provides notify and pause hooks intentionally; no downgradeModel hook exists here.
  const obs = new RuntimeObservability(config, enforcementDeps(ws, clock, calls))
  t.after(() => obs.dispose())
  await sendUsage(obs, calls, clock, { input: 120, output: 0 }, 1, 1)
  const actionId = 'usage-budget:team:alpha:alpha:exhausted:downgrade_model'
  clock.now = 101000
  let result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, ['alpha|' + actionId])
  assert.deepEqual(result.failures, [])
  let journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'skipped')
  assert.equal(journal.teams.alpha.actions[actionId].detail, 'executor_unavailable')
  assert.equal(journal.teams.alpha.latched, false)
  let traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.filter(r => r.state === 'budget-downgrade_model')
  assert.equal(traces.length, 1)
  assert.equal(traces[0].status, 'skipped')
  assert.equal(traces[0].metadata.detail, 'executor_unavailable')
  assert.equal(traces[0].metadata.suggestedModel, 'deepseek-lite')
  assert.equal(calls.notify.length, 0)
  assert.equal(calls.pause.length, 0)
  assert.deepEqual(obs.status().diagnostics, [])
  assert.deepEqual(calls.warn, [])

  clock.now = 102000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, ['alpha|' + actionId])
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'skipped')
  assert.equal(journal.teams.alpha.actions[actionId].detail, 'executor_unavailable')
  traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.filter(r => r.state === 'budget-downgrade_model')
  assert.equal(traces.length, 2)
  assert.deepEqual(traces.map(r => r.status), ['skipped', 'skipped'])
  const report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 120)
  assert.deepEqual(calls.warn, [])
})

test('an executor exception is journaled failed with an action_failed diagnostic and never retried in the epoch', async t => {
  const ws = await workspace(t, 'downgrade-throw')
  const clock = { now: 100000 }
  const calls = newCalls()
  const config = {
    traces: { enabled: true },
    budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 100, onWarning: [], onExhausted: ['downgrade_model'], downgradeModel: 'deepseek-lite' }] },
  }
  const deps = enforcementDeps(ws, clock, calls)
  deps.downgradeModel = async context => {
    calls.downgrade.push(context)
    throw new Error('picker exploded')
  }
  const obs = new RuntimeObservability(config, deps)
  t.after(() => obs.dispose())
  await sendUsage(obs, calls, clock, { input: 120, output: 0 }, 1, 1)
  const actionId = 'usage-budget:team:alpha:alpha:exhausted:downgrade_model'
  clock.now = 101000
  let result = await obs.pollBudgets()
  await obs.flush()
  assert.equal(result.ran, true)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.executedActionIds, ['alpha|' + actionId])
  assert.equal(calls.downgrade.length, 1)
  let journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'failed')
  assert.equal(journal.teams.alpha.actions[actionId].detail, 'picker exploded')
  assert.equal(journal.teams.alpha.latched, false)
  let traces = (await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })).records.filter(r => r.state === 'budget-downgrade_model')
  assert.equal(traces.length, 1)
  assert.equal(traces[0].kind, 'status')
  assert.equal(traces[0].status, 'error')
  assert.equal(traces[0].metadata.actionKind, 'downgrade_model')
  assert.equal(traces[0].metadata.budgetState, 'exhausted')
  assert.equal(traces[0].metadata.detail, 'picker exploded')
  const diagnostics = obs.status().diagnostics
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].code, 'action_failed')
  assert.match(diagnostics[0].message, /downgrade_model: picker exploded/)
  assert.equal(diagnostics[0].stateRoot, ws.stateRoot)
  assert.ok(calls.warn.some(message => message.includes('action_failed')))

  clock.now = 102000
  result = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(result.executedActionIds, [])
  assert.equal(calls.downgrade.length, 1)
  journal = readJournal(ws.stateRoot)
  assert.equal(journal.teams.alpha.actions[actionId].status, 'failed')
  assert.equal(obs.status().diagnostics.length, 1)
  const report = (await obs.budgetReport(ws.stateRoot)).report
  assert.equal(report.totals.totalTokens, 120)
})

/* -------------------------------------------------------------------------- */
/* 7. Authenticated read/export routes                                        */
/* -------------------------------------------------------------------------- */

async function routeFixture(t) {
  const ws = await workspace(t, 'routes')
  const clock = { now: 200000 }
  const calls = newCalls()
  const config = {
    traces: { enabled: true },
    budgets: { budgets: [{ scope: 'team', id: 'alpha', maxTokens: 300 }] },
    projectId: 'proj-1',
  }
  const secrets = {
    user: 'ROUTE_USER_SECRET_' + 'u'.repeat(120),
    args: JSON.stringify({ token: 'ROUTE_TOOL_ARGS_SECRET' }),
    result: 'ROUTE_TOOL_RESULT_SECRET_' + 'r'.repeat(60),
    answer: 'ROUTE_ASSISTANT_SECRET_' + 'a'.repeat(80),
  }
  const obs = new RuntimeObservability(config, enforcementDeps(ws, clock, calls))
  t.after(() => obs.dispose())
  obs.handleSessionEvent('child-a', { type: 'request/context', data: { model: 'deepseek-chat', provider: 'deepseek-official' } })
  obs.handleSessionEvent('child-a', { type: 'user/message', data: { content: secrets.user } })
  clock.now = 200001
  obs.handleSessionEvent('child-a', { type: 'step/start', data: { turn: 1, step: 1 } })
  clock.now = 200002
  obs.handleSessionEvent('child-a', { type: 'tool/call', data: { callId: 'call-9', name: 'read_file', arguments: secrets.args } })
  clock.now = 200010
  obs.handleSessionEvent('child-a', { type: 'tool/result', data: { message: { toolCallId: 'call-9', name: 'read_file', content: secrets.result } } })
  clock.now = 200020
  obs.handleSessionEvent('child-a', { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', model: 'deepseek-chat', content: secrets.answer }, usage: { inputTokens: 250, outputTokens: 5 } } })
  await obs.flush()
  clock.now = 201000
  const poll = await obs.pollBudgets()
  await obs.flush()
  assert.deepEqual(poll.executedActionIds, ['alpha|usage-budget:team:alpha:alpha:warning:notify'])
  const resolveTeamTarget = (sessionId, teamId) => {
    if (teamId !== 'alpha') return undefined
    if (sessionId !== 'child-a' && sessionId !== 'captain-1') return undefined
    return { workspace: ws.workspace, stateRoot: ws.stateRoot }
  }
  return { ws, clock, calls, config, secrets, obs, resolveTeamTarget, r1: traceRequestId('child-a', 1, 1) }
}

const mainQ = '?sessionId=child-a&teamId=alpha'

test('observability routes enforce authentication on both endpoints across legacy and admitted-peer hosts', async t => {
  const { obs, resolveTeamTarget, ws } = await routeFixture(t)
  const h = makeRouteHarness(obs, resolveTeamTarget)
  assert.deepEqual(h.routes.map(route => route.path).sort(), [OBSERVABILITY_ROUTE_PATH, OBSERVABILITY_EXPORT_ROUTE_PATH].sort())
  assert.ok(h.routes.every(route => route.kind === 'exact' && route.auth === 'required'))
  const exportTracesQ = OBSERVABILITY_EXPORT_ROUTE_PATH + mainQ
  const statusQ = OBSERVABILITY_ROUTE_PATH + mainQ + '&view=status'

  // Missing connection: fail closed on both routes.
  h.setGate(undefined)
  let r = await h.call('GET', statusQ)
  assert.equal(r.status, 503)
  assert.deepEqual(r.json(), { error: 'authentication unavailable' })
  assert.equal(r.headers['cache-control'], 'no-store')
  r = await h.call('GET', exportTracesQ)
  assert.equal(r.status, 503)
  assert.deepEqual(r.json(), { error: 'authentication unavailable' })

  // Legacy gate rejections.
  h.setGate({ requestRejection: () => 401 })
  r = await h.call('GET', statusQ)
  assert.equal(r.status, 401)
  assert.deepEqual(r.json(), { error: 'unauthorized' })
  r = await h.call('GET', exportTracesQ)
  assert.equal(r.status, 401)
  h.setGate({ requestRejection: () => 403 })
  r = await h.call('GET', statusQ)
  assert.equal(r.status, 403)
  assert.deepEqual(r.json(), { error: 'forbidden' })
  r = await h.call('GET', exportTracesQ)
  assert.equal(r.status, 403)

  // A throwing/missing admit implementation is unavailable, not open.
  h.setGate({ admit() { throw new Error('cordis guard') } })
  r = await h.call('GET', statusQ)
  assert.equal(r.status, 503)
  h.setGate({})
  r = await h.call('GET', statusQ)
  assert.equal(r.status, 503)

  // Legacy gate admitting the request.
  h.setGate(allowGate)
  r = await h.call('GET', statusQ)
  assert.equal(r.status, 200)
  assert.equal(r.json().teamId, 'alpha')
  h.setGate({ admit: () => ({ peer: ownerPeer }) })
  r = await h.call('GET', OBSERVABILITY_ROUTE_PATH + mainQ)
  assert.equal(r.status, 200)

  // Harness 0.2.3+ admitted peers: owner allowed even when the legacy gate is unavailable.
  h.setGate(undefined)
  r = await h.call('GET', statusQ, ownerPeer)
  assert.equal(r.status, 200)
  r = await h.call('GET', exportTracesQ, ownerPeer)
  assert.equal(r.status, 200)
  r = await h.call('GET', OBSERVABILITY_ROUTE_PATH + mainQ, { principal: { kind: 'owner' } })
  assert.equal(r.status, 200)
  const guest = { principal: { kind: 'guest' } }
  r = await h.call('GET', statusQ, guest)
  assert.equal(r.status, 403)
  assert.deepEqual(r.json(), { error: 'forbidden' })
  r = await h.call('GET', exportTracesQ, guest)
  assert.equal(r.status, 403)
  const controller = new AbortController()
  controller.abort()
  const aborted = { principal: { kind: 'owner' }, signal: controller.signal }
  r = await h.call('GET', statusQ, aborted)
  assert.equal(r.status, 401)
  assert.deepEqual(r.json(), { error: 'unauthorized' })
  r = await h.call('GET', exportTracesQ, aborted)
  assert.equal(r.status, 401)
  assert.equal(existsSync(join(ws.stateRoot, OBSERVABILITY_LEDGER_FILE)), true)
  assert.deepEqual(h.warnings, [])
})

test('observability routes reject malformed queries, wrong methods and unknown teams with stable errors', async t => {
  const { obs, resolveTeamTarget, ws } = await routeFixture(t)
  const h = makeRouteHarness(obs, resolveTeamTarget)
  h.setGate(allowGate)
  const main = OBSERVABILITY_ROUTE_PATH
  const exp = OBSERVABILITY_EXPORT_ROUTE_PATH
  const expectError = async (method, url, status, code, message) => {
    const r = await h.call(method, url)
    assert.equal(r.status, status, url)
    assert.match(r.headers['content-type'], /^application\/json/)
    assert.equal(r.headers['cache-control'], 'no-store')
    const body = r.json()
    assert.equal(body.code, code, url)
    if (message !== undefined) assert.equal(body.error, message, url)
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error'])
    assert.equal(/\n\s+at\s/.test(r.text), false, 'error response leaked a stack')
    return body
  }
  await expectError('GET', main + '?teamId=alpha', 400, 'invalid_request', 'sessionId and teamId are required')
  await expectError('GET', main + '?sessionId=child-a', 400, 'invalid_request', 'sessionId and teamId are required')
  await expectError('GET', main, 400, 'invalid_request', 'sessionId and teamId are required')
  await expectError('GET', main + '?sessionId=' + 's'.repeat(257) + '&teamId=alpha', 400, 'invalid_request', 'sessionId or teamId is too long')
  await expectError('GET', main + '?sessionId=child-a&teamId=' + 't'.repeat(161), 400, 'invalid_request', 'sessionId or teamId is too long')
  await expectError('GET', main + '?sessionId=child-a&teamId=beta', 404, 'team_not_found', 'team not found for this caller')
  await expectError('GET', main + '?sessionId=outsider&teamId=alpha', 404, 'team_not_found', 'team not found for this caller')
  await expectError('GET', main + mainQ + '&view=secrets', 400, 'invalid_request', 'view must be overview, status, traces or budget')
  await expectError('GET', main + mainQ + '&kinds=model,bogus', 400, 'invalid_request', 'kinds contains unsupported value "bogus"')
  await expectError('GET', main + mainQ + '&statuses=unknown', 400, 'invalid_request', 'statuses contains unsupported value "unknown"')
  await expectError('GET', main + mainQ + '&kinds=' + Array.from({ length: 33 }, () => 'model').join(','), 400, 'invalid_request', 'kinds must be a comma separated list of at most 32 values')
  await expectError('GET', main + mainQ + '&memberId=' + 'm'.repeat(257), 400, 'invalid_request', 'memberId exceeds 256 characters')
  await expectError('GET', main + mainQ + '&taskId=' + 't'.repeat(257), 400, 'invalid_request', 'taskId exceeds 256 characters')
  await expectError('GET', main + mainQ + '&cursor=' + 'c'.repeat(600), 400, 'invalid_request', 'cursor exceeds 256 characters')
  await expectError('GET', main + mainQ + '&limit=0', 400, 'invalid_request', 'limit must be an integer between 1 and 1000')
  await expectError('GET', main + mainQ + '&limit=1001', 400, 'invalid_request', 'limit must be an integer between 1 and 1000')
  await expectError('GET', main + mainQ + '&limit=abc', 400, 'invalid_request', 'limit must be an integer')
  await expectError('GET', main + mainQ + '&from=-1', 400, 'invalid_request')
  await expectError('GET', main + mainQ + '&afterSeq=xyz', 400, 'invalid_request')
  await expectError('POST', main + mainQ, 405, 'method_not_allowed', 'method not allowed')
  let r = await h.call('POST', main + mainQ)
  assert.equal(r.headers.allow, 'GET')
  await expectError('POST', exp + mainQ, 405, 'method_not_allowed', 'method not allowed')
  r = await h.call('POST', exp + mainQ)
  assert.equal(r.headers.allow, 'GET')
  await expectError('GET', exp + mainQ + '&format=zip', 400, 'invalid_request', 'format must be traces or budget')
  await expectError('GET', exp + '?teamId=alpha', 400, 'invalid_request', 'sessionId and teamId are required')
  await expectError('GET', exp + mainQ + '&kinds=bogus', 400, 'invalid_request', 'kinds contains unsupported value "bogus"')
  await expectError('GET', exp + mainQ + '&limit=0', 400, 'invalid_request')
  await expectError('GET', exp + '?sessionId=child-a&teamId=beta', 404, 'team_not_found', 'team not found for this caller')
  assert.equal(existsSync(join(ws.stateRoot, OBSERVABILITY_JOURNAL_FILE)), true)
  assert.deepEqual(h.warnings, [])
})

test('observability views return scoped status, filtered paginated traces and durable budget reports', async t => {
  const { ws, obs, resolveTeamTarget, secrets, r1 } = await routeFixture(t)
  const h = makeRouteHarness(obs, resolveTeamTarget)
  h.setGate(allowGate)
  const main = OBSERVABILITY_ROUTE_PATH
  const q = extra => main + mainQ + extra

  // status only
  let r = await h.call('GET', q('&view=status'))
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(r.headers['cache-control'], 'no-store')
  let body = r.json()
  assert.equal(body.schema, OBSERVABILITY_SCHEMA)
  assert.equal(body.version, OBSERVABILITY_VERSION)
  assert.equal(body.teamId, 'alpha')
  assert.equal(body.stateRoot, ws.stateRoot)
  assert.equal(typeof body.generatedAtMs, 'number')
  assert.equal(body.status.tracing.enabled, true)
  assert.equal(body.status.tracing.dir, 'traces')
  assert.equal(body.status.budgets.enabled, true)
  assert.equal(body.status.budgets.lastPollAtMs, 201000)
  assert.equal(body.status.budgets.evaluations[ws.stateRoot].state, 'warning')
  assert.deepEqual(body.status.diagnostics, [])
  assert.equal(body.status.notices.length, 1)
  assert.equal('traces' in body, false)
  assert.equal('budget' in body, false)

  // default view is overview and combines the three sections
  r = await h.call('GET', q(''))
  assert.equal(r.status, 200)
  body = r.json()
  assert.deepEqual(Object.keys(body).sort(), ['budget', 'generatedAtMs', 'schema', 'stateRoot', 'status', 'teamId', 'traces', 'version'])
  assert.equal(body.teamId, 'alpha')
  assert.equal(body.stateRoot, ws.stateRoot)
  assert.equal(body.status.tracing.enabled, true)
  assert.equal(body.status.budgets.enabled, true)
  assert.deepEqual(body.status.diagnostics, [])
  assert.equal(body.status.notices.length, 1)
  assert.equal(body.status.notices[0].teamId, 'alpha')
  assert.equal(body.status.notices[0].kind, 'notify')
  assert.equal(body.traces.enabled, true)
  assert.equal(body.traces.records.length, 4)
  assert.equal(body.traces.nextCursor, null)
  assert.equal(body.traces.hasMore, false)
  assert.equal(typeof body.traces.diagnostics.segmentsScanned, 'number')
  assert.equal(body.budget.enabled, true)
  assert.equal(body.budget.schema, OBSERVABILITY_SCHEMA)
  assert.equal(body.budget.stateRoot, ws.stateRoot)
  assert.equal(body.budget.projectId, 'proj-1')
  assert.equal(body.budget.ledgerFile, OBSERVABILITY_LEDGER_FILE)
  assert.equal(body.budget.report.state, 'warning')
  assert.equal(body.budget.report.totals.totalTokens, 255)
  assert.equal(body.budget.report.totals.requestCount, 1)
  assert.equal(body.budget.report.totals.actualRequestCount, 1)
  assert.equal(body.budget.report.totals.tokensByCategory.input, 250)
  assert.equal(body.budget.report.requests[0].requestId, r1)
  for (const secret of Object.values(secrets)) assert.equal(r.text.includes(secret), false, 'route response leaked content')
  for (const marker of ['ROUTE_USER_SECRET', 'ROUTE_TOOL_ARGS_SECRET', 'ROUTE_TOOL_RESULT_SECRET', 'ROUTE_ASSISTANT_SECRET']) {
    assert.equal(r.text.includes(marker), false, 'route response leaked ' + marker)
  }
  const allRecords = body.traces.records
  assert.equal(allRecords.length, 4)

  // traces view is excluded from status/budget payloads and supports correlation filters
  r = await h.call('GET', q('&view=traces'))
  assert.equal(r.status, 200)
  body = r.json()
  assert.equal(body.traces.enabled, true)
  assert.equal(body.traces.records.length, 4)
  assert.equal('status' in body, false)
  assert.equal('budget' in body, false)

  const filtered = async extra => {
    const res = await h.call('GET', q('&view=traces&' + extra))
    assert.equal(res.status, 200, extra)
    return res.json().traces
  }
  let page = await filtered('kinds=model&statuses=ok&memberId=alice&requestId=' + encodeURIComponent(r1))
  assert.equal(page.records.length, 1)
  assert.equal(page.records[0].kind, 'model')
  assert.equal(page.records[0].status, 'ok')
  assert.equal(page.records[0].teamId, 'alpha')
  assert.equal(page.records[0].memberId, 'alice')
  assert.equal(page.records[0].taskId, 't1')
  assert.equal(page.records[0].attemptId, 'att-a1')
  assert.equal(page.records[0].requestId, r1)
  assert.equal(page.records[0].model, 'deepseek-chat')
  assert.equal(page.records[0].provider, 'deepseek-official')
  assert.equal(page.records[0].metadata.usageSource, 'actual')
  assert.deepEqual(page.records[0].metadata, { phase: 'message', usageSource: 'actual', outputChars: secrets.answer.length, inputTokens: 250, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })

  page = await filtered('kinds=model,tool')
  assert.equal(page.records.length, 3)
  assert.deepEqual(page.records.map(record => record.kind).sort(), ['model', 'tool', 'tool'])
  page = await filtered('statuses=pending')
  assert.equal(page.records.length, 1)
  assert.equal(page.records[0].kind, 'tool')
  assert.equal(page.records[0].spanId, 'call-9')
  assert.equal(page.records[0].parentSpanId, r1)
  page = await filtered('memberId=bob')
  assert.equal(page.records.length, 0)
  page = await filtered('kinds=approval')
  assert.equal(page.records.length, 0)
  page = await filtered('taskId=t1&attemptId=att-a1')
  assert.equal(page.records.length, 3)
  assert.ok(page.records.every(record => record.kind !== 'status'))
  page = await filtered('spanId=call-9')
  assert.equal(page.records.length, 2)
  assert.ok(page.records.every(record => record.spanId === 'call-9'))
  page = await filtered('from=200010&to=200020')
  assert.deepEqual(page.records.map(record => record.at), [200010, 200020])
  page = await filtered('kinds=status&statuses=ok')
  assert.equal(page.records.length, 1)
  assert.equal(page.records[0].state, 'budget-notify')
  page = await filtered('statuses=ok&statuses=cancelled')
  assert.equal(page.records.length, 3)
  assert.ok(page.records.every(record => record.status === 'ok'))
  assert.equal((await filtered('statuses=cancelled')).records.length, 0)
  page = await filtered('afterSeq=' + allRecords[1].seq)
  assert.equal(page.records.length, 2)
  assert.ok(page.records.every(record => record.seq > allRecords[1].seq))

  // cursor pagination walks the full ordered sequence
  const firstPage = await filtered('limit=2')
  assert.equal(firstPage.records.length, 2)
  assert.equal(firstPage.hasMore, true)
  assert.equal(typeof firstPage.nextCursor, 'string')
  const secondPage = await filtered('limit=2&cursor=' + encodeURIComponent(firstPage.nextCursor))
  assert.equal(secondPage.records.length, 2)
  assert.equal(secondPage.hasMore, false)
  assert.equal(secondPage.nextCursor, null)
  const walked = [...firstPage.records, ...secondPage.records]
  assert.deepEqual(walked.map(record => record.seq), allRecords.map(record => record.seq))
  const limited = await filtered('limit=1')
  assert.equal(limited.records.length, 1)
  assert.equal(limited.hasMore, true)
  assert.equal(limited.records[0].seq, allRecords[0].seq)

  // budget view
  r = await h.call('GET', q('&view=budget'))
  assert.equal(r.status, 200)
  body = r.json()
  assert.equal(body.budget.enabled, true)
  assert.equal(body.budget.stateRoot, ws.stateRoot)
  assert.equal(body.budget.projectId, 'proj-1')
  assert.equal(body.budget.ledgerFile, OBSERVABILITY_LEDGER_FILE)
  assert.equal(body.budget.report.state, 'warning')
  assert.equal(body.budget.report.totals.totalTokens, 255)
  assert.equal(body.budget.report.summary.warning, 1)
  assert.equal(body.budget.report.activeDay.length, 10)
  assert.equal(typeof body.budget.generatedAtMs, 'number')
  assert.equal('traces' in body, false)
  assert.equal('status' in body, false)
  assert.equal(r.text.includes('ROUTE_'), false)
})

test('observability exports return authenticated attachments with exact headers and canonical content', async t => {
  const { ws, obs, resolveTeamTarget, secrets, r1, clock } = await routeFixture(t)
  const h = makeRouteHarness(obs, resolveTeamTarget)
  h.setGate(allowGate)
  const exp = OBSERVABILITY_EXPORT_ROUTE_PATH

  // Default export format is the canonical trace bundle.
  let r = await h.call('GET', exp + mainQ)
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(r.headers['cache-control'], 'no-store')
  assert.equal(r.headers['content-disposition'], 'attachment; filename="agent-teams-alpha-trace-bundle.json"')
  assert.equal(r.headers['x-agent-teams-trace-events'], '4')
  assert.equal(r.headers['x-agent-teams-trace-schema-version'], String(OBSERVABILITY_VERSION))
  const bundle = JSON.parse(r.text)
  assert.equal(bundle.schema, 'agent-teams-trace-bundle')
  assert.equal(bundle.version, 1)
  assert.equal(bundle.eventCount, 4)
  assert.equal(bundle.events.length, 4)
  const page = await obs.queryTraces(ws.stateRoot, { teamId: 'alpha' })
  assert.deepEqual(bundle.events.map(event => event.seq), page.records.map(record => record.seq))
  assert.ok(bundle.events.every(event => event.teamId === 'alpha'))
  for (const marker of ['ROUTE_USER_SECRET', 'ROUTE_TOOL_ARGS_SECRET', 'ROUTE_TOOL_RESULT_SECRET', 'ROUTE_ASSISTANT_SECRET', ...Object.values(secrets)]) {
    assert.equal(r.text.includes(marker), false, 'trace export leaked content')
  }
  // The exported bundle verifies against its own digest through the public verifier.
  const { verifyTraceBundle, parseTraceBundle, TRACE_BUNDLE_SCHEMA } = await import('../lib/trace-store.js')
  assert.equal(bundle.schema, TRACE_BUNDLE_SCHEMA)
  assert.equal(verifyTraceBundle(r.text), true)
  assert.deepEqual(parseTraceBundle(r.text).digest, bundle.digest)

  // Export accepts the same trace filters.
  r = await h.call('GET', exp + mainQ + '&kinds=model')
  assert.equal(r.status, 200)
  assert.equal(r.headers['x-agent-teams-trace-events'], '1')
  const filteredBundle = JSON.parse(r.text)
  assert.equal(filteredBundle.eventCount, 1)
  assert.equal(filteredBundle.events.length, 1)
  assert.equal(filteredBundle.events[0].requestId, r1)
  assert.equal(filteredBundle.events[0].metadata.usageSource, 'actual')
  r = await h.call('GET', exp + mainQ + '&memberId=alice&taskId=t1&statuses=ok')
  assert.equal(r.status, 200)
  assert.equal(r.headers['x-agent-teams-trace-events'], '2')

  // Budget report export is canonical single-line JSON with trailing newline and attachment headers.
  r = await h.call('GET', exp + mainQ + '&format=budget')
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(r.headers['cache-control'], 'no-store')
  assert.equal(r.headers['content-disposition'], 'attachment; filename="agent-teams-alpha-budget-report.json"')
  assert.equal('x-agent-teams-trace-events' in r.headers, false)
  const expectedText = await obs.exportBudgetReport(ws.stateRoot)
  assert.equal(r.text, expectedText)
  assert.equal(r.text.endsWith('}\n'), true)
  const report = JSON.parse(r.text)
  assert.equal(report.schema, 'agent-teams-usage-budget-report')
  assert.equal(report.state, 'warning')
  assert.equal(report.summary.warning, 1)
  assert.equal(report.totals.totalTokens, 255)
  assert.equal(report.totals.requestCount, 1)
  assert.equal(report.totals.actualRequestCount, 1)
  assert.equal(report.requests[0].requestId, r1)
  assert.equal(report.generatedAtMs, clock.now)
  assert.deepEqual(report, (await obs.budgetReport(ws.stateRoot)).report)
  assert.equal(r.text.includes('ROUTE_'), false)
})

test('routes report disabled tracing/budgets as unavailable without touching workspace state', async t => {
  const ws = await workspace(t, 'route-disabled')
  const clock = { now: 1000 }
  const obs = new RuntimeObservability(undefined, { now: () => clock.now, listRoots: () => rootsOf(ws) })
  t.after(() => obs.dispose())
  const h = makeRouteHarness(obs, (sessionId, teamId) => teamId === 'alpha' && sessionId === 'child-a' ? { workspace: ws.workspace, stateRoot: ws.stateRoot } : undefined)
  h.setGate(allowGate)
  const main = OBSERVABILITY_ROUTE_PATH
  const exp = OBSERVABILITY_EXPORT_ROUTE_PATH
  let r = await h.call('GET', main + mainQ + '&view=traces')
  assert.equal(r.status, 200)
  let body = r.json()
  assert.equal(body.traces.enabled, false)
  assert.deepEqual(body.traces.records, [])
  assert.equal(body.traces.nextCursor, null)
  assert.equal(body.traces.hasMore, false)
  r = await h.call('GET', main + mainQ + '&view=budget')
  assert.equal(r.status, 200)
  assert.deepEqual(r.json().budget, { enabled: false })
  r = await h.call('GET', main + mainQ)
  assert.equal(r.status, 200)
  body = r.json()
  assert.equal(body.status.tracing.enabled, false)
  assert.equal(body.status.budgets.enabled, false)
  assert.deepEqual(body.status.diagnostics, [])
  assert.deepEqual(body.status.notices, [])
  assert.equal(body.traces.enabled, false)
  assert.deepEqual(body.traces.records, [])
  assert.deepEqual(body.budget, { enabled: false })

  r = await h.call('GET', exp + mainQ)
  assert.equal(r.status, 404)
  assert.deepEqual(r.json(), { code: 'trace_export_unavailable', error: 'tracing is not enabled for this AgentTeams runtime' })
  r = await h.call('GET', exp + mainQ + '&format=budget')
  assert.equal(r.status, 404)
  assert.deepEqual(r.json(), { code: 'budget_export_unavailable', error: 'usage budgets are not configured for this workspace' })
  assert.deepEqual(readdirSync(ws.stateRoot), ['alpha'])
  assert.deepEqual(h.warnings, [])
})

test('routes map storage and ledger failures to bounded HTTP errors without leaking internals', async t => {
  const { ws, obs, resolveTeamTarget } = await routeFixture(t)
  const main = OBSERVABILITY_ROUTE_PATH
  const exp = OBSERVABILITY_EXPORT_ROUTE_PATH
  const stub = overrides => ({
    status: () => obs.status(),
    queryTraces: async (...args) => obs.queryTraces(...args),
    exportTraces: async (...args) => obs.exportTraces(...args),
    budgetReport: async (...args) => obs.budgetReport(...args),
    exportBudgetReport: async (...args) => obs.exportBudgetReport(...args),
    ...overrides,
  })
  const invoke = async (overrides, method, url) => {
    const h = makeRouteHarness(stub(overrides), resolveTeamTarget)
    h.setGate(allowGate)
    const r = await h.call(method, url)
    return { ...r, warnings: h.warnings }
  }
  const assertMapped = async (overrides, method, url, status, code, messagePattern, warnCode) => {
    const r = await invoke(overrides, method, url)
    assert.equal(r.status, status, code)
    assert.match(r.headers['content-type'], /^application\/json/)
    assert.equal(r.headers['cache-control'], 'no-store')
    const body = r.json()
    assert.equal(body.code, code)
    assert.equal(typeof body.error, 'string')
    assert.match(body.error, messagePattern)
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error'])
    assert.equal(/\n\s+at\s/.test(r.text), false, 'mapped error leaked a stack')
    if (warnCode !== undefined) {
      assert.equal(r.warnings.length, 1)
      assert.ok(r.warnings[0].includes(warnCode), 'unexpected warning: ' + r.warnings[0])
    } else {
      assert.deepEqual(r.warnings, [])
    }
    return r
  }

  // TraceStoreError mapping
  await assertMapped({ queryTraces: async () => { throw new TraceStoreError('invalid_event', 'trace record is malformed') } }, 'GET', main + mainQ + '&view=traces', 409, 'invalid_event', /^trace record is malformed$/)
  await assertMapped({ queryTraces: async () => { throw new TraceStoreError('invalid_query', 'cursor belongs to another store') } }, 'GET', main + mainQ + '&view=traces', 400, 'invalid_query', /^cursor belongs to another store$/)
  await assertMapped({ queryTraces: async () => { throw new TraceStoreError('lock_timeout', 'trace store lock timed out') } }, 'GET', main + mainQ + '&view=traces', 503, 'lock_timeout', /^trace store lock timed out$/)
  await assertMapped({ exportTraces: async () => { throw new TraceStoreError('invalid_bundle', 'bundle digest mismatch') } }, 'GET', exp + mainQ, 400, 'invalid_bundle', /^bundle digest mismatch$/)
  await assertMapped({ exportTraces: async () => { throw new TraceStoreError('lock_timeout', 'trace store lock timed out') } }, 'GET', exp + mainQ, 503, 'lock_timeout', /^trace store lock timed out$/)
  await assertMapped({ exportTraces: async () => { throw new TraceStoreError('event_too_large', 'event exceeds limit') } }, 'GET', exp + mainQ, 409, 'event_too_large', /^event exceeds limit$/)

  // UsageBudgetLedgerError mapping: bounded generic message, never ledger internals.
  const budgetPattern = code => new RegExp('^durable budget state is unavailable \\(' + code + '\\); state was left untouched$')
  let r = await assertMapped({ budgetReport: async () => { throw new UsageBudgetLedgerError('config_mismatch', 'SECRET_LEDGER_PATH config differs') } }, 'GET', main + mainQ + '&view=budget', 409, 'budget_config_mismatch', budgetPattern('config_mismatch'), 'budget_config_mismatch')
  assert.equal(r.text.includes('SECRET_LEDGER_PATH'), false)
  assert.equal(r.warnings[0], 'agent-teams: observability request failed: budget_config_mismatch')
  await assertMapped({ budgetReport: async () => { throw new UsageBudgetLedgerError('invalid_input', 'SECRET_INPUT bad now') } }, 'GET', main + mainQ + '&view=budget', 400, 'budget_invalid_input', budgetPattern('invalid_input'), 'budget_invalid_input')
  await assertMapped({ budgetReport: async () => { throw new UsageBudgetLedgerError('lock_timeout', 'SECRET_LOCK lock file busy') } }, 'GET', main + mainQ + '&view=budget', 503, 'budget_lock_timeout', budgetPattern('lock_timeout'), 'budget_lock_timeout')
  r = await assertMapped({ exportBudgetReport: async () => { throw new UsageBudgetLedgerError('invalid_state', 'SECRET_STATE corrupt ledger body') } }, 'GET', exp + mainQ + '&format=budget', 409, 'budget_invalid_state', budgetPattern('invalid_state'), 'budget_invalid_state')
  assert.equal(r.text.includes('SECRET_STATE'), false)
  assert.equal(r.warnings[0], 'agent-teams: observability export failed: budget_invalid_state')

  // Unexpected errors become an opaque 500; internals and thrown messages never reach body or logs.
  r = await assertMapped({ queryTraces: async () => { throw new Error('SQLITE_SECRET_PATH at /tmp/db.sqlite line 42') } }, 'GET', main + mainQ + '&view=traces', 500, 'internal_error', /^observability request failed$/, 'internal_error')
  assert.equal(r.text.includes('SQLITE_SECRET_PATH'), false)
  assert.equal(r.warnings.some(message => message.includes('SQLITE_SECRET_PATH')), false)
  assert.equal(r.warnings[0], 'agent-teams: observability request failed: internal_error')
  r = await assertMapped({ exportTraces: async () => { throw new Error('BUNDLE_SECRET_INTERNAL at chunk 9') } }, 'GET', exp + mainQ, 500, 'internal_error', /^observability request failed$/, 'internal_error')
  assert.equal(r.text.includes('BUNDLE_SECRET_INTERNAL'), false)
  assert.equal(r.warnings.some(message => message.includes('BUNDLE_SECRET_INTERNAL')), false)
  assert.equal(r.warnings[0], 'agent-teams: observability export failed: internal_error')
  r = await assertMapped({ budgetReport: async () => { throw new Error('LEDGER_SECRET_INTERNAL at line 7') } }, 'GET', main + mainQ + '&view=budget', 500, 'internal_error', /^observability request failed$/, 'internal_error')
  assert.equal(r.text.includes('LEDGER_SECRET_INTERNAL'), false)
  assert.equal(r.warnings.some(message => message.includes('LEDGER_SECRET_INTERNAL')), false)

  // The real runtime is untouched by the stubbed handlers.
  assert.equal((await obs.budgetReport(ws.stateRoot)).report.totals.totalTokens, 255)
})
