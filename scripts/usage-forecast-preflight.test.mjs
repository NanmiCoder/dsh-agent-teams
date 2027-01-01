import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// These tests run the TypeScript sources directly. The existing ledger suite
// (scripts/usage-budget-ledger.test.mjs) provides full cross-process lock
// serialization coverage; this suite covers adapters, forecast and preflight.
const adapters = await import(new URL('../src/usage-adapters.ts', import.meta.url).href)
const forecastModule = await import(new URL('../src/usage-forecast-preflight.ts', import.meta.url).href)
const ledgerModule = await import(new URL('../src/usage-budget-ledger.ts', import.meta.url).href)
const { UsageAdapterError, normalizeHostAssistantUsage, normalizeProviderUsageEvent, isNormalizedActualUsage, isUsageActualProvenance, USAGE_PROVENANCE_VERSION } = adapters
const { UsageForecastError, forecastUsage, decideUsagePreflight, USAGE_FORECAST_NOTICE, USAGE_PREFLIGHT_NOTICE } = forecastModule
const { UsageBudgetLedger, UsageBudgetLedgerError } = ledgerModule

const ROOT = await mkdtemp(join(tmpdir(), 'agent-teams-usage-forecast-test-'))
after(async () => { await rm(ROOT, { recursive: true, force: true }) })
const T0 = Date.UTC(2026, 5, 15, 12, 0, 0)
const T_LATE = Date.UTC(2026, 5, 15, 23, 30, 0)
const HOUR = 3_600_000
const RATES = {
  a: { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 1.5 },
  b: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 },
  free: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 },
}

async function fresh(name, config, options = {}) {
  const dir = await mkdtemp(join(ROOT, name + '-'))
  const filePath = join(dir, 'usage-state.json')
  const ledger = await UsageBudgetLedger.open({ filePath, ...(config === undefined ? {} : { config }), ...options })
  return { dir, filePath, ledger }
}
function bucket(list, key) {
  const found = list.find((entry) => entry.key === key)
  assert.ok(found, 'missing forecast bucket ' + String(key))
  return found
}
function scope(forecast, kind, id) {
  const found = forecast.scopes.find((entry) => entry.scope === kind && entry.scopeId === id)
  assert.ok(found, 'missing forecast scope ' + kind + ':' + id)
  return found
}
function adapterError(fn, code, field, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof UsageAdapterError, 'expected UsageAdapterError, got ' + String(error))
    assert.equal(error.code, code)
    if (field !== undefined) assert.equal(error.field, field)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}
function assertDecision(decision, expected) {
  assert.equal(decision.verdict, expected.verdict)
  assert.equal(decision.allowed, expected.verdict !== 'block')
  assert.equal(decision.code, expected.code)
  assert.equal(decision.schema, 'agent-teams-usage-preflight')
  assert.equal(decision.version, 1)
  assert.equal(decision.basis, USAGE_PREFLIGHT_NOTICE)
  if (expected.reasons !== undefined) assert.deepEqual(decision.reasons.map((reason) => reason.code), expected.reasons)
  if (expected.scopes !== undefined) assert.deepEqual(decision.scopes.map((entry) => entry.scope + ':' + entry.scopeId), expected.scopes)
}

test('trusted usage adapters: host and provider accounting, provenance and malformed events', () => {
  // Synthetic fixtures shaped like the documented host/provider accounting.
  const host = normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1350, cacheReadTokens: 120, cacheWriteTokens: 30, reasoningTokens: 50 } })
  assert.ok(host)
  assert.deepEqual(host.tokens, { input: 1000, output: 200, cacheRead: 120, cacheWrite: 30 })
  assert.deepEqual(host.provenance, { authority: 'host', event: 'assistant/message', schemaVersion: USAGE_PROVENANCE_VERSION })
  assert.equal(isNormalizedActualUsage(host), true)
  assert.equal(isNormalizedActualUsage(structuredClone(host)), false, 'a structural clone is not a trusted observation')
  assert.equal(isNormalizedActualUsage({ tokens: host.tokens, provenance: host.provenance }), false)
  assert.equal(isNormalizedActualUsage(null), false)
  assert.equal(Object.isFrozen(host.tokens), true)
  assert.equal(isUsageActualProvenance(host.provenance), true)
  assert.equal(isUsageActualProvenance({ authority: 'host', event: 'openai.chat.completions', schemaVersion: 1 }), false)
  assert.equal(isUsageActualProvenance({ authority: 'provider', event: 'assistant/message', schemaVersion: 1 }), false)
  assert.equal(isUsageActualProvenance({ authority: 'provider', event: 'openai.chat.completions', schemaVersion: 2 }), false)
  assert.equal(isUsageActualProvenance({ authority: 'provider', event: 'openai.chat.completions', schemaVersion: 1, extra: true }), false)
  assert.equal(isUsageActualProvenance(null), false)
  assert.equal(normalizeHostAssistantUsage('tool/result', { usage: 'not inspected for another event' }), undefined)
  assert.equal(normalizeHostAssistantUsage('assistant/message', {}), undefined)
  assert.equal(normalizeHostAssistantUsage('assistant/message', { usage: undefined }), undefined)
  const minimalHost = normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 0, outputTokens: 0 } })
  assert.ok(minimalHost)
  assert.deepEqual(minimalHost.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

  adapterError(() => normalizeHostAssistantUsage(null, {}), 'invalid_event', 'eventType')
  adapterError(() => normalizeHostAssistantUsage('', {}), 'invalid_event', 'eventType')
  adapterError(() => normalizeHostAssistantUsage('assistant/message', null), 'invalid_usage', 'eventData', /plain object/)
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: null }), 'invalid_usage', 'usage')
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 1 } }), 'invalid_usage', 'usage.outputTokens', /required/)
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: -1, outputTokens: 1 } }), 'invalid_usage', 'usage.inputTokens')
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 1.5, outputTokens: 1 } }), 'invalid_usage', 'usage.inputTokens')
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: '1', outputTokens: 1 } }), 'invalid_usage', 'usage.inputTokens')
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 1, outputTokens: 1, extra: 1 } }), 'invalid_usage', 'usage.extra', /unknown field/)
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 3 } }), 'invalid_usage', 'usage.totalTokens', /sum of disjoint/)
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 2 } }), 'invalid_usage', 'usage.reasoningTokens', /already part of output/)
  adapterError(() => normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 } }), 'invalid_usage', 'usage', /safe integer range/)

  const openaiChat = normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 300 }, completion_tokens_details: { reasoning_tokens: 80 } } })
  assert.deepEqual(openaiChat.tokens, { input: 700, output: 200, cacheRead: 300, cacheWrite: 0 })
  assert.deepEqual(openaiChat.provenance, { authority: 'provider', event: 'openai.chat.completions', schemaVersion: 1 })
  const openaiResponses = normalizeProviderUsageEvent({ provider: 'openai', usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200, input_tokens_details: { cached_tokens: 400 }, output_tokens_details: { reasoning_tokens: 50 } } })
  assert.deepEqual(openaiResponses.tokens, { input: 600, output: 200, cacheRead: 400, cacheWrite: 0 })
  assert.deepEqual(openaiResponses.provenance, { authority: 'provider', event: 'openai.responses', schemaVersion: 1 })
  const anthropic = normalizeProviderUsageEvent({ provider: 'anthropic', usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 30, cache_read_input_tokens: 120 } })
  assert.deepEqual(anthropic.tokens, { input: 100, output: 200, cacheRead: 120, cacheWrite: 30 }, 'Anthropic cache fields are disjoint; reasoning stays in output')
  assert.deepEqual(anthropic.provenance, { authority: 'provider', event: 'anthropic.messages', schemaVersion: 1 })
  for (const observation of [openaiChat, openaiResponses, anthropic]) {
    assert.equal(isNormalizedActualUsage(observation), true)
    assert.equal(isNormalizedActualUsage(structuredClone(observation)), false)
    assert.equal(Object.isFrozen(observation.provenance), true)
  }

  adapterError(() => normalizeProviderUsageEvent(null), 'invalid_event', 'event')
  adapterError(() => normalizeProviderUsageEvent({ provider: 'google', usage: {} }), 'invalid_event', 'event.provider')
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: {}, extra: true }), 'invalid_usage', 'event.extra')
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: null }), 'invalid_usage', 'event.usage')
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 10 } }), 'invalid_usage', 'event.usage.completion_tokens', /required/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 11 } } }), 'invalid_usage', 'event.usage.prompt_tokens_details.cached_tokens', /cannot exceed prompt_tokens/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 10, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 3 } } }), 'invalid_usage', 'event.usage.completion_tokens_details.reasoning_tokens', /cannot exceed completion_tokens/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 13 } }), 'invalid_usage', 'event.usage.total_tokens', /must equal prompt_tokens \+ completion_tokens/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 10, completion_tokens: 2, extra: 1 } }), 'invalid_usage', 'event.usage.extra', /unknown field/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 11 } } }), 'invalid_usage', 'event.usage.input_tokens_details.cached_tokens', /cannot exceed input_tokens/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 11 } }), 'invalid_usage', 'event.usage.total_tokens', /must equal input_tokens \+ output_tokens/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: -1, completion_tokens: 2 } }), 'invalid_usage', 'event.usage.prompt_tokens')
  adapterError(() => normalizeProviderUsageEvent({ provider: 'openai', usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 2 } }), 'invalid_usage', 'event.usage', /safe integer range/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'anthropic', usage: { input_tokens: 10 } }), 'invalid_usage', 'event.usage.output_tokens', /required/)
  adapterError(() => normalizeProviderUsageEvent({ provider: 'anthropic', usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: -1 } }), 'invalid_usage', 'event.usage.cache_read_input_tokens')
  adapterError(() => normalizeProviderUsageEvent({ provider: 'anthropic', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } }), 'invalid_usage', 'event.usage.total_tokens', /unknown field/)
})
async function assertLedgerError(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof UsageBudgetLedgerError, 'expected UsageBudgetLedgerError, got ' + String(error))
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

test('recordActual requires minted provenance and reconciles an estimate in one durable locked pass', async () => {
  const { filePath, ledger } = await fresh('actuals', { modelRates: RATES })
  const base = { requestId: 'req-r1', model: 'a', atMs: T0 + 60_000, teamId: 'team-actual', projectId: 'proj-a', memberId: 'm1' }
  const estimate = await ledger.record({ requestId: 'req-r1', source: 'estimate', model: 'a', atMs: T0 - 60_000, teamId: 'team-actual', projectId: 'proj-a', memberId: 'm1', tokens: { input: 1000, output: 100 } })
  assert.equal(estimate.code, 'recorded')
  assert.equal(estimate.request.source, 'estimate')
  assert.equal(estimate.request.memberId, 'm1')
  assert.equal(estimate.request.provenance, undefined)
  const afterEstimate = await readFile(filePath, 'utf8')

  const hostObs = normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 500, outputTokens: 250, totalTokens: 750 } })
  assert.ok(hostObs)
  const handBuilt = { tokens: { input: 500, output: 250, cacheRead: 0, cacheWrite: 0 }, provenance: { authority: 'host', event: 'assistant/message', schemaVersion: 1 } }
  for (const usage of [handBuilt, structuredClone(hostObs), undefined, null, { ...hostObs }]) {
    await assertLedgerError(ledger.recordActual({ ...base, usage }), 'invalid_event', /normalized trusted host or provider event/)
  }
  await assertLedgerError(ledger.recordActual({ ...base, usage: hostObs, source: 'actual' }), 'invalid_event', /unknown field "source"/)
  await assertLedgerError(ledger.recordActual({ ...base, usage: hostObs, tokens: hostObs.tokens }), 'invalid_event', /unknown field "tokens"/)
  await assertLedgerError(ledger.recordActual(null), 'invalid_event', /plain object/)
  await assertLedgerError(ledger.recordActual({ ...base, teamId: ' ', usage: hostObs }), 'invalid_event', /teamId/)
  assert.equal(await readFile(filePath, 'utf8'), afterEstimate, 'rejected actual observations never mutate the ledger')

  const reconciled = await ledger.recordActual({ ...base, usage: hostObs })
  assert.equal(reconciled.accepted, true)
  assert.equal(reconciled.duplicate, false)
  assert.equal(reconciled.code, 'reconciled')
  assert.equal(reconciled.request.source, 'actual')
  assert.equal(reconciled.request.atMs, T0 - 60_000, 'estimate accounting time is preserved')
  assert.equal(reconciled.request.updatedAtMs, T0 + 60_000)
  assert.deepEqual(reconciled.request.tokens, { input: 500, output: 250, cacheRead: 0, cacheWrite: 0 })
  assert.equal(reconciled.request.totalTokens, 750)
  assert.equal(reconciled.request.memberId, 'm1')
  assert.deepEqual(reconciled.request.provenance, { authority: 'host', event: 'assistant/message', schemaVersion: 1 })
  const afterActual = await readFile(filePath, 'utf8')

  const duplicate = await ledger.recordActual({ ...base, atMs: T0 + 120_000, usage: hostObs })
  assert.equal(duplicate.accepted, false)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.code, 'duplicate')
  assert.equal(duplicate.request.updatedAtMs, T0 + 60_000, 'a duplicate returns the existing authoritative actual')
  assert.deepEqual(duplicate.request.provenance, { authority: 'host', event: 'assistant/message', schemaVersion: 1 })
  assert.equal(await readFile(filePath, 'utf8'), afterActual)
  const otherObs = normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 501, outputTokens: 250 } })
  const conflict = await ledger.recordActual({ ...base, atMs: T0 + 180_000, usage: otherObs })
  assert.equal(conflict.accepted, false)
  assert.equal(conflict.duplicate, false)
  assert.equal(conflict.code, 'conflict')
  assert.match(conflict.message, /a different actual already exists for this request; recorded actual is authoritative/)
  assert.equal(conflict.request.totalTokens, 750)
  assert.equal(await readFile(filePath, 'utf8'), afterActual)

  const responseObs = normalizeProviderUsageEvent({ provider: 'openai', usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200, input_tokens_details: { cached_tokens: 400 }, output_tokens_details: { reasoning_tokens: 50 } } })
  const r2 = { requestId: 'req-r2', model: 'a', atMs: T0, teamId: 'team-actual', projectId: 'proj-a', memberId: 'm2', usage: responseObs }
  const recorded = await ledger.recordActual(r2)
  assert.equal(recorded.code, 'recorded')
  assert.equal(recorded.request.source, 'actual')
  assert.deepEqual(recorded.request.tokens, { input: 600, output: 200, cacheRead: 400, cacheWrite: 0 })
  assert.deepEqual(recorded.request.provenance, { authority: 'provider', event: 'openai.responses', schemaVersion: 1 })
  assert.equal(recorded.request.memberId, 'm2')
  const lateEstimate = await ledger.record({ requestId: 'req-r2', source: 'estimate', model: 'a', atMs: T0 + 5000, teamId: 'team-actual', projectId: 'proj-a', memberId: 'm2', tokens: { input: 1 } })
  assert.equal(lateEstimate.accepted, false)
  assert.equal(lateEstimate.code, 'ignored')
  assert.match(lateEstimate.message, /actual is authoritative/)
  assert.equal(lateEstimate.request.totalTokens, 1200)
  assert.equal(lateEstimate.request.atMs, T0)

  await ledger.record({ requestId: 'req-r3', source: 'estimate', model: 'a', atMs: T0 - 1000, teamId: 'team-actual', projectId: 'proj-a', memberId: 'm3', tokens: { input: 10 } })
  const memberMismatch = await ledger.recordActual({ requestId: 'req-r3', model: 'a', atMs: T0, teamId: 'team-actual', projectId: 'proj-a', memberId: 'm4', usage: normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 9, outputTokens: 1 } }) })
  assert.equal(memberMismatch.code, 'conflict')
  assert.match(memberMismatch.message, /memberId does not match the existing request attribution \(m3\); refusing to move usage between member scopes/)
  assert.equal(memberMismatch.request.memberId, 'm3')
  assert.equal(memberMismatch.request.source, 'estimate')
  assert.deepEqual(memberMismatch.request.tokens, { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 })
  const actualMemberMismatch = await ledger.recordActual({ ...r2, memberId: 'm9' })
  assert.equal(actualMemberMismatch.code, 'conflict')
  assert.match(actualMemberMismatch.message, /memberId does not match the existing request attribution \(m2\)/)
  assert.equal(actualMemberMismatch.request.memberId, 'm2')
  assert.deepEqual(actualMemberMismatch.request.provenance, { authority: 'provider', event: 'openai.responses', schemaVersion: 1 })
  const projectMismatch = await ledger.recordActual({ ...r2, projectId: 'proj-other' })
  assert.equal(projectMismatch.code, 'conflict')
  assert.match(projectMismatch.message, /projectId does not match the existing request attribution \(proj-a\); refusing to move usage between project scopes/)
  assert.equal(projectMismatch.request.projectId, 'proj-a')

  // A member attributed at estimate time stays attributed when actual arrives without one; and vice versa.
  await ledger.record({ requestId: 'req-r4', source: 'estimate', model: 'a', atMs: T0 - 2000, teamId: 'team-actual', memberId: 'm5', tokens: { input: 40 } })
  const keptMember = await ledger.recordActual({ requestId: 'req-r4', model: 'a', atMs: T0, teamId: 'team-actual', usage: hostObs })
  assert.equal(keptMember.code, 'reconciled')
  assert.equal(keptMember.request.memberId, 'm5')
  assert.equal(keptMember.request.projectId, null)
  await ledger.record({ requestId: 'req-r5', source: 'estimate', model: 'a', atMs: T0 - 2000, teamId: 'team-actual', tokens: { input: 40 } })
  const adoptedMember = await ledger.recordActual({ requestId: 'req-r5', model: 'a', atMs: T0, teamId: 'team-actual', memberId: 'm6', usage: hostObs })
  assert.equal(adoptedMember.code, 'reconciled')
  assert.equal(adoptedMember.request.memberId, 'm6')

  const manual = await ledger.record({ requestId: 'manual-1', source: 'actual', model: 'a', atMs: T0 - 30_000, teamId: 'legacy', tokens: { input: 50 } })
  assert.equal(manual.code, 'recorded')
  assert.equal(manual.request.source, 'actual')
  assert.equal(manual.request.provenance, undefined, 'legacy manual actuals are never retroactively stamped with provenance')
  assert.equal(manual.request.memberId, undefined)

  const reopened = await UsageBudgetLedger.open({ filePath })
  const report = await reopened.report(T0 + HOUR)
  const byId = (id) => report.requests.find((entry) => entry.requestId === id)
  assert.equal(byId('req-r1').source, 'actual')
  assert.equal(byId('req-r1').memberId, 'm1')
  assert.equal(byId('req-r1').totalTokens, 750)
  assert.deepEqual(byId('req-r1').provenance, { authority: 'host', event: 'assistant/message', schemaVersion: 1 })
  assert.deepEqual(byId('req-r2').provenance, { authority: 'provider', event: 'openai.responses', schemaVersion: 1 })
  assert.equal(byId('req-r2').memberId, 'm2')
  assert.equal(byId('req-r4').memberId, 'm5')
  assert.equal(byId('req-r5').memberId, 'm6')
  assert.equal(byId('manual-1').provenance, undefined)
  assert.equal(report.requests.length, 6, 'reconciliation replaces in place; duplicate/conflicting actuals never append')
  const forecast = await reopened.forecast(T0 + HOUR)
  assert.deepEqual(forecast.groups.member.map((entry) => entry.key), ['m1', 'm2', 'm3', 'm5', 'm6', null])
})
test('forecastUsage: member/team/project/day burn rate, exact projection, incomplete lower bounds and day horizon caps', async () => {
  const config = {
    modelRates: RATES,
    budgets: [
      { scope: 'team', id: 'team-a', maxTokens: 4000 },
      { scope: 'team', id: 'team-b', maxTokens: 1000 },
      { scope: 'project', id: 'proj-x', maxTokens: 5000, maxCostUsd: 0.01 },
      { scope: 'project', id: 'proj-y', maxTokens: 500 },
      { scope: 'day', id: 'default', maxTokens: 4500 },
    ],
  }
  const { filePath, ledger } = await fresh('forecast', config)
  // Mixed estimated and trusted actual usage. All values are synthetic fixtures.
  assert.equal((await ledger.record({ requestId: 'est-1', source: 'estimate', model: 'a', atMs: T0 - 2 * HOUR, teamId: 'team-a', projectId: 'proj-x', memberId: 'alice', tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100 } })).code, 'recorded')
  const hostObs = normalizeHostAssistantUsage('assistant/message', { usage: { inputTokens: 500, outputTokens: 250, totalTokens: 750 } })
  assert.equal((await ledger.recordActual({ requestId: 'act-1', model: 'b', atMs: T0 - HOUR, teamId: 'team-a', projectId: 'proj-y', memberId: 'alice', usage: hostObs })).code, 'recorded')
  const anthropicObs = normalizeProviderUsageEvent({ provider: 'anthropic', usage: { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 25 } })
  assert.equal((await ledger.recordActual({ requestId: 'prov-1', model: 'a', atMs: T0 - HOUR, teamId: 'team-b', usage: anthropicObs })).code, 'recorded')
  const chatObs = normalizeProviderUsageEvent({ provider: 'openai', usage: { prompt_tokens: 600, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 100 } } })
  assert.equal((await ledger.recordActual({ requestId: 'unp-1', model: 'b', atMs: T0 - 30 * 60_000, teamId: 'team-a', projectId: 'proj-x', memberId: 'bob', usage: chatObs })).code, 'recorded')
  // Exactly windowMs old: outside the rolling recent window.
  assert.equal((await ledger.record({ requestId: 'old-1', source: 'estimate', model: 'free', atMs: T0 - 24 * HOUR, teamId: 'team-old', projectId: 'proj-old', memberId: 'zoe', tokens: { input: 10000 } })).code, 'recorded')

  const forecast = await ledger.forecast(T0)
  assert.equal(forecast.schema, 'agent-teams-usage-forecast')
  assert.equal(forecast.version, 1)
  assert.equal(forecast.generatedAtMs, T0)
  assert.equal(forecast.activeDay, '2026-06-15')
  assert.equal(forecast.windowMs, 86_400_000)
  assert.equal(forecast.horizonMs, 86_400_000)
  assert.equal(forecast.currency, 'USD')
  assert.equal(forecast.basis, USAGE_FORECAST_NOTICE)
  assert.match(forecast.basis, /planning estimates, not measured future usage or billed amounts/)
  assert.match(forecast.costNotice, /never billed amounts/)

  const totals = forecast.totals
  assert.equal(totals.dimension, 'total')
  assert.equal(totals.key, null)
  assert.equal(totals.observed.requestCount, 4)
  assert.equal(totals.observed.actualRequestCount, 3)
  assert.equal(totals.observed.estimatedRequestCount, 1)
  assert.deepEqual(totals.observed.tokensByCategory, { input: 2200, output: 950, cacheRead: 350, cacheWrite: 125 })
  assert.equal(totals.observed.totalTokens, 3625)
  assert.equal(totals.observed.tokensFromActual, 1825)
  assert.equal(totals.observed.tokensFromEstimate, 1800)
  assert.equal(totals.observed.pricedTokens, 3525)
  assert.equal(totals.observed.unpricedTokens, 100)
  assert.deepEqual(totals.observed.cost, {
    kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: 0.0111125, exactUsd: '0.0111125',
    ratesConfigured: true, complete: false, lowerBound: true, incompleteReasons: ['estimated_usage', 'unpriced_tokens'],
    unpricedTokens: 100, pricedTokens: 3525, estimatedRequestCount: 1, actualRequestCount: 3,
  })
  assert.equal(totals.tokensPerHour, '151.041667')
  assert.equal(totals.costUsdPerHour, '0.000463')
  assert.equal(totals.projectedTokens, '3625')
  assert.equal(totals.projectedTokensValue, 3625)
  assert.deepEqual(totals.projectedCost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', exactUsd: '0.011113', valueUsd: 0.011113, complete: false, lowerBound: true, unpricedTokens: '100' })

  // Member buckets: attributed, unpriced, and unattributed (null sorts last).
  assert.deepEqual(forecast.groups.member.map((entry) => entry.key), ['alice', 'bob', null])
  const alice = bucket(forecast.groups.member, 'alice')
  assert.equal(alice.dimension, 'member')
  assert.equal(alice.observed.requestCount, 2)
  assert.equal(alice.observed.actualRequestCount, 1)
  assert.equal(alice.observed.estimatedRequestCount, 1)
  assert.deepEqual(alice.observed.tokensByCategory, { input: 1500, output: 750, cacheRead: 200, cacheWrite: 100 })
  assert.equal(alice.observed.totalTokens, 2550)
  assert.equal(alice.observed.cost.exactUsd, '0.00875')
  assert.equal(alice.observed.cost.complete, false)
  assert.equal(alice.observed.cost.lowerBound, false)
  assert.deepEqual(alice.observed.cost.incompleteReasons, ['estimated_usage'])
  assert.equal(alice.tokensPerHour, '106.25')
  assert.equal(alice.costUsdPerHour, '0.000365')
  assert.equal(alice.projectedTokens, '2550')
  assert.equal(alice.projectedTokensValue, 2550)
  assert.deepEqual(alice.projectedCost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', exactUsd: '0.00875', valueUsd: 0.00875, complete: false, lowerBound: false, unpricedTokens: '0' })
  const bob = bucket(forecast.groups.member, 'bob')
  assert.deepEqual(bob.observed.tokensByCategory, { input: 500, output: 100, cacheRead: 100, cacheWrite: 0 })
  assert.equal(bob.observed.actualRequestCount, 1)
  assert.equal(bob.observed.estimatedRequestCount, 0)
  assert.equal(bob.observed.pricedTokens, 600)
  assert.equal(bob.observed.unpricedTokens, 100)
  assert.equal(bob.observed.cost.exactUsd, '0.0009')
  assert.equal(bob.observed.cost.complete, false, 'missing cache-read rate makes USD a lower bound')
  assert.equal(bob.observed.cost.lowerBound, true)
  assert.deepEqual(bob.observed.cost.incompleteReasons, ['unpriced_tokens'])
  assert.equal(bob.tokensPerHour, '29.166667')
  assert.equal(bob.costUsdPerHour, '0.000038')
  assert.deepEqual(bob.projectedCost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', exactUsd: '0.0009', valueUsd: 0.0009, complete: false, lowerBound: true, unpricedTokens: '100' })
  const unattributed = bucket(forecast.groups.member, null)
  assert.equal(unattributed.observed.totalTokens, 375)
  assert.equal(unattributed.observed.actualRequestCount, 1)
  assert.equal(unattributed.observed.cost.exactUsd, '0.0014625')
  assert.equal(unattributed.observed.cost.complete, true)
  assert.equal(unattributed.costUsdPerHour, '0.000061')
  assert.equal(unattributed.projectedTokens, '375')
  assert.equal(unattributed.projectedCost.exactUsd, '0.001463')
  assert.equal(unattributed.projectedCost.complete, true)

  assert.deepEqual(forecast.groups.team.map((entry) => entry.key), ['team-a', 'team-b'])
  const teamA = bucket(forecast.groups.team, 'team-a')
  assert.equal(teamA.observed.totalTokens, 3250)
  assert.equal(teamA.observed.tokensFromActual, 1450)
  assert.equal(teamA.observed.tokensFromEstimate, 1800)
  assert.equal(teamA.observed.pricedTokens, 3150)
  assert.equal(teamA.observed.unpricedTokens, 100)
  assert.equal(teamA.observed.cost.exactUsd, '0.00965')
  assert.equal(teamA.observed.cost.complete, false)
  assert.equal(teamA.observed.cost.lowerBound, true)
  assert.deepEqual(teamA.observed.cost.incompleteReasons, ['estimated_usage', 'unpriced_tokens'])
  assert.equal(teamA.projectedTokens, '3250')
  assert.equal(teamA.projectedCost.exactUsd, '0.00965')
  assert.equal(bucket(forecast.groups.team, 'team-b').observed.cost.complete, true)
  assert.equal(bucket(forecast.groups.team, 'team-b').projectedCost.complete, true)

  assert.deepEqual(forecast.groups.project.map((entry) => entry.key), ['proj-x', 'proj-y', null])
  const projX = bucket(forecast.groups.project, 'proj-x')
  assert.equal(projX.observed.totalTokens, 2500)
  assert.equal(projX.observed.actualRequestCount, 1)
  assert.equal(projX.observed.estimatedRequestCount, 1)
  assert.equal(projX.observed.tokensFromActual, 700)
  assert.equal(projX.observed.tokensFromEstimate, 1800)
  assert.equal(projX.observed.cost.exactUsd, '0.00815')
  assert.equal(projX.observed.cost.complete, false)
  assert.equal(projX.projectedTokens, '2500')
  assert.equal(projX.projectedCost.exactUsd, '0.00815')
  assert.equal(projX.projectedCost.unpricedTokens, '100')
  assert.equal(bucket(forecast.groups.project, 'proj-y').observed.totalTokens, 750)
  assert.equal(bucket(forecast.groups.project, 'proj-y').observed.cost.complete, true)
  assert.equal(bucket(forecast.groups.project, null).observed.totalTokens, 375)
  assert.deepEqual(forecast.groups.day.map((entry) => entry.key), ['2026-06-15'], 'old outside-window usage is excluded from recent rollups')
  assert.equal(forecast.groups.day[0].observed.totalTokens, 3625)
  assert.equal(forecast.groups.day[0].projectedCost.exactUsd, '0.011113')

  assert.deepEqual(forecast.scopes.map((entry) => entry.scope + ':' + entry.scopeId), ['team:team-a', 'team:team-b', 'project:proj-x', 'project:proj-y', 'day:2026-06-15'])
  const teamAScope = scope(forecast, 'team', 'team-a')
  assert.equal(teamAScope.ruleId, 'team-a')
  assert.equal(teamAScope.active, true)
  assert.equal(teamAScope.horizonMs, 86_400_000)
  assert.deepEqual(teamAScope.budget, { maxTokens: 4000, maxCostUsd: null, maxCostUsdExact: null, warningRatio: 0.8 })
  assert.deepEqual(teamAScope.current, { tokens: 3250, costUsdExact: '0.00965', unpricedTokens: 100, estimatedRequestCount: 1, lowerBound: true })
  assert.deepEqual(teamAScope.projectedAdditional, { tokens: '3250', costUsdExact: '0.00965', unpricedTokens: '100', lowerBound: true })
  assert.deepEqual(teamAScope.projected, { tokens: '6500', costUsdExact: '0.0193', unpricedTokens: '200', lowerBound: true })
  assert.equal(teamAScope.currentState, 'warning')
  assert.deepEqual(teamAScope.currentExhaustedReasons, [])
  assert.deepEqual(teamAScope.currentWarningReasons, ['token'])
  assert.equal(teamAScope.projectedState, 'exhausted')
  assert.deepEqual(teamAScope.projectedExhaustedReasons, ['token'])
  assert.deepEqual(teamAScope.projectedWarningReasons, [])
  assert.deepEqual(teamAScope.remainingBudget, { tokens: '750', costUsdExact: null })
  assert.deepEqual(teamAScope.projectedRemainingBudget, { tokens: '0', costUsdExact: null })
  assert.equal(teamAScope.costLowerBound, true)
  const teamBScope = scope(forecast, 'team', 'team-b')
  assert.deepEqual(teamBScope.current, { tokens: 375, costUsdExact: '0.0014625', unpricedTokens: 0, estimatedRequestCount: 0, lowerBound: false })
  assert.deepEqual(teamBScope.projected, { tokens: '750', costUsdExact: '0.0029255', unpricedTokens: '0', lowerBound: false })
  assert.equal(teamBScope.currentState, 'ok')
  assert.equal(teamBScope.projectedState, 'ok')
  assert.deepEqual(teamBScope.remainingBudget, { tokens: '625', costUsdExact: null })
  assert.deepEqual(teamBScope.projectedRemainingBudget, { tokens: '250', costUsdExact: null })
  const projXScope = scope(forecast, 'project', 'proj-x')
  assert.deepEqual(projXScope.budget, { maxTokens: 5000, maxCostUsd: 0.01, maxCostUsdExact: '0.01', warningRatio: 0.8 })
  assert.deepEqual(projXScope.current, { tokens: 2500, costUsdExact: '0.00815', unpricedTokens: 100, estimatedRequestCount: 1, lowerBound: true })
  assert.deepEqual(projXScope.projectedAdditional, { tokens: '2500', costUsdExact: '0.00815', unpricedTokens: '100', lowerBound: true })
  assert.deepEqual(projXScope.projected, { tokens: '5000', costUsdExact: '0.0163', unpricedTokens: '200', lowerBound: true })
  assert.equal(projXScope.currentState, 'warning')
  assert.deepEqual(projXScope.currentWarningReasons, ['cost'])
  assert.equal(projXScope.projectedState, 'exhausted')
  assert.deepEqual(projXScope.projectedExhaustedReasons, ['token', 'cost'])
  assert.deepEqual(projXScope.remainingBudget, { tokens: '2500', costUsdExact: '0.00185' })
  assert.deepEqual(projXScope.projectedRemainingBudget, { tokens: '0', costUsdExact: '0' })
  assert.equal(projXScope.costLowerBound, true)
  const projYScope = scope(forecast, 'project', 'proj-y')
  assert.equal(projYScope.currentState, 'exhausted')
  assert.deepEqual(projYScope.currentExhaustedReasons, ['token'])
  assert.deepEqual(projYScope.remainingBudget, { tokens: '0', costUsdExact: null })
  const day = scope(forecast, 'day', '2026-06-15')
  assert.equal(day.ruleId, 'default')
  assert.equal(day.horizonMs, 12 * HOUR, 'at noon UTC only 12h remain in the active day')
  assert.deepEqual(day.current, { tokens: 3625, costUsdExact: '0.0111125', unpricedTokens: 100, estimatedRequestCount: 1, lowerBound: true })
  assert.deepEqual(day.projectedAdditional, { tokens: '1813', costUsdExact: '0.005557', unpricedTokens: '50', lowerBound: true })
  assert.deepEqual(day.projected, { tokens: '5438', costUsdExact: '0.0166695', unpricedTokens: '150', lowerBound: true })
  assert.equal(day.currentState, 'warning')
  assert.deepEqual(day.currentWarningReasons, ['token'])
  assert.equal(day.projectedState, 'exhausted')
  assert.deepEqual(day.projectedExhaustedReasons, ['token'])
  assert.deepEqual(day.remainingBudget, { tokens: '875', costUsdExact: null })
  assert.deepEqual(day.projectedRemainingBudget, { tokens: '0', costUsdExact: null })

  // Short window/horizon: strict recent boundary, ceiling projection and per-scope projection.
  const short = await ledger.forecast(T0, { windowMs: 2 * HOUR, horizonMs: HOUR })
  assert.equal(short.windowMs, 2 * HOUR)
  assert.equal(short.horizonMs, HOUR)
  assert.equal(short.totals.observed.requestCount, 3)
  assert.equal(short.totals.observed.estimatedRequestCount, 0)
  assert.equal(short.totals.observed.totalTokens, 1825)
  assert.deepEqual(short.totals.observed.tokensByCategory, { input: 1200, output: 450, cacheRead: 150, cacheWrite: 25 })
  assert.equal(short.totals.observed.cost.exactUsd, '0.0038625')
  assert.equal(short.totals.observed.cost.complete, false)
  assert.deepEqual(short.totals.observed.cost.incompleteReasons, ['unpriced_tokens'])
  assert.equal(short.totals.tokensPerHour, '912.5')
  assert.equal(short.totals.costUsdPerHour, '0.001931')
  assert.equal(short.totals.projectedTokens, '913')
  assert.equal(short.totals.projectedTokensValue, 913)
  assert.deepEqual(short.totals.projectedCost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', exactUsd: '0.001932', valueUsd: 0.001932, complete: false, lowerBound: true, unpricedTokens: '50' })
  assert.deepEqual(short.groups.member.map((entry) => entry.key), ['alice', 'bob', null])
  assert.equal(bucket(short.groups.member, 'alice').observed.requestCount, 1)
  assert.equal(bucket(short.groups.member, 'alice').observed.cost.complete, true)
  assert.deepEqual(short.groups.project.map((entry) => entry.key), ['proj-x', 'proj-y', null])
  assert.equal(bucket(short.groups.project, 'proj-x').observed.totalTokens, 700)
  const shortTeamA = scope(short, 'team', 'team-a')
  assert.deepEqual(shortTeamA.current, { tokens: 3250, costUsdExact: '0.00965', unpricedTokens: 100, estimatedRequestCount: 1, lowerBound: true }, 'current scope usage is not limited to the recent window')
  assert.deepEqual(shortTeamA.projectedAdditional, { tokens: '725', costUsdExact: '0.0012', unpricedTokens: '50', lowerBound: true })
  assert.deepEqual(shortTeamA.projected, { tokens: '3975', costUsdExact: '0.01085', unpricedTokens: '150', lowerBound: true })
  assert.equal(shortTeamA.currentState, 'warning')
  assert.equal(shortTeamA.projectedState, 'warning')
  assert.deepEqual(shortTeamA.projectedWarningReasons, ['token'])
  assert.deepEqual(shortTeamA.projectedRemainingBudget, { tokens: '25', costUsdExact: null })
  const shortTeamB = scope(short, 'team', 'team-b')
  assert.deepEqual(shortTeamB.projectedAdditional, { tokens: '188', costUsdExact: '0.000732', unpricedTokens: '0', lowerBound: false })
  assert.deepEqual(shortTeamB.projected, { tokens: '563', costUsdExact: '0.0021945', unpricedTokens: '0', lowerBound: false })
  assert.deepEqual(shortTeamB.projectedRemainingBudget, { tokens: '437', costUsdExact: null })
  const shortProjX = scope(short, 'project', 'proj-x')
  assert.deepEqual(shortProjX.projectedAdditional, { tokens: '350', costUsdExact: '0.00045', unpricedTokens: '50', lowerBound: true })
  assert.deepEqual(shortProjX.projected, { tokens: '2850', costUsdExact: '0.0086', unpricedTokens: '150', lowerBound: true })
  assert.equal(shortProjX.currentState, 'warning')
  assert.equal(shortProjX.projectedState, 'warning')
  assert.deepEqual(shortProjX.projectedWarningReasons, ['cost'])
  assert.deepEqual(shortProjX.projectedRemainingBudget, { tokens: '2150', costUsdExact: '0.0014' })
  const shortProjY = scope(short, 'project', 'proj-y')
  assert.deepEqual(shortProjY.projectedAdditional, { tokens: '375', costUsdExact: '0.00075', unpricedTokens: '0', lowerBound: false })
  assert.deepEqual(shortProjY.projected, { tokens: '1125', costUsdExact: '0.00225', unpricedTokens: '0', lowerBound: false })
  const shortDay = scope(short, 'day', '2026-06-15')
  assert.equal(shortDay.horizonMs, HOUR, 'day scope uses min(horizon, remaining day)')
  assert.deepEqual(shortDay.projectedAdditional, { tokens: '913', costUsdExact: '0.001932', unpricedTokens: '50', lowerBound: true })
  assert.deepEqual(shortDay.projected, { tokens: '4538', costUsdExact: '0.0130445', unpricedTokens: '150', lowerBound: true })
  assert.equal(shortDay.currentState, 'warning')
  assert.equal(shortDay.projectedState, 'exhausted')
  assert.deepEqual(shortDay.projectedExhaustedReasons, ['token'])
  assert.deepEqual(shortDay.projectedRemainingBudget, { tokens: '0', costUsdExact: null })

  // Late in the UTC day the day scope projects only the remaining 30 minutes, while overall horizon stays 24h.
  const late = await ledger.forecast(T_LATE)
  assert.equal(late.generatedAtMs, T_LATE)
  assert.equal(late.horizonMs, 86_400_000)
  assert.equal(late.totals.observed.totalTokens, 3625)
  const lateDay = scope(late, 'day', '2026-06-15')
  assert.equal(lateDay.horizonMs, 30 * 60_000)
  assert.deepEqual(lateDay.current, { tokens: 3625, costUsdExact: '0.0111125', unpricedTokens: 100, estimatedRequestCount: 1, lowerBound: true })
  assert.deepEqual(lateDay.projectedAdditional, { tokens: '76', costUsdExact: '0.000232', unpricedTokens: '3', lowerBound: true })
  assert.deepEqual(lateDay.projected, { tokens: '3701', costUsdExact: '0.0113445', unpricedTokens: '103', lowerBound: true })
  assert.equal(lateDay.currentState, 'warning')
  assert.equal(lateDay.projectedState, 'warning')
  assert.deepEqual(lateDay.remainingBudget, { tokens: '875', costUsdExact: null })
  assert.deepEqual(lateDay.projectedRemainingBudget, { tokens: '799', costUsdExact: null })

  // Forecast is read-only and never advances the persisted logical clock.
  assert.equal(await readFile(filePath, 'utf8'), await readFile(filePath, 'utf8'))
  const stored = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(stored.state.clockMs, 0)
  const evaluation = await ledger.evaluate(T0)
  assert.equal(evaluation.previousNowMs, 0)
})
test('decideUsagePreflight: locked read-only allow, request token/cost caps, unpriced requests and fail-closed boundary checks', async () => {
  const { dir, filePath, ledger } = await fresh('preflight-caps', {
    modelRates: RATES,
    budgets: [
      { scope: 'team', id: 'team-a', maxTokens: 1_000_000, maxCostUsd: 1 },
      { scope: 'project', id: 'proj-x', maxTokens: 500_000 },
      { scope: 'day', id: 'default', maxTokens: 2_000_000 },
    ],
  })
  assert.equal((await ledger.record({ requestId: 'allow-1', source: 'estimate', model: 'a', atMs: T0 - HOUR, teamId: 'team-a', projectId: 'proj-x', memberId: 'alice', tokens: { input: 1000, output: 500 } })).code, 'recorded')
  const before = await readFile(filePath, 'utf8')
  const request = { teamId: 'team-a', projectId: 'proj-x', memberId: 'alice', model: 'a', requestTokens: { input: 1000, output: 100 } }
  const allow = await ledger.preflight(request, T0)
  assertDecision(allow, { verdict: 'allow', code: 'ok', reasons: [], scopes: ['team:team-a', 'project:proj-x', 'day:2026-06-15'] })
  assert.equal(allow.evaluatedAtMs, T0)
  assert.equal(allow.activeDay, '2026-06-15')
  assert.equal(allow.teamId, 'team-a')
  assert.equal(allow.projectId, 'proj-x')
  assert.equal(allow.memberId, 'alice')
  assert.equal(allow.model, 'a')
  assert.equal(allow.windowMs, 86_400_000)
  assert.equal(allow.horizonMs, 86_400_000)
  assert.equal(allow.costNotice, 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.')
  assert.match(allow.basis, /Advisory preflight decision from one locked ledger snapshot/)
  assert.deepEqual(allow.remainingBudget, { tokens: '498500', costUsdExact: '0.993' })
  const [team, project, day] = allow.scopes
  assert.deepEqual({ scope: team.scope, scopeId: team.scopeId, ruleId: team.ruleId, state: team.state, exhaustedReasons: team.exhaustedReasons, warningReasons: team.warningReasons, remainingBudget: team.remainingBudget }, { scope: 'team', scopeId: 'team-a', ruleId: 'team-a', state: 'ok', exhaustedReasons: [], warningReasons: [], remainingBudget: { tokens: '998500', costUsdExact: '0.993' } })
  assert.deepEqual(team.forecast, { horizonMs: 86_400_000, projectedTokens: '3000', projectedCostUsdExact: '0.014', projectedUnpricedTokens: '0', costLowerBound: false, projectedState: 'ok', projectedExhaustedReasons: [], projectedWarningReasons: [], projectedRemainingBudget: { tokens: '997000', costUsdExact: '0.986' } })
  assert.deepEqual(team.requested, { tokens: 1100, pricedTokens: 1100, unpricedTokens: 0, costUsdExact: '0.003', tokenCapExceeded: false, costCapExceeded: false })
  assert.equal(project.state, 'ok')
  assert.deepEqual(project.remainingBudget, { tokens: '498500', costUsdExact: null })
  assert.deepEqual(project.forecast, { horizonMs: 86_400_000, projectedTokens: '3000', projectedCostUsdExact: '0.014', projectedUnpricedTokens: '0', costLowerBound: false, projectedState: 'ok', projectedExhaustedReasons: [], projectedWarningReasons: [], projectedRemainingBudget: { tokens: '497000', costUsdExact: null } })
  assert.deepEqual(project.requested, { tokens: 1100, pricedTokens: 1100, unpricedTokens: 0, costUsdExact: '0.003', tokenCapExceeded: false, costCapExceeded: null })
  assert.equal(day.state, 'ok')
  assert.deepEqual(day.remainingBudget, { tokens: '1998500', costUsdExact: null })
  assert.deepEqual(day.forecast, { horizonMs: 12 * HOUR, projectedTokens: '2250', projectedCostUsdExact: '0.0105', projectedUnpricedTokens: '0', costLowerBound: false, projectedState: 'ok', projectedExhaustedReasons: [], projectedWarningReasons: [], projectedRemainingBudget: { tokens: '1997750', costUsdExact: null } })
  assert.deepEqual(day.requested, { tokens: 1100, pricedTokens: 1100, unpricedTokens: 0, costUsdExact: '0.003', tokenCapExceeded: false, costCapExceeded: null })
  assert.equal(await readFile(filePath, 'utf8'), before, 'a preflight decision never writes the ledger')
  assert.deepEqual(await readdir(dir), ['usage-state.json'], 'read-only preflight releases its lock directory')
  const storedAfterAllow = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(storedAfterAllow.state.clockMs, 0)
  assert.equal(storedAfterAllow.state.requests.length, 1)
  assert.equal(storedAfterAllow.state.requests[0].requestId, 'allow-1')
  assert.equal(storedAfterAllow.state.requests[0].source, 'estimate', 'the hypothetical request is never recorded')

  // No request token estimate: decision-only budget state and forecast burn; no requested view.
  const noEstimate = await ledger.preflight({ teamId: 'team-a', projectId: 'proj-x', memberId: 'alice', model: 'a' }, T0)
  assertDecision(noEstimate, { verdict: 'allow', code: 'ok', reasons: [], scopes: ['team:team-a', 'project:proj-x', 'day:2026-06-15'] })
  for (const view of noEstimate.scopes) assert.equal(Object.hasOwn(view, 'requested'), false)
  assert.deepEqual(noEstimate.remainingBudget, allow.remainingBudget)

  // One large request exceeds the team token and cost caps and the project token cap.
  const tooLarge = await ledger.preflight({ ...request, requestTokens: { input: 999_000 } }, T0)
  assertDecision(tooLarge, { verdict: 'block', code: 'request_exceeds_token_cap', reasons: ['request_exceeds_token_cap', 'request_exceeds_cost_cap', 'request_exceeds_token_cap'], scopes: ['team:team-a', 'project:proj-x', 'day:2026-06-15'] })
  assert.equal(tooLarge.allowed, false)
  assert.deepEqual(tooLarge.reasons.map((reason) => [reason.code, reason.scope, reason.scopeId, reason.ruleId]), [
    ['request_exceeds_token_cap', 'team', 'team-a', 'team-a'],
    ['request_exceeds_cost_cap', 'team', 'team-a', 'team-a'],
    ['request_exceeds_token_cap', 'project', 'proj-x', 'proj-x'],
  ])
  assert.match(tooLarge.reasons[0].message, /current usage plus the request token estimate would exceed the token cap for team:team-a \(team-a\)/)
  assert.match(tooLarge.reasons[1].message, /current priced usage plus the request estimate would exceed the cost cap for team:team-a \(team-a\)/)
  assert.match(tooLarge.reasons[2].message, /project:proj-x \(proj-x\)/)
  const [largeTeam, largeProject, largeDay] = tooLarge.scopes
  assert.deepEqual(largeTeam.requested, { tokens: 999_000, pricedTokens: 999_000, unpricedTokens: 0, costUsdExact: '1.998', tokenCapExceeded: true, costCapExceeded: true })
  assert.deepEqual(largeProject.requested, { tokens: 999_000, pricedTokens: 999_000, unpricedTokens: 0, costUsdExact: '1.998', tokenCapExceeded: true, costCapExceeded: null })
  assert.deepEqual(largeDay.requested, { tokens: 999_000, pricedTokens: 999_000, unpricedTokens: 0, costUsdExact: '1.998', tokenCapExceeded: false, costCapExceeded: null })
  // Headroom reflects recorded state only; a blocked hypothetical request does not consume it.
  assert.equal(largeTeam.state, 'ok')
  assert.deepEqual(largeTeam.remainingBudget, { tokens: '998500', costUsdExact: '0.993' })
  assert.deepEqual(largeTeam.forecast.projectedRemainingBudget, { tokens: '997000', costUsdExact: '0.986' })
  assert.deepEqual(tooLarge.remainingBudget, { tokens: '498500', costUsdExact: '0.993' })
  assert.equal(await readFile(filePath, 'utf8'), before, 'blocked and allowed decisions are both read-only')

  // A request priced within team caps is allowed.
  const within = await ledger.preflight({ ...request, requestTokens: { input: 4000 } }, T0)
  assertDecision(within, { verdict: 'allow', code: 'ok', reasons: [] })
  assert.deepEqual(within.scopes[0].requested, { tokens: 4000, pricedTokens: 4000, unpricedTokens: 0, costUsdExact: '0.008', tokenCapExceeded: false, costCapExceeded: false })

  // Known model rate without a cache-read rate: the priced subtotal is zero but the request is unpriceable for the team cost cap.
  const unpricedCache = await ledger.preflight({ ...request, model: 'b', requestTokens: { cacheRead: 100 } }, T0)
  assertDecision(unpricedCache, { verdict: 'block', code: 'unpriceable_cost', reasons: ['unpriceable_cost'], scopes: ['team:team-a', 'project:proj-x', 'day:2026-06-15'] })
  assert.equal(unpricedCache.reasons[0].scope, 'team')
  assert.match(unpricedCache.reasons[0].message, /cannot prove the cost cap for team:team-a \(team-a\): some current or requested tokens have no explicit rate/)
  assert.deepEqual(unpricedCache.scopes[0].requested, { tokens: 100, pricedTokens: 0, unpricedTokens: 100, costUsdExact: '0', tokenCapExceeded: false, costCapExceeded: false })
  assert.equal(unpricedCache.scopes[0].forecast.projectedCostUsdExact, '0.014', 'forecast reflects recorded usage only')
  assert.deepEqual(unpricedCache.remainingBudget, { tokens: '498500', costUsdExact: '0.993' })

  // Unknown model: no rate at all, requested cost is null (not zero) and cannot prove a cap.
  const unknownModel = await ledger.preflight({ ...request, model: 'not-configured', requestTokens: { input: 100 } }, T0)
  assertDecision(unknownModel, { verdict: 'block', code: 'unpriceable_cost', reasons: ['unpriceable_cost'] })
  assert.deepEqual(unknownModel.scopes[0].requested, { tokens: 100, pricedTokens: 0, unpricedTokens: 100, costUsdExact: null, tokenCapExceeded: false, costCapExceeded: false })
  assert.equal(unknownModel.projectId, 'proj-x')
  assert.deepEqual(await readdir(dir), ['usage-state.json'])
  assert.equal(await readFile(filePath, 'utf8'), before)
})
test('decideUsagePreflight: current warning/exhaustion blocks and burn-rate projection warnings', async () => {
  const { ledger } = await fresh('preflight-warn', { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] })
  assert.equal((await ledger.record({ requestId: 'warn-1', source: 'estimate', model: 'x', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 600 } })).code, 'recorded')
  // The request itself fits (600 + 400 == cap, not over), but the burn rate projects exhaustion within the horizon.
  const projectedOnly = await ledger.preflight({ teamId: 'team-a', model: 'x', requestTokens: { input: 400 } }, T0)
  assertDecision(projectedOnly, { verdict: 'warn', code: 'projected_budget_exhausted', reasons: ['projected_budget_exhausted'], scopes: ['team:team-a'] })
  assert.equal(projectedOnly.allowed, true)
  assert.deepEqual(projectedOnly.remainingBudget, { tokens: '400', costUsdExact: null })
  const projectedScope = projectedOnly.scopes[0]
  assert.equal(projectedScope.state, 'ok')
  assert.deepEqual(projectedScope.warningReasons, [])
  assert.deepEqual(projectedScope.exhaustedReasons, [])
  assert.deepEqual(projectedScope.remainingBudget, { tokens: '400', costUsdExact: null })
  assert.deepEqual(projectedScope.forecast, { horizonMs: 86_400_000, projectedTokens: '1200', projectedCostUsdExact: null, projectedUnpricedTokens: '1200', costLowerBound: true, projectedState: 'exhausted', projectedExhaustedReasons: ['token'], projectedWarningReasons: [], projectedRemainingBudget: { tokens: '0', costUsdExact: null } })
  assert.deepEqual(projectedScope.requested, { tokens: 400, pricedTokens: 0, unpricedTokens: 400, costUsdExact: null, tokenCapExceeded: false, costCapExceeded: null })
  assert.match(projectedOnly.reasons[0].message, /burn-rate forecast projects the token cap for team:team-a \(team-a\) to be exhausted within 86400000 ms/)
  assert.equal(projectedOnly.reasons[0].scopeId, 'team-a')
  assert.equal(projectedOnly.reasons[0].ruleId, 'team-a')

  // A second recorded estimate reaches the cap: admission now blocks on actual exhaustion without any hypothetical token estimate.
  assert.equal((await ledger.record({ requestId: 'warn-2', source: 'estimate', model: 'x', atMs: T0 - 20 * 60_000, teamId: 'team-a', tokens: { input: 400 } })).code, 'recorded')
  const exhausted = await ledger.preflight({ teamId: 'team-a', model: 'x' }, T0)
  assertDecision(exhausted, { verdict: 'block', code: 'budget_exhausted', reasons: ['budget_exhausted'], scopes: ['team:team-a'] })
  assert.equal(exhausted.allowed, false)
  assert.deepEqual(exhausted.remainingBudget, { tokens: '0', costUsdExact: null })
  assert.match(exhausted.reasons[0].message, /current token budget is exhausted for team:team-a \(team-a\)/)
  assert.equal(exhausted.scopes[0].state, 'exhausted')
  assert.deepEqual(exhausted.scopes[0].exhaustedReasons, ['token'])
  assert.deepEqual(exhausted.scopes[0].warningReasons, [])
  assert.equal(exhausted.scopes[0].forecast.projectedTokens, '2000')
  assert.equal(exhausted.scopes[0].forecast.projectedState, 'exhausted')
  assert.equal(Object.hasOwn(exhausted.scopes[0], 'requested'), false)

  // Even a tiny hypothetical request cannot pass an exhausted scope; the request-specific block is reported first.
  const exhaustedWithRequest = await ledger.preflight({ teamId: 'team-a', model: 'x', requestTokens: { input: 1 } }, T0)
  assertDecision(exhaustedWithRequest, { verdict: 'block', code: 'request_exceeds_token_cap', reasons: ['request_exceeds_token_cap', 'budget_exhausted'] })
  assert.equal(exhaustedWithRequest.scopes[0].requested.tokenCapExceeded, true)
})

test('decideUsagePreflight: projected warning, projected exhaustion and current warning produce distinct advisory codes', async () => {
  async function atCap(name, maxTokens) {
    const { ledger } = await fresh(name, { budgets: [{ scope: 'team', id: 'team-a', maxTokens }] })
    assert.equal((await ledger.record({ requestId: 'burn-1', source: 'estimate', model: 'x', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 1500 } })).code, 'recorded')
    return ledger.preflight({ teamId: 'team-a', model: 'x' }, T0)
  }
  // 3600 cap, 80% warning threshold 2880: current 1500 is ok; projection 3000 is warning only.
  const projectWarning = await atCap('warn-3600', 3600)
  assertDecision(projectWarning, { verdict: 'warn', code: 'projected_budget_warning', reasons: ['projected_budget_warning'], scopes: ['team:team-a'] })
  assert.equal(projectWarning.allowed, true)
  assert.equal(projectWarning.scopes[0].state, 'ok')
  assert.deepEqual(projectWarning.scopes[0].warningReasons, [])
  assert.deepEqual(projectWarning.scopes[0].forecast.projectedWarningReasons, ['token'])
  assert.deepEqual(projectWarning.scopes[0].forecast.projectedExhaustedReasons, [])
  assert.equal(projectWarning.scopes[0].forecast.projectedState, 'warning')
  assert.equal(projectWarning.scopes[0].forecast.projectedTokens, '3000')
  assert.deepEqual(projectWarning.scopes[0].forecast.projectedRemainingBudget, { tokens: '600', costUsdExact: null })
  assert.deepEqual(projectWarning.scopes[0].remainingBudget, { tokens: '2100', costUsdExact: null })
  assert.deepEqual(projectWarning.remainingBudget, { tokens: '2100', costUsdExact: null })
  assert.match(projectWarning.reasons[0].message, /into the warning range within 86400000 ms/)
  // A request that would cross the cap is blocked before projection warnings are considered.
  const crossing = await (await fresh('warn-crossing', { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 3600 }] }))
  assert.equal((await crossing.ledger.record({ requestId: 'cross-1', source: 'estimate', model: 'x', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 1500 } })).code, 'recorded')
  const crossDecision = await crossing.ledger.preflight({ teamId: 'team-a', model: 'x', requestTokens: { input: 2200 } }, T0)
  // Blocks are reported before warnings; the forecast warning is still included as the second reason.
  assertDecision(crossDecision, { verdict: 'block', code: 'request_exceeds_token_cap', reasons: ['request_exceeds_token_cap', 'projected_budget_warning'] })
  assert.equal(crossDecision.allowed, false)
  assert.equal(crossDecision.scopes[0].requested.tokenCapExceeded, true)

  // 2500 cap: current 1500 ok; projection 3000 exhausts.
  const projectExhausted = await atCap('warn-2500', 2500)
  assertDecision(projectExhausted, { verdict: 'warn', code: 'projected_budget_exhausted', reasons: ['projected_budget_exhausted'] })
  assert.equal(projectExhausted.scopes[0].state, 'ok')
  assert.equal(projectExhausted.scopes[0].forecast.projectedState, 'exhausted')
  assert.deepEqual(projectExhausted.scopes[0].forecast.projectedExhaustedReasons, ['token'])
  assert.deepEqual(projectExhausted.scopes[0].forecast.projectedWarningReasons, [])
  assert.deepEqual(projectExhausted.scopes[0].forecast.projectedRemainingBudget, { tokens: '0', costUsdExact: null })
  assert.deepEqual(projectExhausted.remainingBudget, { tokens: '1000', costUsdExact: null })

  // 1800 cap (warning threshold 1440): current 1500 is already warning; projection exhausts.
  const both = await atCap('warn-1800', 1800)
  assertDecision(both, { verdict: 'warn', code: 'budget_warning', reasons: ['budget_warning', 'projected_budget_exhausted'] })
  assert.equal(both.allowed, true, 'warnings remain advisory; only the runtime can decline on warnings')
  assert.equal(both.scopes[0].state, 'warning')
  assert.deepEqual(both.scopes[0].warningReasons, ['token'])
  assert.deepEqual(both.scopes[0].exhaustedReasons, [])
  assert.equal(both.scopes[0].forecast.projectedState, 'exhausted')
  assert.deepEqual(both.scopes[0].forecast.projectedExhaustedReasons, ['token'])
  assert.deepEqual(both.scopes[0].remainingBudget, { tokens: '300', costUsdExact: null })
  assert.deepEqual(both.remainingBudget, { tokens: '300', costUsdExact: null })
  assert.match(both.reasons[0].message, /current usage for team:team-a \(team-a\) is in the warning range/)
})
test('decideUsagePreflight: exact cost cap boundaries and unpriceable historical or requested tokens fail closed', async () => {
  const { ledger } = await fresh('preflight-cost', { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxCostUsd: 0.01 }] })
  assert.equal((await ledger.record({ requestId: 'cost-1', source: 'estimate', model: 'a', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 1000 } })).code, 'recorded')
  const base = { teamId: 'team-a', model: 'a' }
  const over = await ledger.preflight({ ...base, requestTokens: { input: 5000 } }, T0)
  assertDecision(over, { verdict: 'block', code: 'request_exceeds_cost_cap', reasons: ['request_exceeds_cost_cap'], scopes: ['team:team-a'] })
  assert.equal(over.allowed, false)
  assert.match(over.reasons[0].message, /current priced usage plus the request estimate would exceed the cost cap for team:team-a \(team-a\)/)
  const overScope = over.scopes[0]
  assert.deepEqual({ state: overScope.state, exhaustedReasons: overScope.exhaustedReasons, warningReasons: overScope.warningReasons, remainingBudget: overScope.remainingBudget }, { state: 'ok', exhaustedReasons: [], warningReasons: [], remainingBudget: { tokens: null, costUsdExact: '0.008' } })
  assert.deepEqual(overScope.requested, { tokens: 5000, pricedTokens: 5000, unpricedTokens: 0, costUsdExact: '0.01', tokenCapExceeded: null, costCapExceeded: true })
  assert.deepEqual(overScope.forecast, { horizonMs: 86_400_000, projectedTokens: '2000', projectedCostUsdExact: '0.004', projectedUnpricedTokens: '0', costLowerBound: false, projectedState: 'ok', projectedExhaustedReasons: [], projectedWarningReasons: [], projectedRemainingBudget: { tokens: null, costUsdExact: '0.006' } })
  assert.deepEqual(over.remainingBudget, { tokens: null, costUsdExact: '0.008' })
  // Exact equality with the cap is allowed: admission blocks only on strictly greater priced usage.
  const equal = await ledger.preflight({ ...base, requestTokens: { input: 4000 } }, T0)
  assertDecision(equal, { verdict: 'allow', code: 'ok', reasons: [] })
  assert.deepEqual(equal.scopes[0].requested, { tokens: 4000, pricedTokens: 4000, unpricedTokens: 0, costUsdExact: '0.008', tokenCapExceeded: null, costCapExceeded: false })
  // A known model rate without a configured cache-read rate cannot prove the cost cap, even though the priced subtotal is under it.
  const unpriced = await ledger.preflight({ ...base, model: 'b', requestTokens: { cacheRead: 100 } }, T0)
  assertDecision(unpriced, { verdict: 'block', code: 'unpriceable_cost', reasons: ['unpriceable_cost'] })
  assert.deepEqual(unpriced.scopes[0].requested, { tokens: 100, pricedTokens: 0, unpricedTokens: 100, costUsdExact: '0', tokenCapExceeded: null, costCapExceeded: false })
  assert.equal(unpriced.scopes[0].forecast.projectedCostUsdExact, '0.004')

  // Recorded unpriced burn: the priced subtotal alone would fit, but the cap is no longer provable.
  assert.equal((await ledger.record({ requestId: 'cost-2', source: 'estimate', model: 'b', atMs: T0 - 30 * 60_000, teamId: 'team-a', tokens: { cacheRead: 100 } })).code, 'recorded')
  const historicalUnpriced = await ledger.preflight({ ...base, requestTokens: { input: 1000 } }, T0)
  assertDecision(historicalUnpriced, { verdict: 'block', code: 'unpriceable_cost', reasons: ['unpriceable_cost'] })
  assert.match(historicalUnpriced.reasons[0].message, /some current or requested tokens have no explicit rate/)
  assert.deepEqual(historicalUnpriced.scopes[0].requested, { tokens: 1000, pricedTokens: 1000, unpricedTokens: 0, costUsdExact: '0.002', tokenCapExceeded: null, costCapExceeded: false })
  const unpricedForecast = historicalUnpriced.scopes[0].forecast
  assert.equal(unpricedForecast.projectedTokens, '2200')
  assert.equal(unpricedForecast.projectedCostUsdExact, '0.004', 'recorded priced subtotal projects, unpriced tokens are excluded from USD')
  assert.equal(unpricedForecast.projectedUnpricedTokens, '200', '100 recorded unpriced tokens plus 100 projected unpriced tokens from the recent window')
  assert.equal(unpricedForecast.costLowerBound, true)
  assert.equal(unpricedForecast.projectedState, 'ok')
  assert.equal(unpricedForecast.projectedRemainingBudget.costUsdExact, '0.006')
  assert.deepEqual(historicalUnpriced.remainingBudget, { tokens: null, costUsdExact: '0.008' })
  // Without any hypothetical request estimate the recorded unpriced burn still blocks under a cost cap.
  const noRequest = await ledger.preflight(base, T0)
  assertDecision(noRequest, { verdict: 'block', code: 'unpriceable_cost', reasons: ['unpriceable_cost'] })
  assert.equal(Object.hasOwn(noRequest.scopes[0], 'requested'), false)
  assert.match(noRequest.reasons[0].message, /cannot prove the cost cap for team:team-a \(team-a\): some current tokens have no explicit rate/)

  const forecast = await ledger.forecast(T0)
  assert.equal(forecast.totals.observed.totalTokens, 1100)
  assert.equal(forecast.totals.observed.pricedTokens, 1000)
  assert.equal(forecast.totals.observed.unpricedTokens, 100)
  assert.equal(forecast.totals.observed.cost.exactUsd, '0.002')
  assert.equal(forecast.totals.observed.cost.complete, false)
  assert.equal(forecast.totals.observed.cost.lowerBound, true)
  assert.deepEqual(forecast.totals.observed.cost.incompleteReasons, ['estimated_usage', 'unpriced_tokens'])
  // Totals project the recent window forward (not current + recent); scope projections add current plus additional.
  assert.equal(forecast.totals.projectedCost.exactUsd, '0.002')
  assert.equal(forecast.totals.projectedCost.complete, false)
  assert.equal(forecast.totals.projectedCost.lowerBound, true)
  assert.equal(forecast.totals.projectedCost.unpricedTokens, '100')
  const team = scope(forecast, 'team', 'team-a')
  assert.equal(team.currentState, 'ok')
  assert.equal(team.current.costUsdExact, '0.002')
  assert.equal(team.current.unpricedTokens, 100)
  assert.equal(team.current.lowerBound, true)
  assert.equal(team.projectedAdditional.costUsdExact, '0.002')
  assert.equal(team.projectedAdditional.unpricedTokens, '100')
  assert.equal(team.projected.costUsdExact, '0.004', 'current priced 0.002 plus projected additional priced 0.002')
  assert.equal(team.projected.unpricedTokens, '200')
  assert.equal(team.projected.lowerBound, true)
  assert.equal(team.projectedState, 'ok')
  assert.equal(team.costLowerBound, true)
  assert.equal(team.projectedState, 'ok')
})

test('forecast and preflight without explicit model rates: null USD is unknown, never free', async () => {
  const { filePath, ledger } = await fresh('preflight-norates', { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 10_000 }] })
  assert.equal((await ledger.record({ requestId: 'nr-1', source: 'estimate', model: 'x', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 1000 } })).code, 'recorded')
  const forecast = await ledger.forecast(T0)
  assert.equal(forecast.totals.observed.totalTokens, 1000)
  assert.equal(forecast.totals.observed.tokensByCategory.input, 1000)
  assert.deepEqual(forecast.totals.observed.tokensByCategory, { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(forecast.totals.observed.pricedTokens, 0)
  assert.equal(forecast.totals.observed.unpricedTokens, 1000)
  assert.deepEqual(forecast.totals.observed.cost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', valueUsd: null, exactUsd: null, ratesConfigured: false, complete: false, lowerBound: true, incompleteReasons: ['estimated_usage', 'no_explicit_rates'], unpricedTokens: 1000, pricedTokens: 0, estimatedRequestCount: 1, actualRequestCount: 0 })
  assert.equal(forecast.totals.tokensPerHour, '41.666667')
  assert.equal(forecast.totals.costUsdPerHour, null)
  assert.equal(forecast.totals.projectedTokens, '1000')
  assert.deepEqual(forecast.totals.projectedCost, { kind: 'rate_card_estimate', isBilled: false, currency: 'USD', exactUsd: null, valueUsd: null, complete: false, lowerBound: true, unpricedTokens: '1000' })
  const team = scope(forecast, 'team', 'team-a')
  assert.equal(team.current.costUsdExact, null)
  assert.equal(team.current.tokens, 1000)
  assert.equal(team.current.lowerBound, true)
  assert.equal(team.projected.tokens, '2000')
  assert.equal(team.projected.costUsdExact, null)
  assert.equal(team.projected.unpricedTokens, '2000')
  assert.equal(team.projected.lowerBound, true)
  assert.equal(team.projectedState, 'ok')
  assert.equal(team.costLowerBound, true)
  assert.deepEqual(team.remainingBudget, { tokens: '9000', costUsdExact: null })
  assert.deepEqual(team.projectedRemainingBudget, { tokens: '8000', costUsdExact: null })
  // With only a token cap, an unpriced request is allowed and its null USD is explicitly unknown.
  const decision = await ledger.preflight({ teamId: 'team-a', model: 'x', requestTokens: { input: 100 } }, T0)
  assertDecision(decision, { verdict: 'allow', code: 'ok', reasons: [], scopes: ['team:team-a'] })
  assert.deepEqual(decision.remainingBudget, { tokens: '9000', costUsdExact: null })
  assert.equal(decision.scopes[0].forecast.projectedTokens, '2000')
  assert.equal(decision.scopes[0].forecast.projectedCostUsdExact, null)
  assert.equal(decision.scopes[0].forecast.projectedUnpricedTokens, '2000')
  assert.equal(decision.scopes[0].forecast.costLowerBound, true)
  assert.deepEqual(decision.scopes[0].forecast.projectedRemainingBudget, { tokens: '8000', costUsdExact: null })
  assert.deepEqual(decision.scopes[0].requested, { tokens: 100, pricedTokens: 0, unpricedTokens: 100, costUsdExact: null, tokenCapExceeded: false, costCapExceeded: null })
  assert.equal(await readFile(filePath, 'utf8'), await readFile(filePath, 'utf8'))

  // A cost cap without explicit modelRates is rejected at configuration time: no prices are inferred.
  const noRatesDir = await mkdtemp(join(ROOT, 'preflight-norates-costcap-'))
  await assert.rejects(UsageBudgetLedger.open({ filePath: join(noRatesDir, 'usage-state.json'), config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 10_000, maxCostUsd: 0.01 }] } }), (error) => {
    assert.ok(error instanceof UsageBudgetLedgerError)
    assert.equal(error.code, 'invalid_config')
    assert.equal(error.path, 'budgets[0].maxCostUsd')
    assert.match(error.message, /cost caps require explicit modelRates; no prices are inferred/)
    return true
  })

  // With explicit rates that omit the used model, a cost cap is accepted but admission cannot prove it and blocks.
  const capped = await fresh('preflight-partial-rates-costcap', { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 10_000, maxCostUsd: 0.01 }] })
  assert.equal((await capped.ledger.record({ requestId: 'nr-2', source: 'estimate', model: 'x', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 1000 } })).code, 'recorded')
  const blocked = await capped.ledger.preflight({ teamId: 'team-a', model: 'x', requestTokens: { input: 100 } }, T0)
  assertDecision(blocked, { verdict: 'block', code: 'unpriceable_cost', reasons: ['unpriceable_cost'] })
  assert.equal(blocked.allowed, false)
  assert.match(blocked.reasons[0].message, /cannot prove the cost cap for team:team-a \(team-a\): some current or requested tokens have no explicit rate/)
  assert.deepEqual(blocked.scopes[0].requested, { tokens: 100, pricedTokens: 0, unpricedTokens: 100, costUsdExact: null, tokenCapExceeded: false, costCapExceeded: false })
  assert.deepEqual(blocked.scopes[0].remainingBudget, { tokens: '9000', costUsdExact: '0.01' })
  assert.deepEqual(blocked.remainingBudget, { tokens: '9000', costUsdExact: '0.01' })
  assert.equal(blocked.scopes[0].state, 'ok')
  assert.equal(blocked.scopes[0].forecast.projectedCostUsdExact, '0')
  assert.equal(blocked.scopes[0].forecast.projectedUnpricedTokens, '2000')
  assert.equal(blocked.scopes[0].forecast.costLowerBound, true)
  assert.equal(blocked.scopes[0].forecast.projectedState, 'ok')
})

test('forecast and preflight reject malformed inputs before locking or changing state', async () => {
  const { dir, filePath, ledger } = await fresh('validation', { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 10_000 }] })
  const before = await readFile(filePath, 'utf8')
  const expectForecastError = async (promise, code, field, pattern) => {
    await assert.rejects(promise, (error) => {
      assert.ok(error instanceof UsageForecastError, 'expected UsageForecastError, got ' + String(error))
      assert.equal(error.code, code)
      assert.equal(error.field, field)
      assert.match(error.message, pattern)
      return true
    })
  }
  for (const bad of [null, [], 'x', 5, true]) {
    await expectForecastError(ledger.forecast(T0, bad), 'invalid_options', undefined, /forecast options must be a plain object/)
  }
  const badOptions = [
    [{ windowMs: 0 }, 'windowMs', /windowMs must be a positive safe integer/],
    [{ windowMs: -5 }, 'windowMs', /windowMs must be a positive safe integer/],
    [{ windowMs: 1.5 }, 'windowMs', /windowMs must be a positive safe integer/],
    [{ windowMs: '100' }, 'windowMs', /windowMs must be a positive safe integer/],
    [{ windowMs: Number.MAX_SAFE_INTEGER + 1 }, 'windowMs', /windowMs must be a positive safe integer/],
    [{ horizonMs: 0 }, 'horizonMs', /horizonMs must be a positive safe integer/],
    [{ horizonMs: 1.5 }, 'horizonMs', /horizonMs must be a positive safe integer/],
    [{ horizonMs: null }, 'horizonMs', /horizonMs must be a positive safe integer/],
    [{ extra: 1 }, 'extra', /unknown forecast option "extra"/],
  ]
  for (const [options, field, pattern] of badOptions) {
    await expectForecastError(ledger.forecast(T0, options), 'invalid_options', field, pattern)
  }
  const validRequest = { teamId: 'team-a', model: 'a' }
  // 0 is a valid epoch millisecond; negative, non-integer, non-finite, non-number and out-of-range values are not.
  for (const badNow of [-1, 1.5, NaN, Infinity, '123', null, true, Number.MAX_SAFE_INTEGER]) {
    await assertLedgerError(ledger.forecast(badNow), 'invalid_input', /nowMs must be a safe integer epoch millisecond timestamp/)
    await assertLedgerError(ledger.preflight(validRequest, badNow), 'invalid_input', /nowMs must be a safe integer epoch millisecond timestamp/)
  }
  for (const bad of [null, [], 'x', 5]) {
    await expectForecastError(ledger.preflight(bad, T0), 'invalid_request', undefined, /preflight request must be a plain object/)
  }
  const textRule = /must be non-empty trimmed text without control characters \(at most 160\)/
  const tokenIntegerRule = (field) => new RegExp('^requestTokens\\.' + field + ' must be a non-negative safe integer$')
  const badRequests = [
    [{ teamId: 'team-a', model: 'a', extra: 1 }, 'extra', /unknown preflight request field "extra"/],
    [{ model: 'a' }, 'teamId', new RegExp('^teamId ' + textRule.source)],
    [{ teamId: '', model: 'a' }, 'teamId', new RegExp('^teamId ' + textRule.source)],
    [{ teamId: ' team-a', model: 'a' }, 'teamId', new RegExp('^teamId ' + textRule.source)],
    [{ teamId: 'team\u0007a', model: 'a' }, 'teamId', new RegExp('^teamId ' + textRule.source)],
    [{ teamId: 'x'.repeat(161), model: 'a' }, 'teamId', new RegExp('^teamId ' + textRule.source)],
    [{ teamId: 'team-a' }, 'model', new RegExp('^model ' + textRule.source)],
    [{ teamId: 'team-a', model: '  ' }, 'model', new RegExp('^model ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', projectId: 7 }, 'projectId', new RegExp('^projectId ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', projectId: '   ' }, 'projectId', new RegExp('^projectId ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', projectId: 'p ' }, 'projectId', new RegExp('^projectId ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', memberId: 5 }, 'memberId', new RegExp('^memberId ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', memberId: '   ' }, 'memberId', new RegExp('^memberId ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', memberId: 'm\u0000' }, 'memberId', new RegExp('^memberId ' + textRule.source)],
    [{ teamId: 'team-a', model: 'a', requestTokens: null }, 'requestTokens', /^requestTokens must be a plain object$/],
    [{ teamId: 'team-a', model: 'a', requestTokens: [] }, 'requestTokens', /^requestTokens must be a plain object$/],
    [{ teamId: 'team-a', model: 'a', requestTokens: 'x' }, 'requestTokens', /^requestTokens must be a plain object$/],
    [{ teamId: 'team-a', model: 'a', requestTokens: { input: 10, reasoning: 5 } }, 'requestTokens.reasoning', /^unknown token category "reasoning"$/],
    [{ teamId: 'team-a', model: 'a', requestTokens: { input: -1 } }, 'requestTokens.input', tokenIntegerRule('input')],
    [{ teamId: 'team-a', model: 'a', requestTokens: { output: 1.5 } }, 'requestTokens.output', tokenIntegerRule('output')],
    [{ teamId: 'team-a', model: 'a', requestTokens: { cacheRead: '5' } }, 'requestTokens.cacheRead', tokenIntegerRule('cacheRead')],
    [{ teamId: 'team-a', model: 'a', requestTokens: { cacheWrite: Number.MAX_SAFE_INTEGER + 1 } }, 'requestTokens.cacheWrite', tokenIntegerRule('cacheWrite')],
    [{ teamId: 'team-a', model: 'a', requestTokens: { input: Number.MAX_SAFE_INTEGER, output: 1 } }, 'requestTokens', /^requestTokens total exceeds the safe integer range$/],
  ]
  for (const [raw, field, pattern] of badRequests) {
    await expectForecastError(ledger.preflight(raw, T0), 'invalid_request', field, pattern)
  }
  await expectForecastError(ledger.preflight(validRequest, T0, { windowMs: 0 }), 'invalid_options', 'windowMs', /windowMs must be a positive safe integer/)
  await expectForecastError(ledger.preflight(validRequest, T0, { horizonMs: -1 }), 'invalid_options', 'horizonMs', /horizonMs must be a positive safe integer/)
  await expectForecastError(ledger.preflight(validRequest, T0, { extra: true }), 'invalid_options', 'extra', /unknown forecast option "extra"/)
  // None of the rejected calls may touch the durable file or leave a lock behind.
  assert.equal(await readFile(filePath, 'utf8'), before)
  assert.deepEqual(await readdir(dir), ['usage-state.json'])
  const clean = await ledger.forecast(T0)
  assert.equal(clean.totals.observed.totalTokens, 0)
  assert.equal(clean.totals.observed.requestCount, 0)
  assert.equal(await readFile(filePath, 'utf8'), before)
  assert.deepEqual(await readdir(dir), ['usage-state.json'])
})

test('forecast and preflight fail closed on corrupt, missing or locked durable state', async () => {
  const request = { teamId: 'team-a', model: 'a', requestTokens: { input: 100 } }
  const { dir, filePath, ledger } = await fresh('fail-corrupt', { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] })
  assert.equal((await ledger.record({ requestId: 'fc-1', source: 'estimate', model: 'a', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 700, output: 100 } })).code, 'recorded')
  const corrupt = '{"state": {"clockMs": 17, "config": '
  await writeFile(filePath, corrupt, 'utf8')
  const blocked = await ledger.preflight(request, T0)
  assertDecision(blocked, { verdict: 'block', code: 'state_unavailable', reasons: ['state_unavailable'], scopes: [] })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.evaluatedAtMs, T0)
  assert.equal(blocked.activeDay, '2026-06-15')
  assert.equal(blocked.teamId, 'team-a')
  assert.equal(blocked.projectId, null)
  assert.equal(blocked.memberId, null)
  assert.equal(blocked.model, 'a')
  assert.equal(blocked.windowMs, 86_400_000)
  assert.equal(blocked.horizonMs, 86_400_000)
  assert.equal(blocked.costNotice, 'USD values are rate-card estimates calculated from explicit model rates and are never billed amounts.')
  assert.deepEqual(blocked.remainingBudget, { tokens: null, costUsdExact: null })
  assert.equal(blocked.reasons.length, 1)
  assert.equal(blocked.reasons[0].scope, null)
  assert.equal(blocked.reasons[0].scopeId, null)
  assert.equal(blocked.reasons[0].ruleId, null)
  assert.match(blocked.reasons[0].message, /^usage ledger unavailable; refusing admission: invalid_state: /)
  assert.equal(await readFile(filePath, 'utf8'), corrupt, 'a blocked preflight must not repair or rewrite corrupt state')
  assert.deepEqual(await readdir(dir), ['usage-state.json'], 'a blocked preflight must release its lock')
  await assertLedgerError(ledger.forecast(T0), 'invalid_state')
  assert.equal(await readFile(filePath, 'utf8'), corrupt, 'a rejected forecast must not rewrite corrupt state')
  assert.deepEqual(await readdir(dir), ['usage-state.json'])

  const missing = await fresh('fail-missing', { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] })
  assert.equal((await missing.ledger.record({ requestId: 'fm-1', source: 'estimate', model: 'a', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 100 } })).code, 'recorded')
  await unlink(missing.filePath)
  const missingBlocked = await missing.ledger.preflight(request, T0)
  assertDecision(missingBlocked, { verdict: 'block', code: 'state_unavailable', reasons: ['state_unavailable'], scopes: [] })
  assert.match(missingBlocked.reasons[0].message, /^usage ledger unavailable; refusing admission: invalid_state: usage ledger state file is missing; refusing to reset caps automatically$/)
  assert.deepEqual(missingBlocked.remainingBudget, { tokens: null, costUsdExact: null })
  await assert.rejects(readFile(missing.filePath, 'utf8'), (error) => error.code === 'ENOENT')
  assert.deepEqual(await readdir(missing.dir), [], 'a blocked preflight must not recreate a missing state file or leave a lock')
  await assertLedgerError(missing.ledger.forecast(T0), 'invalid_state')
  await assert.rejects(readFile(missing.filePath, 'utf8'), (error) => error.code === 'ENOENT')
  assert.deepEqual(await readdir(missing.dir), [])

  const busy = await fresh('fail-busy', { modelRates: RATES, budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }, { lockTimeoutMs: 120, lockStaleMs: 30_000 })
  assert.equal((await busy.ledger.record({ requestId: 'fb-1', source: 'estimate', model: 'a', atMs: T0 - HOUR, teamId: 'team-a', tokens: { input: 800 } })).code, 'recorded')
  const stateBefore = await readFile(busy.filePath, 'utf8')
  const lockPath = join(busy.dir, '.' + basename(busy.filePath) + '.lock')
  const held = JSON.stringify({ pid: process.pid, token: 'held-by-another-writer', at: Date.now() })
  await writeFile(lockPath, held, 'utf8')
  try {
    await assertLedgerError(busy.ledger.forecast(T0), 'lock_timeout', /timed out waiting for usage ledger lock/)
    const busyBlocked = await busy.ledger.preflight(request, T0)
    assertDecision(busyBlocked, { verdict: 'block', code: 'state_unavailable', reasons: ['state_unavailable'], scopes: [] })
    assert.match(busyBlocked.reasons[0].message, /^usage ledger unavailable; refusing admission: lock_timeout: timed out waiting for usage ledger lock /)
    assert.deepEqual(busyBlocked.remainingBudget, { tokens: null, costUsdExact: null })
    assert.equal(await readFile(busy.filePath, 'utf8'), stateBefore, 'contended reads must not change durable state')
    assert.equal(await readFile(lockPath, 'utf8'), held, 'contended reads must not steal or overwrite another writer lock')
    assert.deepEqual((await readdir(busy.dir)).sort(), ['.' + basename(busy.filePath) + '.lock', 'usage-state.json'].sort())
  } finally {
    await unlink(lockPath)
  }
  const recovered = await busy.ledger.forecast(T0)
  assert.equal(recovered.totals.observed.totalTokens, 800)
  assert.equal(await readFile(busy.filePath, 'utf8'), stateBefore)
  assert.deepEqual(await readdir(busy.dir), ['usage-state.json'])
})
