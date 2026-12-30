import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ResourceGovernor,
  ResourceGovernorConfigError,
  ResourceGovernorInputError,
  resolveGovernorBudget,
  validateGovernorConfig,
  TOKEN_CATEGORIES,
  BUDGET_REASONS,
  DEFAULT_WARNING_RATIO,
  GOVERNOR_STATE_VERSION,
} from '../src/resource-governor.ts'

const RATES = {
  m1: { inputUsdPerMillion: 2, outputUsdPerMillion: 8, cacheReadUsdPerMillion: 0.5, cacheWriteUsdPerMillion: 2.5 },
}

function usage(overrides = {}) {
  return { id: 'e1', memberId: 'a', atMs: 1000, model: 'm1', tokens: { input: 10 }, ...overrides }
}

function byId(snapshot, memberId) {
  const status = snapshot.members.find(member => member.memberId === memberId)
  assert.ok(status, 'member ' + memberId + ' is missing from snapshot')
  return status
}

function expectConfigError(fn, path) {
  assert.throws(fn, error => {
    assert.ok(error instanceof ResourceGovernorConfigError, 'expected ResourceGovernorConfigError, got ' + error)
    assert.equal(error.code, 'invalid_config')
    if (path !== undefined) {
      assert.equal(error.path, path)
      assert.ok(error.message.startsWith(path + ': '), 'message should start with path: ' + error.message)
    }
    return true
  })
}

function expectInputError(fn, pattern) {
  assert.throws(fn, error => {
    assert.ok(error instanceof ResourceGovernorInputError, 'expected ResourceGovernorInputError, got ' + error)
    assert.equal(error.code, 'invalid_input')
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

// ---------------------------------------------------------------------------
// Configuration validation and resolution
// ---------------------------------------------------------------------------

test('constants expose canonical token categories and reason order', () => {
  assert.deepEqual([...TOKEN_CATEGORIES], ['input', 'output', 'cacheRead', 'cacheWrite'])
  assert.deepEqual([...BUDGET_REASONS], ['token', 'cost', 'wall', 'stalled'])
  assert.equal(DEFAULT_WARNING_RATIO, 0.8)
  assert.equal(GOVERNOR_STATE_VERSION, 1)
})

test('resolves team defaults, per-member overrides and explicit null disables', () => {
  const config = {
    teamDefaults: { maxTokens: 1000, maxCostUsd: 5, maxWallTimeMs: 60000, stallTimeoutMs: 5000, stallGraceMs: 2000 },
    members: {
      alice: { maxTokens: 200 },
      bob: { maxCostUsd: null, stallTimeoutMs: 9000 },
      carol: { maxTokens: null, stallGraceMs: null },
    },
    modelRates: RATES,
    warningRatio: 0.75,
  }
  validateGovernorConfig(config)
  const defaults = { maxTokens: 1000, maxCostUsd: 5, maxWallTimeMs: 60000, stallTimeoutMs: 5000, stallGraceMs: 2000 }
  assert.deepEqual(resolveGovernorBudget(config, 'alice'), { ...defaults, maxTokens: 200 })
  assert.deepEqual(resolveGovernorBudget(config, 'bob'), { ...defaults, maxCostUsd: null, stallTimeoutMs: 9000 })
  assert.deepEqual(resolveGovernorBudget(config, 'carol'), { ...defaults, maxTokens: null, stallGraceMs: 0 })
  assert.deepEqual(resolveGovernorBudget(config, 'dave'), defaults)

  const governor = new ResourceGovernor(config)
  assert.deepEqual(governor.budgetFor('alice'), { ...defaults, maxTokens: 200 })
  assert.deepEqual(governor.budgetFor('carol'), { ...defaults, maxTokens: null, stallGraceMs: 0 })
  assert.deepEqual(governor.budgetFor('never-registered'), defaults)
  expectInputError(() => governor.budgetFor(''), /memberId/)
  expectInputError(() => resolveGovernorBudget(config, ''), /memberId/)
})

test('a member override can enable a budget that team defaults disable', () => {
  const config = {
    teamDefaults: { maxTokens: null, maxWallTimeMs: null, stallTimeoutMs: null, stallGraceMs: 500 },
    members: { a: { maxTokens: 5, stallTimeoutMs: 100 } },
  }
  assert.deepEqual(resolveGovernorBudget(config, 'a'), { maxTokens: 5, maxCostUsd: null, maxWallTimeMs: null, stallTimeoutMs: 100, stallGraceMs: 500 })
  assert.deepEqual(resolveGovernorBudget(config, 'b'), { maxTokens: null, maxCostUsd: null, maxWallTimeMs: null, stallTimeoutMs: null, stallGraceMs: 0 })
  const governor = new ResourceGovernor(config)
  governor.registerMember({ memberId: 'a', atMs: 0 })
  governor.registerMember({ memberId: 'b', atMs: 0 })
  assert.equal(governor.recordUsage(usage({ id: 'a1', memberId: 'a', atMs: 1, tokens: { input: 5 } })).status.state, 'exhausted')
  assert.equal(governor.recordUsage(usage({ id: 'b1', memberId: 'b', atMs: 1, tokens: { input: 5_000_000 } })).status.state, 'ok')
  const result = governor.tick(10)
  assert.deepEqual(result.actions.map(action => action.target.memberId), ['a'])
  assert.equal(result.summary.ok, 1)
  assert.equal(result.summary.exhausted, 1)
})

test('accepts unlimited/disabled budgets and explicit zero prices', () => {
  validateGovernorConfig({})
  validateGovernorConfig({ teamDefaults: { maxTokens: null, maxCostUsd: null, maxWallTimeMs: null, stallTimeoutMs: null, stallGraceMs: null } })
  validateGovernorConfig({ warningRatio: 0.000001 })
  validateGovernorConfig({ warningRatio: 0.999999 })
  const governor = new ResourceGovernor()
  assert.deepEqual(governor.budgetFor('anyone'), { maxTokens: null, maxCostUsd: null, maxWallTimeMs: null, stallTimeoutMs: null, stallGraceMs: 0 })

  const freeRates = { free: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheReadUsdPerMillion: 0, cacheWriteUsdPerMillion: 0 } }
  validateGovernorConfig({ modelRates: freeRates, teamDefaults: { maxCostUsd: 0.01 } })
  const free = new ResourceGovernor({ modelRates: freeRates, teamDefaults: { maxCostUsd: 0.01 } })
  const recorded = free.recordUsage(usage({ memberId: 'a', atMs: 10, model: 'free', tokens: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 } }))
  assert.equal(recorded.accepted, true)
  assert.equal(recorded.status.state, 'ok')
  assert.deepEqual(recorded.status.warningReasons, [])
  assert.deepEqual(recorded.status.cost, { kind: 'estimate', estimatedUsd: 0, exactUsd: '0', limitUsd: 0.01, complete: true, unpricedTokens: 0 })
})

test('rejects malformed token, wall, stall, grace and cost limit values', () => {
  const badIntegers = [0, -1, 1.5, NaN, Infinity, -Infinity, '10', true, {}, [], Number.MAX_SAFE_INTEGER + 1]
  for (const key of ['maxTokens', 'maxWallTimeMs', 'stallTimeoutMs', 'stallGraceMs']) {
    for (const bad of badIntegers) {
      expectConfigError(() => validateGovernorConfig({ teamDefaults: { [key]: bad } }), 'teamDefaults.' + key)
    }
    expectConfigError(() => validateGovernorConfig({ members: { alice: { [key]: 0 } } }), 'members.alice.' + key)
  }
  for (const bad of [0, -0.01, NaN, Infinity, -Infinity, '0.5', true, {}, []]) {
    expectConfigError(() => validateGovernorConfig({ teamDefaults: { maxCostUsd: bad }, modelRates: RATES }), 'teamDefaults.maxCostUsd')
  }
})

test('rejects unknown config and budget fields instead of silently disabling budgets', () => {
  expectConfigError(() => validateGovernorConfig({ maxToken: 100 }), 'config.maxToken')
  expectConfigError(() => validateGovernorConfig({ teamDefaults: { maxToken: 100 } }), 'teamDefaults.maxToken')
  expectConfigError(() => validateGovernorConfig({ members: { alice: { stallTimeoutMS: 10 } } }), 'members.alice.stallTimeoutMS')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1 } } }), 'modelRates.m1.cachedInputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ members: [] }), 'members')
  expectConfigError(() => validateGovernorConfig({ members: null }), 'members')
  expectConfigError(() => validateGovernorConfig({ teamDefaults: null }), 'teamDefaults')
  expectConfigError(() => validateGovernorConfig({ members: { '': {} } }), 'members')
  expectConfigError(() => validateGovernorConfig({ modelRates: { '': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } } }), 'modelRates')
  expectConfigError(() => new ResourceGovernor(null), 'config')
  expectConfigError(() => new ResourceGovernor([]), 'config')
})

test('rejects malformed explicit model rates', () => {
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { outputUsdPerMillion: 1 } } }), 'modelRates.m1.inputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: 1 } } }), 'modelRates.m1.outputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: -1, outputUsdPerMillion: 1 } } }), 'modelRates.m1.inputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: NaN } } }), 'modelRates.m1.outputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: Infinity, outputUsdPerMillion: 1 } } }), 'modelRates.m1.inputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: '2', outputUsdPerMillion: 1 } } }), 'modelRates.m1.inputUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cacheReadUsdPerMillion: null } } }), 'modelRates.m1.cacheReadUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cacheWriteUsdPerMillion: -0.1 } } }), 'modelRates.m1.cacheWriteUsdPerMillion')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: null } }), 'modelRates.m1')
  expectConfigError(() => validateGovernorConfig({ modelRates: { m1: [] } }), 'modelRates.m1')
  expectConfigError(() => validateGovernorConfig({ modelRates: [] }), 'modelRates')
  expectConfigError(() => validateGovernorConfig({ modelRates: 'prices' }), 'modelRates')
})

test('rejects malformed warning ratios', () => {
  for (const bad of [0, 1, 1.1, -0.2, NaN, Infinity, -Infinity, '0.8', null, true]) {
    expectConfigError(() => validateGovernorConfig({ warningRatio: bad }), 'warningRatio')
  }
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  assert.equal(governor.recordUsage(usage({ memberId: 'a', atMs: 1, tokens: { input: 80 } })).status.state, 'warning')
})

test('requires explicit modelRates for every estimated cost budget', () => {
  expectConfigError(() => validateGovernorConfig({ teamDefaults: { maxCostUsd: 1 } }), 'teamDefaults.maxCostUsd')
  expectConfigError(() => validateGovernorConfig({ teamDefaults: { maxCostUsd: 1 }, modelRates: {} }), 'teamDefaults.maxCostUsd')
  expectConfigError(() => validateGovernorConfig({ members: { alice: { maxCostUsd: 1 } } }), 'members.alice.maxCostUsd')
  expectConfigError(() => validateGovernorConfig({ modelRates: {}, members: { alice: { maxCostUsd: 0.01 } } }), 'members.alice.maxCostUsd')
  validateGovernorConfig({ teamDefaults: { maxCostUsd: null }, members: { alice: { maxCostUsd: null } } })
  expectConfigError(() => validateGovernorConfig({ teamDefaults: { maxCostUsd: 1 }, modelRates: { m1: { inputUsdPerMillion: 1 } } }), 'modelRates.m1.outputUsdPerMillion')
})

test('rejects stall timeout plus grace overflow in defaults and resolved overrides', () => {
  expectConfigError(
    () => validateGovernorConfig({ teamDefaults: { stallTimeoutMs: Number.MAX_SAFE_INTEGER - 10, stallGraceMs: 100 } }),
    'teamDefaults.stallGraceMs',
  )
  expectConfigError(
    () => validateGovernorConfig({ teamDefaults: { stallGraceMs: 500 }, members: { a: { stallTimeoutMs: Number.MAX_SAFE_INTEGER } } }),
    'members.a.stallGraceMs',
  )
  validateGovernorConfig({ teamDefaults: { stallTimeoutMs: Number.MAX_SAFE_INTEGER - 100, stallGraceMs: 100 } })
})

// ---------------------------------------------------------------------------
// Token accounting, warning bands, equality boundaries and limits
// ---------------------------------------------------------------------------

test('token warning and exhaustion honor exact equality boundaries', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  let result = governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 1, tokens: { input: 79 } }))
  assert.equal(result.status.usage.totalTokens, 79)
  assert.equal(result.status.state, 'ok')
  assert.deepEqual(result.status.reasons, [])
  result = governor.recordUsage(usage({ id: 'e2', memberId: 'a', atMs: 2, tokens: { input: 1 } }))
  assert.equal(result.status.usage.totalTokens, 80)
  assert.equal(result.status.state, 'warning')
  assert.deepEqual(result.status.reasons, ['token'])
  assert.deepEqual(result.status.warningReasons, ['token'])
  assert.deepEqual(result.status.exhaustedReasons, [])
  result = governor.recordUsage(usage({ id: 'e3', memberId: 'a', atMs: 3, tokens: { input: 19 } }))
  assert.equal(result.status.usage.totalTokens, 99)
  assert.equal(result.status.state, 'warning')
  result = governor.recordUsage(usage({ id: 'e4', memberId: 'a', atMs: 4, tokens: { input: 1 } }))
  assert.equal(result.status.usage.totalTokens, 100)
  assert.equal(result.status.state, 'exhausted')
  assert.deepEqual(result.status.reasons, ['token'])
  assert.deepEqual(result.status.exhaustedReasons, ['token'])
  assert.deepEqual(result.status.warningReasons, [])
  result = governor.recordUsage(usage({ id: 'e5', memberId: 'a', atMs: 5, tokens: { input: 1 } }))
  assert.equal(result.status.usage.totalTokens, 101)
  assert.equal(result.status.state, 'exhausted')
  const resultTick = governor.tick(5)
  assert.deepEqual(resultTick.summary, { ok: 0, warning: 0, exhausted: 1, terminal: 0 })
  assert.equal(resultTick.actions.length, 1)
  assert.deepEqual(resultTick.actions[0].reasons, ['token'])
})

test('custom warningRatio uses exact rational comparisons', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 5 }, warningRatio: 0.6 })
  assert.equal(governor.recordUsage(usage({ id: 'e1', atMs: 1, tokens: { input: 2 } })).status.state, 'ok')
  assert.equal(governor.recordUsage(usage({ id: 'e2', atMs: 2, tokens: { input: 1 } })).status.state, 'warning')
  assert.equal(governor.recordUsage(usage({ id: 'e3', atMs: 3, tokens: { input: 2 } })).status.state, 'exhausted')

  const quarter = new ResourceGovernor({ teamDefaults: { maxTokens: 4 }, warningRatio: 0.75 })
  assert.equal(quarter.recordUsage(usage({ id: 'q1', atMs: 1, tokens: { input: 2 } })).status.state, 'ok')
  const warning = quarter.recordUsage(usage({ id: 'q2', atMs: 2, tokens: { input: 1 } }))
  assert.equal(warning.status.state, 'warning')
  assert.equal(warning.status.budget.warningRatio, 0.75)
})

test('unlimited token budgets stay ok across large usage', () => {
  const governor = new ResourceGovernor()
  governor.registerMember({ memberId: 'a', atMs: 0 })
  let status
  for (let index = 0; index < 5; index += 1) {
    status = governor.recordUsage(usage({ id: 'e' + index, atMs: index + 1, tokens: { input: 200_000_000_000 } })).status
  }
  assert.equal(status.usage.totalTokens, 1_000_000_000_000)
  assert.equal(status.state, 'ok')
  assert.equal(status.budget.maxTokens, null)
})

test('token categories accumulate separately and total all four', () => {
  const governor = new ResourceGovernor({ modelRates: RATES })
  const first = governor.recordUsage(usage({ id: 'e1', atMs: 10, tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 } }))
  assert.equal(first.status.usage.totalTokens, 100)
  assert.deepEqual(first.status.usage.tokensByCategory, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 })
  assert.equal(first.status.cost.estimatedUsd, 0.000295)
  assert.equal(first.status.cost.exactUsd, '0.000295')
  const second = governor.recordUsage(usage({ id: 'e2', atMs: 20, tokens: { input: 5, cacheWrite: 7 } }))
  assert.equal(second.status.usage.totalTokens, 112)
  assert.deepEqual(second.status.usage.tokensByCategory, { input: 15, output: 20, cacheRead: 30, cacheWrite: 47 })
  assert.deepEqual(second.status.usage.byModel.m1, {
    totalTokens: 112,
    tokensByCategory: { input: 15, output: 20, cacheRead: 30, cacheWrite: 47 },
  })
  assert.equal(second.status.cost.exactUsd, '0.0003225')
  assert.equal(second.status.usage.lastModel, 'm1')
})

test('zero-token usage events are accepted, counted once and counted as duplicates on replay', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 10 } })
  const first = governor.recordUsage(usage({ tokens: {} }))
  assert.deepEqual({ accepted: first.accepted, duplicate: first.duplicate, code: first.code }, { accepted: true, duplicate: false, code: 'recorded' })
  assert.equal(first.status.usage.totalTokens, 0)
  assert.equal(first.status.usage.eventCount, 1)
  const replay = governor.recordUsage(usage({ tokens: {} }))
  assert.equal(replay.accepted, false)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.code, 'duplicate')
  assert.equal(replay.status.usage.eventCount, 1)
  assert.equal(replay.status.usage.duplicateEventsIgnored, 1)
})

test('rejects malformed usage events without mutating state or marking ids seen', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', atMs: 100 })
  const baseline = governor.exportState()
  const badEvents = [
    null,
    undefined,
    [],
    'usage',
    {},
    usage({ id: '' }),
    usage({ id: 5 }),
    usage({ memberId: '' }),
    usage({ memberId: null }),
    usage({ taskId: '' }),
    usage({ taskId: 7 }),
    usage({ atMs: -1 }),
    usage({ atMs: NaN }),
    usage({ atMs: Infinity }),
    usage({ atMs: '1000' }),
    usage({ atMs: Number.MAX_SAFE_INTEGER + 1 }),
    usage({ model: '' }),
    usage({ model: null }),
    usage({ tokens: null }),
    usage({ tokens: [] }),
    usage({ tokens: '10' }),
    usage({ tokens: { reasoning: 5 } }),
    usage({ tokens: { input: -1 } }),
    usage({ tokens: { input: 1.5 } }),
    usage({ tokens: { input: NaN } }),
    usage({ tokens: { input: Infinity } }),
    usage({ tokens: { input: 1e20 } }),
    usage({ tokens: { input: '5' } }),
    usage({ tokens: { input: null } }),
    usage({ tokens: { input: undefined, output: -2 } }),
  ]
  for (const bad of badEvents) {
    const result = governor.recordUsage(bad)
    assert.equal(result.accepted, false, 'bad event should be rejected: ' + JSON.stringify(bad))
    assert.equal(result.duplicate, false)
    assert.equal(result.code, 'invalid_event')
    assert.equal(typeof result.message, 'string')
    assert.equal(result.status, undefined)
  }
  assert.deepEqual(governor.exportState(), baseline)
  assert.equal(governor.nowMs, 100)

  // A rejected event id is not burned: the corrected payload with the same id is accepted.
  assert.equal(governor.recordUsage(usage({ id: 'retry', tokens: { input: -5 } })).code, 'invalid_event')
  const corrected = governor.recordUsage(usage({ id: 'retry', tokens: { input: 5 } }))
  assert.equal(corrected.code, 'recorded')
  assert.equal(corrected.status.usage.totalTokens, 5)
})

test('rejects cumulative token overflow without poisoning accounting', () => {
  const governor = new ResourceGovernor()
  const first = governor.recordUsage(usage({ id: 'e1', atMs: 1, tokens: { input: Number.MAX_SAFE_INTEGER } }))
  assert.equal(first.accepted, true)
  assert.equal(first.status.usage.totalTokens, Number.MAX_SAFE_INTEGER)
  const baseline = governor.exportState()
  const overflow = governor.recordUsage(usage({ id: 'e2', atMs: 2, tokens: { input: 1 } }))
  assert.equal(overflow.accepted, false)
  assert.equal(overflow.code, 'invalid_event')
  assert.match(overflow.message, /MAX_SAFE_INTEGER/)
  assert.deepEqual(governor.exportState(), baseline)
  // e2 was not marked seen: a zero-token event with that id is accepted.
  assert.equal(governor.recordUsage(usage({ id: 'e2', atMs: 2, tokens: { output: 1 } })).code, 'invalid_event')
  assert.equal(governor.recordUsage(usage({ id: 'e2', atMs: 2, tokens: {} })).code, 'recorded')
})

// ---------------------------------------------------------------------------
// Idempotent replay
// ---------------------------------------------------------------------------

test('replaying a usage event is idempotent and ignores changed payloads', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  const first = governor.recordUsage(usage({ id: 'e1', atMs: 100, tokens: { input: 40 } }))
  assert.deepEqual({ accepted: first.accepted, duplicate: first.duplicate, code: first.code }, { accepted: true, duplicate: false, code: 'recorded' })
  assert.equal(first.status.usage.totalTokens, 40)
  assert.equal(first.status.usage.eventCount, 1)

  const replay = governor.recordUsage(usage({ id: 'e1', atMs: 999, tokens: { input: 90, output: 90 }, model: 'other' }))
  assert.equal(replay.accepted, false)
  assert.equal(replay.duplicate, true)
  assert.equal(replay.code, 'duplicate')
  assert.equal(replay.status.usage.totalTokens, 40)
  assert.deepEqual(replay.status.usage.tokensByCategory, { input: 40, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(replay.status.usage.eventCount, 1)
  assert.equal(replay.status.usage.duplicateEventsIgnored, 1)
  assert.equal(replay.status.usage.lastModel, 'm1')
  assert.equal(governor.nowMs, 100, 'duplicate replay must not advance the logical clock')

  const next = governor.recordUsage(usage({ id: 'e2', atMs: 200, tokens: { output: 10 } }))
  assert.equal(next.accepted, true)
  assert.equal(next.status.usage.totalTokens, 50)
  assert.equal(next.status.usage.eventCount, 2)
  assert.equal(next.status.usage.duplicateEventsIgnored, 1)
})

test('event ids are scoped per member, so identical ids on different members both count', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  governor.registerMember({ memberId: 'b', atMs: 0 })
  assert.equal(governor.recordUsage(usage({ id: 'step-1', memberId: 'a', atMs: 10, tokens: { input: 60 } })).accepted, true)
  assert.equal(governor.recordUsage(usage({ id: 'step-1', memberId: 'b', atMs: 10, tokens: { input: 60 } })).accepted, true)
  assert.equal(governor.getStatus('a').usage.totalTokens, 60)
  assert.equal(governor.getStatus('b').usage.totalTokens, 60)
  const replay = governor.recordUsage(usage({ id: 'step-1', memberId: 'a', atMs: 20, tokens: { input: 60 } }))
  assert.equal(replay.duplicate, true)
  assert.equal(governor.getStatus('a').usage.totalTokens, 60)
  assert.equal(governor.getStatus('b').usage.totalTokens, 60)
  assert.equal(governor.getStatus('b').usage.duplicateEventsIgnored, 0)
})

function coreStatus(status) {
  const { duplicateEventsIgnored, ...usageRest } = status.usage
  return { ...status, usage: usageRest }
}

test('replaying a duplicated telemetry sequence equals the unique sequence', () => {
  const config = { teamDefaults: { maxTokens: 1000, maxCostUsd: 10, maxWallTimeMs: 100_000 }, modelRates: RATES }
  const unique = new ResourceGovernor(config)
  const replayed = new ResourceGovernor(config)
  const events = [
    usage({ id: 'e1', atMs: 100, tokens: { input: 100, output: 10 } }),
    usage({ id: 'e2', atMs: 200, model: 'm2', tokens: { input: 50 } }),
    usage({ id: 'e3', atMs: 300, tokens: { cacheRead: 200, cacheWrite: 50 } }),
  ]
  for (const event of events) unique.recordUsage(event)
  for (const event of [events[0], events[0], events[1], events[2], events[1], events[2], events[0]]) replayed.recordUsage(event)
  const uniqueSnapshot = unique.tick(500)
  const replayedSnapshot = replayed.tick(500)
  assert.deepEqual(uniqueSnapshot.members.map(coreStatus), replayedSnapshot.members.map(coreStatus))
  assert.deepEqual(uniqueSnapshot.actions, replayedSnapshot.actions)
  assert.equal(replayedSnapshot.members[0].usage.duplicateEventsIgnored, 4)
  assert.equal(replayedSnapshot.members[0].usage.eventCount, 3)
  const uniqueState = unique.exportState()
  const replayedState = replayed.exportState()
  assert.equal(replayedState.members[0].duplicatesIgnored, 4)
  uniqueState.members[0].duplicatesIgnored = 0
  replayedState.members[0].duplicatesIgnored = 0
  assert.deepEqual(replayedState, uniqueState)
})

test('replay of a previous-epoch event after reset cannot double count', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 }, modelRates: RATES })
  governor.recordUsage(usage({ id: 'e1', atMs: 100, tokens: { input: 100 } }))
  assert.equal(governor.getStatus('a').state, 'exhausted')
  const reset = governor.resetMember('a', { atMs: 200, taskId: 'task-2' })
  assert.equal(reset.state, 'ok')
  assert.equal(reset.epoch, 1)
  assert.equal(reset.usage.totalTokens, 0)
  const replay = governor.recordUsage(usage({ id: 'e1', atMs: 300, tokens: { input: 100 } }))
  assert.equal(replay.code, 'duplicate')
  assert.equal(governor.getStatus('a').usage.totalTokens, 0)
  assert.equal(governor.getStatus('a').state, 'ok')
  assert.equal(governor.getStatus('a').usage.duplicateEventsIgnored, 1)
  const fresh = governor.recordUsage(usage({ id: 'e2', atMs: 400, tokens: { input: 10 } }))
  assert.equal(fresh.code, 'recorded')
  assert.equal(fresh.status.usage.totalTokens, 10)
})

// ---------------------------------------------------------------------------
// Cost estimates: explicit rates only, exact arithmetic, model changes
// ---------------------------------------------------------------------------

test('without explicit model rates there is no price and no cost budget', () => {
  const governor = new ResourceGovernor()
  const result = governor.recordUsage(usage({ id: 'e1', atMs: 10, model: 'unpriced', tokens: { input: 10_000_000, output: 5_000_000 } }))
  assert.equal(result.status.state, 'ok')
  assert.deepEqual(result.status.cost, {
    kind: 'estimate',
    estimatedUsd: null,
    exactUsd: null,
    limitUsd: null,
    complete: false,
    unpricedTokens: 15_000_000,
  })
  assert.deepEqual(result.status.warningReasons, [])
  assert.deepEqual(result.status.exhaustedReasons, [])
})

test('computes exact estimated USD from explicit per-model category rates', () => {
  const governor = new ResourceGovernor({ modelRates: RATES })
  const first = governor.recordUsage(usage({
    id: 'e1',
    atMs: 10,
    model: 'm1',
    tokens: { input: 500_000, output: 250_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
  }))
  assert.equal(first.status.usage.totalTokens, 2_750_000)
  assert.deepEqual(first.status.cost, { kind: 'estimate', estimatedUsd: 6, exactUsd: '6', limitUsd: null, complete: true, unpricedTokens: 0 })
  assert.equal(first.status.state, 'ok')
  const second = governor.recordUsage(usage({ id: 'e2', atMs: 20, model: 'm1', tokens: { input: 1000 } }))
  assert.equal(second.status.cost.estimatedUsd, 6.002)
  assert.equal(second.status.cost.exactUsd, '6.002')
  assert.equal(second.status.cost.complete, true)
})

test('cost warning and exhaustion boundaries are exact with no floating point drift', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxCostUsd: 0.03 }, modelRates: { m1: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0 } } })
  let result = governor.recordUsage(usage({ id: 'e1', atMs: 1, tokens: { input: 239_999 } }))
  assert.equal(result.status.cost.exactUsd, '0.0239999')
  assert.equal(result.status.state, 'ok')
  assert.deepEqual(result.status.warningReasons, [])
  result = governor.recordUsage(usage({ id: 'e2', atMs: 2, tokens: { input: 1 } }))
  assert.equal(result.status.cost.exactUsd, '0.024')
  assert.equal(result.status.state, 'warning')
  assert.deepEqual(result.status.reasons, ['cost'])
  result = governor.recordUsage(usage({ id: 'e3', atMs: 3, tokens: { input: 59_999 } }))
  assert.equal(result.status.cost.exactUsd, '0.0299999')
  assert.equal(result.status.state, 'warning')
  assert.deepEqual(result.status.exhaustedReasons, [])
  result = governor.recordUsage(usage({ id: 'e4', atMs: 4, tokens: { input: 1 } }))
  assert.equal(result.status.cost.exactUsd, '0.03')
  assert.equal(result.status.cost.estimatedUsd, 0.03)
  assert.equal(result.status.state, 'exhausted')
  assert.deepEqual(result.status.reasons, ['cost'])
  assert.equal(result.status.usage.totalTokens, 300_000)
})

test('many small cost events accumulate exactly to the limit', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxCostUsd: 0.03 }, modelRates: { m1: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0 } } })
  for (let index = 0; index < 2; index += 1) {
    const status = governor.recordUsage(usage({ id: 'e' + index, atMs: index + 1, tokens: { input: 100_000 } })).status
    assert.equal(status.cost.exactUsd, index === 0 ? '0.01' : '0.02')
    assert.equal(status.state, 'ok')
  }
  const final = governor.recordUsage(usage({ id: 'e2', atMs: 3, tokens: { input: 100_000 } })).status
  assert.equal(final.cost.exactUsd, '0.03')
  assert.equal(final.state, 'exhausted')
  assert.deepEqual(final.reasons, ['cost'])
})

test('partial rates leave unpriced tokens out of the priced lower bound and still exhaust when it reaches the limit', () => {
  const rates = { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 1, cacheReadUsdPerMillion: 0.5 } }
  const governor = new ResourceGovernor({ teamDefaults: { maxCostUsd: 1 }, modelRates: rates })
  let result = governor.recordUsage(usage({ id: 'e1', atMs: 1, tokens: { input: 500_000 } }))
  assert.deepEqual(result.status.cost, { kind: 'estimate', estimatedUsd: 0.5, exactUsd: '0.5', limitUsd: 1, complete: true, unpricedTokens: 0 })
  assert.equal(result.status.state, 'ok')
  result = governor.recordUsage(usage({ id: 'e2', atMs: 2, tokens: { cacheRead: 100_000, cacheWrite: 200_000 } }))
  // cacheRead is explicitly priced at 0.5/M (0.05 USD); cacheWrite has no rate and stays unpriced.
  assert.deepEqual(result.status.cost, { kind: 'estimate', estimatedUsd: 0.55, exactUsd: '0.55', limitUsd: 1, complete: false, unpricedTokens: 200_000 })
  assert.equal(result.status.state, 'ok')
  result = governor.recordUsage(usage({ id: 'e3', atMs: 3, tokens: { input: 250_000 } }))
  assert.equal(result.status.cost.exactUsd, '0.8')
  assert.equal(result.status.state, 'warning')
  assert.deepEqual(result.status.reasons, ['cost'])
  assert.equal(result.status.cost.complete, false)
  result = governor.recordUsage(usage({ id: 'e4', atMs: 4, tokens: { input: 200_000 } }))
  assert.equal(result.status.cost.exactUsd, '1')
  assert.equal(result.status.cost.estimatedUsd, 1)
  assert.equal(result.status.state, 'exhausted')
  assert.deepEqual(result.status.reasons, ['cost'])
  assert.equal(result.status.usage.totalTokens, 1_250_000)
  assert.equal(result.status.usage.unpricedTokens, undefined)
  assert.equal(result.status.cost.unpricedTokens, 200_000)
})

test('an unpriced model never invents a price and never triggers cost exhaustion by itself', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxCostUsd: 0.01 }, modelRates: RATES })
  const result = governor.recordUsage(usage({ id: 'e1', atMs: 1, model: 'mystery', tokens: { input: 10_000_000, output: 10_000_000 } }))
  assert.equal(result.status.state, 'ok')
  assert.deepEqual(result.status.cost, {
    kind: 'estimate',
    estimatedUsd: 0,
    exactUsd: '0',
    limitUsd: 0.01,
    complete: false,
    unpricedTokens: 20_000_000,
  })
  assert.deepEqual(result.status.warningReasons, [])
  assert.equal(result.status.usage.lastModel, 'mystery')
  assert.equal(result.status.usage.byModel.mystery.totalTokens, 20_000_000)
})

test('model changes price each event at its own explicitly configured rate without double counting', () => {
  const rates = {
    m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 0 },
    m2: { inputUsdPerMillion: 10, outputUsdPerMillion: 0 },
  }
  const governor = new ResourceGovernor({ teamDefaults: { maxCostUsd: 100 }, modelRates: rates })
  let result = governor.recordUsage(usage({ id: 'e1', atMs: 1, model: 'm1', tokens: { input: 1_000_000 } }))
  assert.equal(result.status.cost.exactUsd, '1')
  result = governor.recordUsage(usage({ id: 'e2', atMs: 2, model: 'm2', tokens: { input: 1_000_000 } }))
  assert.equal(result.status.cost.exactUsd, '11')
  assert.equal(result.status.usage.totalTokens, 2_000_000)
  assert.equal(result.status.usage.lastModel, 'm2')
  assert.deepEqual(result.status.usage.byModel, {
    m1: { totalTokens: 1_000_000, tokensByCategory: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
    m2: { totalTokens: 1_000_000, tokensByCategory: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
  })
  // Replaying the old model's event after the switch is still the same member-scoped event.
  const replay = governor.recordUsage(usage({ id: 'e1', atMs: 3, model: 'm1', tokens: { input: 1_000_000 } }))
  assert.equal(replay.code, 'duplicate')
  assert.equal(replay.status.cost.exactUsd, '11')
  assert.equal(replay.status.usage.totalTokens, 2_000_000)
  result = governor.recordUsage(usage({ id: 'e3', atMs: 4, model: 'm2', tokens: { input: 100_000 } }))
  assert.equal(result.status.cost.exactUsd, '12')
  result = governor.recordUsage(usage({ id: 'e4', atMs: 5, model: 'm3-unpriced', tokens: { input: 500 } }))
  assert.equal(result.status.cost.exactUsd, '12')
  assert.equal(result.status.cost.complete, false)
  assert.equal(result.status.cost.unpricedTokens, 500)
  assert.equal(result.status.usage.totalTokens, 2_100_500)
  assert.equal(result.status.state, 'ok')
})

test('a member override can disable an inherited cost budget while the estimate is still reported', () => {
  const governor = new ResourceGovernor({
    teamDefaults: { maxCostUsd: 0.5 },
    members: { b: { maxCostUsd: null } },
    modelRates: { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 0 } },
  })
  const a = governor.recordUsage(usage({ id: 'a1', memberId: 'a', atMs: 1, model: 'm1', tokens: { input: 500_000 } })).status
  const b = governor.recordUsage(usage({ id: 'b1', memberId: 'b', atMs: 1, model: 'm1', tokens: { input: 1_000_000 } })).status
  assert.equal(a.state, 'exhausted')
  assert.deepEqual(a.reasons, ['cost'])
  assert.equal(a.cost.exactUsd, '0.5')
  assert.equal(b.state, 'ok')
  assert.equal(b.cost.limitUsd, null)
  assert.equal(b.cost.exactUsd, '1')
  assert.equal(b.cost.estimatedUsd, 1)
  const snapshot = governor.tick(2)
  assert.deepEqual(snapshot.actions.map(action => action.target.memberId), ['a'])
})

// ---------------------------------------------------------------------------
// Wall time, monotonic clock and clock jumps
// ---------------------------------------------------------------------------

test('wall time warning and exhaustion honor exact boundaries', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: 10_000 } })
  governor.registerMember({ memberId: 'a', taskId: 'task-a', atMs: 1000 })
  let result = governor.tick(1000)
  assert.equal(byId(result, 'a').state, 'ok')
  assert.equal(byId(result, 'a').timing.wallTimeMs, 0)
  result = governor.tick(8999)
  assert.equal(byId(result, 'a').timing.wallTimeMs, 7999)
  assert.equal(byId(result, 'a').state, 'ok')
  result = governor.tick(9000)
  assert.equal(byId(result, 'a').state, 'warning')
  assert.deepEqual(byId(result, 'a').reasons, ['wall'])
  result = governor.tick(10_999)
  assert.equal(byId(result, 'a').state, 'warning')
  assert.equal(byId(result, 'a').timing.wallTimeMs, 9999)
  result = governor.tick(11_000)
  assert.equal(byId(result, 'a').state, 'exhausted')
  assert.deepEqual(byId(result, 'a').reasons, ['wall'])
  assert.deepEqual(byId(result, 'a').warningReasons, [])
  assert.equal(result.actions.length, 1)
  assert.deepEqual(result.actions[0].reasons, ['wall'])
})

test('wall baseline starts at registration or first observed event', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: 1000 } })
  governor.registerMember({ memberId: 'a', atMs: 5000 })
  assert.equal(byId(governor.tick(5000), 'a').timing.startedAtMs, 5000)
  assert.equal(byId(governor.tick(5799), 'a').state, 'ok')
  assert.equal(byId(governor.tick(5800), 'a').state, 'warning')
  assert.equal(byId(governor.tick(5999), 'a').state, 'warning')
  assert.equal(byId(governor.tick(6000), 'a').state, 'exhausted')
  // Member b is first observed at 7000; its baseline is 7000, not the earlier clock.
  const bResult = governor.recordUsage(usage({ id: 'b1', memberId: 'b', atMs: 7000, tokens: { input: 1 } }))
  assert.equal(bResult.status.timing.startedAtMs, 7000)
  assert.equal(bResult.status.state, 'ok')
  assert.equal(byId(governor.tick(7799), 'b').state, 'ok')
  assert.equal(byId(governor.tick(7800), 'b').state, 'warning')
  assert.equal(byId(governor.tick(7999), 'b').state, 'warning')
  assert.equal(byId(governor.tick(8000), 'b').state, 'exhausted')
  assert.deepEqual(byId(governor.tick(8000), 'b').reasons, ['wall'])
})

test('fractional timestamps compare wall warning boundaries without BigInt conversion errors', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: 1000 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(799.5), 'a').state, 'ok')
  let status = byId(governor.tick(800.5), 'a')
  assert.equal(status.timing.wallTimeMs, 800.5)
  assert.equal(status.state, 'warning')
  assert.deepEqual(status.reasons, ['wall'])
  status = byId(governor.tick(999.9), 'a')
  assert.equal(status.state, 'warning')
  status = byId(governor.tick(1000), 'a')
  assert.equal(status.state, 'exhausted')
  assert.deepEqual(status.reasons, ['wall'])
})

test('wall budget disabled or null never exhausts; member override can enable it', () => {
  const unlimited = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: null } })
  unlimited.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(unlimited.tick(1_000_000_000), 'a').state, 'ok')
  assert.deepEqual(unlimited.snapshot().actions, [])

  const override = new ResourceGovernor({ members: { b: { maxWallTimeMs: 100 } } })
  override.registerMember({ memberId: 'a', atMs: 0 })
  override.registerMember({ memberId: 'b', atMs: 0 })
  const result = override.tick(100)
  assert.equal(byId(result, 'b').state, 'exhausted')
  assert.equal(byId(result, 'a').state, 'ok')
  assert.equal(byId(result, 'a').budget.maxWallTimeMs, null)
  assert.deepEqual(result.actions.map(action => action.target.memberId), ['b'])
})

test('backwards timer observations are clamped to the monotonic high-water mark and reported', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: 1000 } }, { nowMs: 5000 })
  assert.equal(governor.nowMs, 5000)
  governor.registerMember({ memberId: 'a', atMs: 4000 })
  assert.equal(governor.nowMs, 5000, 'registration timestamp before the clock is clamped')
  assert.equal(governor.getStatus('a').timing.startedAtMs, 5000)
  let result = governor.tick(5100)
  assert.deepEqual({ nowMs: result.nowMs, requestedNowMs: result.requestedNowMs, previousNowMs: result.previousNowMs, clockAdjusted: result.clockAdjusted }, { nowMs: 5100, requestedNowMs: 5100, previousNowMs: 5000, clockAdjusted: false })
  result = governor.tick(100)
  assert.equal(result.nowMs, 5100)
  assert.equal(result.requestedNowMs, 100)
  assert.equal(result.previousNowMs, 5100)
  assert.equal(result.clockAdjusted, true)
  assert.equal(result.members[0].timing.wallTimeMs, 100)
  assert.equal(governor.nowMs, 5100)
  result = governor.tick(5000)
  assert.equal(result.clockAdjusted, true)
  assert.equal(byId(result, 'a').state, 'ok')
  result = governor.tick(6000)
  assert.equal(result.clockAdjusted, false)
  assert.equal(byId(result, 'a').state, 'exhausted')
  assert.deepEqual(byId(result, 'a').reasons, ['wall'])
  // Rolling the host clock back after exhaustion cannot clear the wall reason or rewind elapsed time.
  result = governor.tick(100)
  assert.equal(result.clockAdjusted, true)
  assert.equal(result.nowMs, 6000)
  assert.equal(byId(result, 'a').state, 'exhausted')
  assert.equal(byId(result, 'a').timing.wallTimeMs, 1000)
  assert.equal(governor.snapshot(10).nowMs, 6000)
  assert.equal(byId(governor.snapshot(10), 'a').state, 'exhausted')
})

test('event timestamps before the logical clock are applied at the clock, never rewinding time', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: 1500, maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', atMs: 1000 })
  const used = governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 1500, tokens: { input: 10 } }))
  assert.equal(used.status.timing.observedAtMs, 1500)
  assert.equal(governor.nowMs, 1500)
  const progress = governor.recordProgress({ memberId: 'a', atMs: 1200 })
  assert.equal(progress.accepted, true)
  assert.equal(progress.status.timing.lastProgressAtMs, 1500)
  assert.equal(progress.status.timing.observedAtMs, 1500)
  const oldUsage = governor.recordUsage(usage({ id: 'e2', memberId: 'a', atMs: 1100, tokens: { input: 5 } }))
  assert.equal(oldUsage.accepted, true)
  assert.equal(oldUsage.status.usage.totalTokens, 15)
  assert.equal(oldUsage.status.timing.observedAtMs, 1500)
  assert.equal(governor.nowMs, 1500)
  assert.equal(byId(governor.tick(2499), 'a').state, 'warning')
  const exhausted = byId(governor.tick(2500), 'a')
  assert.equal(exhausted.state, 'exhausted')
  assert.deepEqual(exhausted.reasons, ['wall'])
})

test('a forward clock jump triggers wall and stall exhaustion immediately in canonical reason order', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxWallTimeMs: 1000, stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(100), 'a').state, 'ok')
  const jumped = governor.tick(100_000)
  const status = byId(jumped, 'a')
  assert.equal(status.state, 'exhausted')
  assert.deepEqual(status.reasons, ['wall', 'stalled'])
  assert.deepEqual(jumped.actions[0].reasons, ['wall', 'stalled'])
  assert.equal(jumped.members[0].timing.wallTimeMs, 100_000)
})

// ---------------------------------------------------------------------------
// Stall detection: soft timeout, grace, meaningful progress and heartbeats
// ---------------------------------------------------------------------------

test('stall timeout warns and grace exhaustion honors exact boundaries', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(999), 'a').state, 'ok')
  let result = governor.tick(1000)
  assert.equal(byId(result, 'a').state, 'warning')
  assert.deepEqual(byId(result, 'a').reasons, ['stalled'])
  assert.deepEqual(byId(result, 'a').warningReasons, ['stalled'])
  assert.deepEqual(result.actions, [])
  assert.equal(byId(governor.tick(1499), 'a').state, 'warning')
  result = governor.tick(1500)
  assert.equal(byId(result, 'a').state, 'exhausted')
  assert.deepEqual(byId(result, 'a').reasons, ['stalled'])
  assert.deepEqual(byId(result, 'a').warningReasons, [])
  assert.equal(byId(result, 'a').timing.sinceLastProgressMs, 1500)
  assert.deepEqual(result.actions.map(action => action.target.memberId), ['a'])
  assert.deepEqual(result.actions[0].reasons, ['stalled'])
  assert.equal(byId(governor.tick(50_000), 'a').state, 'exhausted')
})

test('meaningful progress before the hard deadline clears the stall warning and resets the timer', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(1000), 'a').state, 'warning')
  const progress = governor.recordProgress({ memberId: 'a', atMs: 1200 })
  assert.equal(progress.accepted, true)
  assert.equal(progress.status.state, 'ok')
  assert.equal(progress.status.timing.lastProgressAtMs, 1200)
  assert.equal(progress.status.timing.sinceLastProgressMs, 0)
  assert.equal(byId(governor.tick(2199), 'a').state, 'ok')
  assert.equal(byId(governor.tick(2200), 'a').state, 'warning')
  const exhausted = byId(governor.tick(2700), 'a')
  assert.equal(exhausted.state, 'exhausted')
  assert.deepEqual(exhausted.reasons, ['stalled'])
})

test('a heartbeat during grace extends the hard deadline but never clears the stall warning', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(1100), 'a').state, 'warning')
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 1200 })
  assert.equal(heartbeat.accepted, true)
  assert.equal(heartbeat.status.state, 'warning')
  assert.deepEqual(heartbeat.status.reasons, ['stalled'])
  assert.equal(heartbeat.status.timing.lastHeartbeatAtMs, 1200)
  assert.equal(heartbeat.status.timing.lastProgressAtMs, 0)
  // Hard deadline moved from 1500 to 1200 + 500 = 1700.
  assert.equal(byId(governor.tick(1699), 'a').state, 'warning')
  const exhausted = byId(governor.tick(1700), 'a')
  assert.equal(exhausted.state, 'exhausted')
  assert.deepEqual(exhausted.reasons, ['stalled'])
  assert.equal(exhausted.timing.sinceLastHeartbeatMs, 500)
})

test('a heartbeat before the soft timeout does not extend the hard deadline', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 500 })
  assert.equal(heartbeat.status.state, 'ok')
  assert.equal(byId(governor.tick(1499), 'a').state, 'warning')
  const exhausted = byId(governor.tick(1500), 'a')
  assert.equal(exhausted.state, 'exhausted')
  assert.deepEqual(exhausted.reasons, ['stalled'])
})

test('a heartbeat at the exact hard deadline cannot rescue an already-elapsed stall window', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 1500 })
  assert.equal(heartbeat.accepted, true)
  assert.equal(heartbeat.status.state, 'exhausted')
  assert.deepEqual(heartbeat.status.reasons, ['stalled'])
  assert.equal(byId(governor.tick(1501), 'a').state, 'exhausted')
})

test('a heartbeat strictly before the deadline extends grace to heartbeat plus grace', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 1499 })
  assert.equal(heartbeat.status.state, 'warning')
  assert.equal(byId(governor.tick(1998), 'a').state, 'warning')
  assert.equal(byId(governor.tick(1999), 'a').state, 'exhausted')
})

test('continuous heartbeats hold warning without exhaustion until heartbeats stop', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(1100), 'a').state, 'warning')
  assert.equal(governor.recordHeartbeat({ memberId: 'a', atMs: 1200 }).status.state, 'warning')
  assert.equal(byId(governor.tick(1600), 'a').state, 'warning')
  // 1699 is strictly before the current hard deadline of 1700.
  assert.equal(governor.recordHeartbeat({ memberId: 'a', atMs: 1699 }).status.state, 'warning')
  assert.equal(byId(governor.tick(2198), 'a').state, 'warning')
  const exhausted = byId(governor.tick(2199), 'a')
  assert.equal(exhausted.state, 'exhausted')
  assert.deepEqual(exhausted.reasons, ['stalled'])
})

test('stall exhaustion is latched until reset even after later progress or heartbeat', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(1500), 'a').state, 'exhausted')
  const progress = governor.recordProgress({ memberId: 'a', atMs: 1600 })
  assert.equal(progress.accepted, true)
  assert.equal(progress.status.state, 'exhausted')
  assert.deepEqual(progress.status.reasons, ['stalled'])
  assert.equal(progress.status.timing.lastProgressAtMs, 1600)
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 1700 })
  assert.equal(heartbeat.status.state, 'exhausted')
  assert.equal(byId(governor.tick(1700), 'a').state, 'exhausted')
  const reset = governor.resetMember('a', { atMs: 1800 })
  assert.equal(reset.state, 'ok')
  assert.deepEqual(reset.exhaustedReasons, [])
  assert.equal(byId(governor.tick(2800), 'a').state, 'warning')
  assert.equal(byId(governor.tick(3300), 'a').state, 'exhausted')
})

test('zero grace exhausts directly at the stall timeout with no warning window', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(999), 'a').state, 'ok')
  const result = governor.tick(1000)
  assert.equal(byId(result, 'a').state, 'exhausted')
  assert.deepEqual(byId(result, 'a').reasons, ['stalled'])
  assert.deepEqual(byId(result, 'a').warningReasons, [])
})

test('disabled stall detection ignores progress gaps; grace alone has no effect', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: null, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  assert.equal(byId(governor.tick(1_000_000), 'a').state, 'ok')
  assert.deepEqual(byId(governor.snapshot(), 'a').warningReasons, [])
  assert.equal(byId(governor.snapshot(), 'a').budget.stallTimeoutMs, null)
  assert.equal(byId(governor.snapshot(), 'a').budget.stallGraceMs, 0)
  const record = governor.recordHeartbeat({ memberId: 'a', atMs: 1_000_001 })
  assert.equal(record.status.state, 'ok')
  assert.deepEqual(record.status.warningReasons, [])
})

// ---------------------------------------------------------------------------
// Multi-dimension states, reason ordering and recovery
// ---------------------------------------------------------------------------

test('warning and exhaustion reasons combine across dimensions in canonical order', () => {
  const governor = new ResourceGovernor({
    teamDefaults: { maxTokens: 100, maxCostUsd: 0.001, maxWallTimeMs: 3000, stallTimeoutMs: 2000, stallGraceMs: 1000 },
    modelRates: { m1: { inputUsdPerMillion: 10, outputUsdPerMillion: 0 } },
  })
  governor.registerMember({ memberId: 'a', taskId: 'task-a', atMs: 0 })
  let status = governor.recordUsage(usage({ id: 'e1', atMs: 100, tokens: { input: 79 } })).status
  assert.equal(status.state, 'ok')
  assert.equal(status.cost.exactUsd, '0.00079')
  status = governor.recordUsage(usage({ id: 'e2', atMs: 200, tokens: { input: 1 } })).status
  assert.equal(status.state, 'warning')
  assert.deepEqual(status.reasons, ['token', 'cost'])
  status = byId(governor.tick(800), 'a')
  assert.equal(status.state, 'warning')
  assert.deepEqual(status.reasons, ['token', 'cost'])
  status = byId(governor.tick(2600), 'a')
  assert.equal(status.state, 'warning')
  assert.deepEqual(status.reasons, ['token', 'cost', 'wall', 'stalled'])
  assert.deepEqual(governor.snapshot().actions, [])

  // At t=3000 the stored stall deadline is observed before usage lands, so all four dimensions exhaust together.
  status = governor.recordUsage(usage({ id: 'e3', atMs: 3000, tokens: { input: 20 } })).status
  assert.equal(status.state, 'exhausted')
  assert.deepEqual(status.reasons, ['token', 'cost', 'wall', 'stalled'])
  assert.deepEqual(status.exhaustedReasons, ['token', 'cost', 'wall', 'stalled'])
  assert.deepEqual(status.warningReasons, [])
  const result = governor.tick(3000)
  assert.deepEqual(result.actions[0].reasons, ['token', 'cost', 'wall', 'stalled'])
})

test('an exhausted dimension and a warning dimension report separate lists', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100, maxWallTimeMs: 1000 } })
  governor.registerMember({ memberId: 'a', atMs: 0 })
  const recorded = governor.recordUsage(usage({ id: 'e1', atMs: 900, tokens: { input: 100 } }))
  const status = recorded.status
  assert.equal(status.state, 'exhausted')
  assert.deepEqual(status.reasons, ['token'])
  assert.deepEqual(status.exhaustedReasons, ['token'])
  assert.deepEqual(status.warningReasons, ['wall'])
  const result = governor.tick(900)
  assert.deepEqual(result.actions[0].reasons, ['token'])
  assert.deepEqual(result.members[0].warningReasons, ['wall'])
})

// ---------------------------------------------------------------------------
// Isolation, concurrent members and member-scoped action proposals
// ---------------------------------------------------------------------------

test('exhausting one member proposes stopping only that member and never affects unrelated members', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', taskId: 'task-a', atMs: 1000 })
  governor.registerMember({ memberId: 'b', taskId: 'task-b', atMs: 1000 })
  governor.registerMember({ memberId: 'c', taskId: 'task-c', atMs: 1000 })
  governor.recordUsage(usage({ id: 'a1', memberId: 'a', taskId: 'task-a', atMs: 1100, model: 'm', tokens: { input: 100 } }))
  governor.recordUsage(usage({ id: 'b1', memberId: 'b', taskId: 'task-b', atMs: 1100, model: 'm', tokens: { input: 80 } }))
  governor.recordUsage(usage({ id: 'c1', memberId: 'c', taskId: 'task-c', atMs: 1100, model: 'm', tokens: { input: 10 } }))

  const result = governor.tick(1200)
  assert.deepEqual(result.summary, { ok: 1, warning: 1, exhausted: 1, terminal: 0 })
  assert.equal(result.actions.length, 1)
  const action = result.actions[0]
  assert.deepEqual(action, {
    id: 'stop-member:a:epoch-0',
    kind: 'stop_member',
    scope: 'member',
    target: { memberId: 'a', taskId: 'task-a' },
    reasons: ['token'],
    proposedAtMs: 1200,
    summary: 'Stop member "a" (task "task-a") only: budget exhausted (token). Unrelated members are not affected.',
  })
  assert.equal(byId(result, 'a').state, 'exhausted')
  assert.equal(byId(result, 'a').terminal, false)
  assert.equal(byId(result, 'b').state, 'warning')
  assert.deepEqual(byId(result, 'b').reasons, ['token'])
  assert.equal(byId(result, 'c').state, 'ok')
  assert.equal(byId(result, 'c').usage.totalTokens, 10)
  assert.ok(result.actions.every(item => item.target.memberId === 'a' && item.scope === 'member'))

  // b crossing its own limit later adds only b to the proposals; c stays untouched.
  governor.recordUsage(usage({ id: 'b2', memberId: 'b', atMs: 1250, model: 'm', tokens: { input: 20 } }))
  const escalated = governor.tick(1300)
  assert.deepEqual(escalated.summary, { ok: 1, warning: 0, exhausted: 2, terminal: 0 })
  assert.deepEqual(escalated.actions.map(item => item.target), [
    { memberId: 'a', taskId: 'task-a' },
    { memberId: 'b', taskId: 'task-b' },
  ])
  assert.equal(byId(escalated, 'c').state, 'ok')
  assert.equal(byId(escalated, 'c').phase, 'active')
  assert.equal(byId(escalated, 'c').usage.totalTokens, 10)
})

test('per-member overrides isolate a tightened budget to that member only', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 1000 }, members: { b: { maxTokens: 50 } } })
  governor.registerMember({ memberId: 'a', taskId: 'task-a', atMs: 1000 })
  governor.registerMember({ memberId: 'b', taskId: 'task-b', atMs: 1000 })
  governor.recordUsage(usage({ id: 'a1', memberId: 'a', atMs: 1100, tokens: { input: 50 } }))
  governor.recordUsage(usage({ id: 'b1', memberId: 'b', atMs: 1100, tokens: { input: 50 } }))
  const result = governor.tick(1200)
  assert.equal(byId(result, 'a').state, 'ok')
  assert.equal(byId(result, 'b').state, 'exhausted')
  assert.deepEqual(result.actions.map(item => item.target), [{ memberId: 'b', taskId: 'task-b' }])
  assert.deepEqual(result.actions[0].reasons, ['token'])
})

test('member task ids update on active registration and events, and flow into the action target', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 100 })
  governor.registerMember({ memberId: 'a', taskId: 't2', atMs: 200 })
  let status = governor.getStatus('a')
  assert.equal(status.taskId, 't2')
  assert.equal(status.epoch, 0)
  assert.equal(status.usage.totalTokens, 0)
  const recorded = governor.recordUsage(usage({ id: 'e1', memberId: 'a', taskId: 't3', atMs: 300, tokens: { input: 100 } }))
  assert.equal(recorded.status.taskId, 't3')
  const action = governor.tick(400).actions[0]
  assert.deepEqual(action.target, { memberId: 'a', taskId: 't3' })
  assert.match(action.summary, /task "t3"/)
})

test('action proposals are stable across ticks within an epoch and change after reset', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 10, tokens: { input: 100 } }))
  const first = governor.tick(20).actions[0]
  const second = governor.tick(30).actions[0]
  assert.equal(first.id, 'stop-member:a:epoch-0')
  assert.equal(second.id, first.id)
  assert.equal(second.target.taskId, 't1')
  assert.equal(second.proposedAtMs, 30)

  assert.equal(governor.resetMember('a', { atMs: 40, taskId: 't2' }).state, 'ok')
  assert.deepEqual(governor.tick(40).actions, [])
  // Old event id replay stays ignored after reset.
  assert.equal(governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 45, tokens: { input: 100 } })).code, 'duplicate')
  assert.equal(governor.getStatus('a').usage.totalTokens, 0)
  governor.recordUsage(usage({ id: 'e2', memberId: 'a', atMs: 50, tokens: { input: 100 } }))
  const next = governor.tick(60).actions[0]
  assert.equal(next.id, 'stop-member:a:epoch-1')
  assert.deepEqual(next.target, { memberId: 'a', taskId: 't2' })
  assert.equal(next.proposedAtMs, 60)
})

test('interleaved concurrent members keep separate counts, costs, baselines and timing', () => {
  const governor = new ResourceGovernor({
    teamDefaults: { maxTokens: 300, maxCostUsd: 0.001, maxWallTimeMs: 10_000 },
    modelRates: { m1: { inputUsdPerMillion: 2, outputUsdPerMillion: 8 } },
  })
  governor.registerMember({ memberId: 'a', atMs: 1000 })
  governor.registerMember({ memberId: 'b', atMs: 2000 })
  governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 1500, tokens: { input: 100 } }))
  governor.recordUsage(usage({ id: 'e2', memberId: 'b', atMs: 1600, tokens: { input: 1000 } }))
  governor.recordUsage(usage({ id: 'e3', memberId: 'a', atMs: 1800, tokens: { output: 50 } }))
  const result = governor.tick(9000)
  const a = byId(result, 'a')
  const b = byId(result, 'b')
  assert.equal(a.state, 'warning')
  assert.deepEqual(a.reasons, ['wall'])
  assert.equal(a.usage.totalTokens, 150)
  assert.equal(a.cost.exactUsd, '0.0006')
  assert.equal(a.timing.startedAtMs, 1000)
  assert.equal(a.timing.wallTimeMs, 8000)
  assert.equal(b.state, 'exhausted')
  assert.deepEqual(b.reasons, ['token', 'cost'])
  assert.deepEqual(b.warningReasons, [])
  assert.equal(b.usage.totalTokens, 1000)
  assert.equal(b.cost.exactUsd, '0.002')
  assert.equal(b.timing.startedAtMs, 2000)
  assert.equal(b.timing.wallTimeMs, 7000)
  assert.deepEqual(result.actions.map(item => item.target.memberId), ['b'])
  assert.equal(byId(result, 'b').usage.byModel.m1.tokensByCategory.input, 1000)
  assert.equal(byId(result, 'a').usage.byModel.m1.tokensByCategory.output, 50)
})

// ---------------------------------------------------------------------------
// Terminal states and reset
// ---------------------------------------------------------------------------

test('settled members become terminal and never produce actions even when over budget', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100, maxWallTimeMs: 1000, stallTimeoutMs: 500, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', taskId: 'task-a', atMs: 0 })
  governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 100, tokens: { input: 100 } }))
  const settled = governor.settleMember('a', 'completed', { atMs: 200 })
  assert.equal(settled.accepted, true)
  assert.equal(settled.code, 'settled')
  assert.equal(settled.status.phase, 'completed')
  assert.equal(settled.status.terminal, true)
  assert.equal(settled.status.epoch, 0)
  assert.equal(settled.status.timing.terminalAtMs, 200)
  assert.equal(settled.status.state, 'exhausted')
  assert.deepEqual(settled.status.reasons, ['token'])

  const result = governor.tick(100_000)
  assert.deepEqual(result.actions, [])
  assert.deepEqual(result.summary, { ok: 0, warning: 0, exhausted: 0, terminal: 1 })
  const status = byId(result, 'a')
  assert.equal(status.terminal, true)
  assert.equal(status.phase, 'completed')
  assert.deepEqual(status.exhaustedReasons, ['token', 'wall', 'stalled'])
})

test('settle validates outcomes, members and terminal transitions', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  governor.registerMember({ memberId: 'b', atMs: 0 })

  const unknown = governor.settleMember('missing', 'completed', { atMs: 10 })
  assert.equal(unknown.accepted, false)
  assert.equal(unknown.code, 'unknown_member')
  assert.equal(unknown.status, undefined)

  for (const [memberId, outcome, input, pattern] of [
    ['a', 'paused', { atMs: 10 }, /outcome/],
    ['', 'completed', { atMs: 10 }, /memberId/],
    ['a', 'completed', { atMs: -1 }, /atMs/],
    ['a', 'completed', { atMs: NaN }, /atMs/],
    ['a', 'completed', { atMs: 10, taskId: '' }, /taskId/],
    ['a', 'completed', null, /settle input/],
  ]) {
    const result = governor.settleMember(memberId, outcome, input)
    assert.equal(result.accepted, false)
    assert.equal(result.code, 'invalid_event')
    assert.match(result.message, pattern)
  }
  assert.deepEqual(governor.snapshot().actions, [])

  const failed = governor.settleMember('a', 'failed', { atMs: 20 })
  assert.equal(failed.accepted, true)
  assert.equal(failed.status.phase, 'failed')
  assert.equal(failed.status.timing.terminalAtMs, 20)
  const again = governor.settleMember('a', 'cancelled', { atMs: 30, taskId: 'late' })
  assert.equal(again.accepted, false)
  assert.equal(again.code, 'already_terminal')
  assert.equal(again.status.phase, 'failed')
  assert.equal(again.status.taskId, 't1')
  assert.equal(again.status.timing.terminalAtMs, 20)

  const cancelled = governor.settleMember('b', 'cancelled', { atMs: 40, taskId: 't-final' })
  assert.equal(cancelled.accepted, true)
  assert.equal(cancelled.status.phase, 'cancelled')
  assert.equal(cancelled.status.taskId, 't-final')
  assert.deepEqual(cancelled.status.terminal, true)
})

test('usage after terminal is accounted for audit but never creates an action; activity is ignored', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  governor.settleMember('a', 'completed', { atMs: 100 })
  const late = governor.recordUsage(usage({ id: 'late', memberId: 'a', taskId: 't2', atMs: 200, tokens: { input: 500 } }))
  assert.equal(late.accepted, true)
  assert.equal(late.status.terminal, true)
  assert.equal(late.status.phase, 'completed')
  assert.equal(late.status.taskId, 't1')
  assert.equal(late.status.usage.totalTokens, 500)
  assert.equal(late.status.state, 'exhausted')
  assert.deepEqual(late.status.reasons, ['token'])
  const replay = governor.recordUsage(usage({ id: 'late', memberId: 'a', atMs: 210, tokens: { input: 500 } }))
  assert.equal(replay.code, 'duplicate')
  assert.equal(replay.status.usage.totalTokens, 500)

  const result = governor.tick(1000)
  assert.deepEqual(result.actions, [])
  assert.deepEqual(result.summary, { ok: 0, warning: 0, exhausted: 0, terminal: 1 })

  const progress = governor.recordProgress({ memberId: 'a', atMs: 300 })
  assert.equal(progress.accepted, false)
  assert.equal(progress.code, 'terminal')
  assert.equal(progress.status.timing.lastProgressAtMs, 0)
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 300 })
  assert.equal(heartbeat.accepted, false)
  assert.equal(heartbeat.code, 'terminal')
  assert.equal(heartbeat.status.timing.lastHeartbeatAtMs, null)
})

test('reset clears usage, warnings, latched exhaustion, cost and terminal phase; increments epoch and keeps dedupe memory', () => {
  const governor = new ResourceGovernor({
    teamDefaults: { maxTokens: 100, maxCostUsd: 0.0001, maxWallTimeMs: 500, stallTimeoutMs: 1000, stallGraceMs: 1000 },
    modelRates: { m1: { inputUsdPerMillion: 1, outputUsdPerMillion: 0 } },
  })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 100, model: 'm1', tokens: { input: 100 } }))
  assert.equal(governor.getStatus('a').state, 'exhausted')
  const before = byId(governor.tick(2000), 'a')
  assert.equal(before.epoch, 0)
  assert.deepEqual(before.reasons, ['token', 'cost', 'wall', 'stalled'])
  assert.equal(governor.tick(2000).actions.length, 1)

  const reset = governor.resetMember('a', { atMs: 2500, taskId: 't2' })
  assert.equal(reset.phase, 'active')
  assert.equal(reset.terminal, false)
  assert.equal(reset.epoch, 1)
  assert.equal(reset.taskId, 't2')
  assert.equal(reset.state, 'ok')
  assert.deepEqual(reset.reasons, [])
  assert.deepEqual(reset.warningReasons, [])
  assert.deepEqual(reset.exhaustedReasons, [])
  assert.equal(reset.usage.totalTokens, 0)
  assert.deepEqual(reset.usage.tokensByCategory, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.deepEqual(reset.usage.byModel, {})
  assert.equal(reset.usage.eventCount, 0)
  assert.equal(reset.usage.duplicateEventsIgnored, 0)
  assert.equal(reset.usage.lastModel, null)
  assert.deepEqual(reset.cost, { kind: 'estimate', estimatedUsd: 0, exactUsd: '0', limitUsd: 0.0001, complete: true, unpricedTokens: 0 })
  assert.equal(reset.timing.startedAtMs, 2500)
  assert.equal(reset.timing.lastProgressAtMs, 2500)
  assert.equal(reset.timing.lastHeartbeatAtMs, null)
  assert.equal(reset.timing.terminalAtMs, null)
  assert.equal(reset.timing.observedAtMs, 2500)
  assert.deepEqual(governor.tick(2500).actions, [])

  // Old epoch event ids are still known and cannot double count into the new epoch.
  assert.equal(governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 2550, model: 'm1', tokens: { input: 100 } })).code, 'duplicate')
  assert.equal(governor.getStatus('a').usage.totalTokens, 0)
  assert.equal(governor.getStatus('a').cost.exactUsd, '0')

  const fresh = governor.recordUsage(usage({ id: 'e2', memberId: 'a', atMs: 2600, model: 'm1', tokens: { input: 10 } }))
  assert.equal(fresh.code, 'recorded')
  assert.equal(fresh.status.usage.totalTokens, 10)
  assert.equal(fresh.status.state, 'ok')
  assert.equal(fresh.status.cost.exactUsd, '0.00001')
  const exhaustedAgain = governor.recordUsage(usage({ id: 'e3', memberId: 'a', atMs: 2700, model: 'm1', tokens: { input: 90 } }))
  assert.equal(exhaustedAgain.status.state, 'exhausted')
  assert.deepEqual(exhaustedAgain.status.reasons, ['token', 'cost'])
  const after = governor.tick(2700)
  assert.deepEqual(after.actions.map(item => item.id), ['stop-member:a:epoch-1'])
  assert.deepEqual(after.actions[0].target, { memberId: 'a', taskId: 't2' })
  assert.deepEqual(after.actions[0].reasons, ['token', 'cost'])
})

test('reset reopens terminal members and handles task ids and unknown member ids', () => {
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  governor.settleMember('a', 'failed', { atMs: 10 })
  const reopened = governor.resetMember('a', { atMs: 20 })
  assert.equal(reopened.phase, 'active')
  assert.equal(reopened.terminal, false)
  assert.equal(reopened.epoch, 1)
  assert.equal(reopened.taskId, 't1')
  assert.equal(reopened.timing.terminalAtMs, null)
  assert.equal(reopened.state, 'ok')

  assert.equal(governor.resetMember('a', { atMs: 30, taskId: null }).taskId, null)
  assert.equal(governor.resetMember('a', { atMs: 40, taskId: 't3' }).taskId, 't3')
  assert.equal(governor.resetMember('a', { atMs: 50 }).taskId, 't3')

  const created = governor.resetMember('z', { atMs: 60, taskId: 'tz' })
  assert.equal(created.phase, 'active')
  assert.equal(created.epoch, 0)
  assert.equal(created.taskId, 'tz')
  assert.equal(created.timing.startedAtMs, 60)
  assert.equal(governor.resetMember('y', { atMs: 70, taskId: null }).taskId, null)

  expectInputError(() => governor.resetMember('', { atMs: 80 }), /memberId/)
  expectInputError(() => governor.resetMember('a', null), /input/)
  expectInputError(() => governor.resetMember('a', { atMs: NaN }), /atMs/)
  expectInputError(() => governor.resetMember('a', { atMs: -1 }), /atMs/)
  expectInputError(() => governor.resetMember('a', { atMs: 80, taskId: '' }), /taskId/)
  expectInputError(() => governor.resetMember('a', { atMs: 80, taskId: 5 }), /taskId/)
})

// ---------------------------------------------------------------------------
// Snapshots, read-only queries and input validation
// ---------------------------------------------------------------------------

test('snapshot and getStatus are read-only and never advance the clock or latch stall exhaustion', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } })
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  const hypothetical = governor.snapshot(1500)
  assert.equal(hypothetical.nowMs, 1500)
  assert.equal(byId(hypothetical, 'a').state, 'exhausted')
  assert.deepEqual(hypothetical.actions.map(item => item.id), ['stop-member:a:epoch-0'])
  assert.equal(governor.nowMs, 0, 'snapshot must not advance the clock')
  assert.equal(governor.getStatus('a', 5000).state, 'exhausted')
  assert.equal(governor.getStatus('a').state, 'ok')
  assert.equal(governor.nowMs, 0)

  // The hypothetical snapshot did not latch the stall: a heartbeat observed before the deadline still extends it.
  const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 1400 })
  assert.equal(heartbeat.accepted, true)
  assert.equal(heartbeat.status.state, 'warning')
  assert.equal(byId(governor.tick(1899), 'a').state, 'warning')
  assert.equal(byId(governor.tick(1900), 'a').state, 'exhausted')

  assert.equal(governor.getStatus('unknown'), undefined)
  expectInputError(() => governor.getStatus(''), /memberId/)
  expectInputError(() => governor.getStatus('a', NaN), /nowMs/)
  expectInputError(() => governor.snapshot(-1), /nowMs/)
  expectInputError(() => governor.snapshot(Number.MAX_SAFE_INTEGER + 1), /nowMs/)
})

test('invalid imperative inputs throw ResourceGovernorInputError without mutating state', () => {
  expectInputError(() => new ResourceGovernor({}, { nowMs: -1 }), /options.nowMs/)
  expectInputError(() => new ResourceGovernor({}, { nowMs: NaN }), /options.nowMs/)
  expectInputError(() => new ResourceGovernor({}, null), /options/)
  const governor = new ResourceGovernor({ teamDefaults: { maxTokens: 100 } })
  governor.registerMember({ memberId: 'a', atMs: 100 })
  const baseline = governor.exportState()

  for (const bad of [NaN, Infinity, -Infinity, -1, '100', null, undefined, Number.MAX_SAFE_INTEGER + 1, {}]) {
    expectInputError(() => governor.tick(bad), /nowMs/)
  }
  for (const bad of [NaN, Infinity, -Infinity, -1, '100', null, Number.MAX_SAFE_INTEGER + 1, {}]) {
    expectInputError(() => governor.snapshot(bad), /nowMs/)
  }
  assert.equal(governor.snapshot(undefined).nowMs, 100, 'snapshot(undefined) reads the current logical clock')
  for (const bad of [null, undefined, [], 'a', {}, { memberId: '' }, { memberId: 5, atMs: 10 }, { memberId: 'b', atMs: -1 }, { memberId: 'b', atMs: NaN }, { memberId: 'b', atMs: 10, taskId: '' }, { memberId: 'b', atMs: 10, taskId: 5 }]) {
    expectInputError(() => governor.registerMember(bad))
  }
  assert.deepEqual(governor.exportState(), baseline)
  assert.equal(governor.nowMs, 100)
})

test('invalid progress, heartbeat and event-less activity inputs are rejected without mutating state', () => {
  const governor = new ResourceGovernor({ teamDefaults: { stallTimeoutMs: 1000 } })
  governor.registerMember({ memberId: 'a', atMs: 100 })
  const baseline = governor.exportState()
  const badEvents = [
    null,
    undefined,
    [],
    {},
    { memberId: '', atMs: 1 },
    { memberId: 5, atMs: 1 },
    { memberId: 'a', atMs: -1 },
    { memberId: 'a', atMs: NaN },
    { memberId: 'a', atMs: Infinity },
    { memberId: 'a', atMs: '1' },
    { memberId: 'a', atMs: 1, taskId: '' },
    { memberId: 'a', atMs: 1, taskId: 9 },
  ]
  for (const bad of badEvents) {
    const progress = governor.recordProgress(bad)
    assert.equal(progress.accepted, false)
    assert.equal(progress.code, 'invalid_event')
    assert.equal(progress.status, undefined)
    const heartbeat = governor.recordHeartbeat(bad)
    assert.equal(heartbeat.accepted, false)
    assert.equal(heartbeat.code, 'invalid_event')
  }
  assert.deepEqual(governor.exportState(), baseline)
  assert.equal(governor.nowMs, 100)
})

// ---------------------------------------------------------------------------
// Deterministic serialization, restore and defensive copies
// ---------------------------------------------------------------------------

test('exportState/restore round-trips through JSON and continues accounting identically', () => {
  const config = {
    teamDefaults: { maxTokens: 10_000_000, maxCostUsd: 100, maxWallTimeMs: 1_000_000, stallTimeoutMs: 5000, stallGraceMs: 1000 },
    modelRates: RATES,
    warningRatio: 0.8,
  }
  const original = new ResourceGovernor(config)
  original.registerMember({ memberId: 'a', taskId: 't1', atMs: 1000 })
  original.registerMember({ memberId: 'b', taskId: 't2', atMs: 2000 })
  original.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 1100, model: 'm1', tokens: { input: 100_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 1000 } }))
  original.recordUsage(usage({ id: 'e2', memberId: 'b', atMs: 2100, model: 'm2', tokens: { input: 500 } }))
  original.recordUsage(usage({ id: 'e3', memberId: 'b', atMs: 2200, model: 'm1', tokens: { input: 50_000 } }))
  original.recordHeartbeat({ memberId: 'b', atMs: 2600 })
  original.tick(5500)

  const exported = original.exportState()
  assert.equal(exported.version, 1)
  assert.equal(exported.costScale, 7)
  assert.equal(exported.clockMs, 5500)
  assert.deepEqual(exported.members.map(member => member.memberId), ['a', 'b'])
  const wire = JSON.parse(JSON.stringify(exported))
  const restored = ResourceGovernor.restore(config, wire)
  assert.equal(restored.nowMs, original.nowMs)
  assert.deepEqual(restored.exportState(), exported)
  assert.deepEqual(restored.snapshot(), original.snapshot())
  const a = restored.getStatus('a')
  assert.equal(a.usage.totalTokens, 1_111_000)
  assert.equal(a.cost.exactUsd, '0.7825')
  assert.equal(a.cost.complete, true)
  const b = restored.getStatus('b')
  assert.equal(b.usage.totalTokens, 50_500)
  assert.equal(b.usage.byModel.m2.totalTokens, 500)
  assert.equal(b.cost.complete, false)
  assert.equal(b.cost.unpricedTokens, 500)
  assert.equal(b.cost.exactUsd, '0.1')
  assert.equal(b.timing.lastHeartbeatAtMs, 2600)

  // Replaying already-seen ids is still ignored after restore.
  for (const governor of [original, restored]) {
    assert.equal(governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 6000, model: 'm1', tokens: { input: 999 } })).code, 'duplicate')
  }
  assert.deepEqual(restored.exportState(), original.exportState())

  // New events continue from the restored accumulators identically.
  const nextA = usage({ id: 'e4', memberId: 'a', atMs: 6200, model: 'm1', tokens: { input: 1234, output: 567 } })
  const nextB = usage({ id: 'e5', memberId: 'b', atMs: 6300, model: 'm1', tokens: { cacheWrite: 100 } })
  for (const governor of [original, restored]) {
    governor.recordUsage(nextA)
    governor.recordUsage(nextB)
    governor.recordProgress({ memberId: 'a', atMs: 6400 })
  }
  assert.deepEqual(restored.exportState(), original.exportState())
  assert.deepEqual(restored.snapshot(), original.snapshot())
  assert.equal(restored.getStatus('a').cost.exactUsd, '0.789504')
})

test('stalled exhaustion latches survive a checkpoint restore', () => {
  const config = { teamDefaults: { stallTimeoutMs: 1000, stallGraceMs: 500 } }
  const original = new ResourceGovernor(config)
  original.registerMember({ memberId: 'a', atMs: 0 })
  original.recordProgress({ memberId: 'a', atMs: 100 })
  original.tick(1600)
  assert.equal(original.getStatus('a').state, 'exhausted')
  assert.equal(original.exportState().members[0].stalledExhausted, true)
  const restored = ResourceGovernor.restore(config, JSON.parse(JSON.stringify(original.exportState())))
  for (const governor of [original, restored]) {
    const progress = governor.recordProgress({ memberId: 'a', atMs: 1700 })
    assert.equal(progress.status.state, 'exhausted')
    assert.deepEqual(progress.status.reasons, ['stalled'])
    const heartbeat = governor.recordHeartbeat({ memberId: 'a', atMs: 1800 })
    assert.equal(heartbeat.status.state, 'exhausted')
    governor.tick(5000)
  }
  assert.deepEqual(restored.exportState(), original.exportState())
})

test('a checkpoint after reset restores even though seen ids outnumber applied events', () => {
  const config = { teamDefaults: { maxTokens: 100 } }
  const original = new ResourceGovernor(config)
  original.registerMember({ memberId: 'a', taskId: 't1', atMs: 0 })
  original.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 10, tokens: { input: 100 } }))
  original.resetMember('a', { atMs: 20, taskId: 't2' })
  original.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 30, tokens: { input: 100 } }))
  const exported = original.exportState()
  assert.equal(exported.members[0].eventCount, 0)
  assert.equal(exported.members[0].duplicatesIgnored, 1)
  assert.deepEqual(exported.members[0].seenEventIds, ['e1'])
  const restored = ResourceGovernor.restore(config, JSON.parse(JSON.stringify(exported)))
  assert.deepEqual(restored.exportState(), exported)
  assert.equal(restored.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 40, tokens: { input: 100 } })).code, 'duplicate')
  assert.equal(restored.getStatus('a').usage.totalTokens, 0)
  assert.equal(restored.getStatus('a').epoch, 1)
  assert.equal(restored.getStatus('a').taskId, 't2')
})

test('exportState and snapshots are deterministic defensive copies', () => {
  const config = { teamDefaults: { maxTokens: 1000, maxCostUsd: 1 }, modelRates: RATES, members: { b: { maxTokens: 50 } } }
  const run = () => {
    const governor = new ResourceGovernor(config)
    governor.registerMember({ memberId: 'b', taskId: 'tb', atMs: 1000 })
    governor.registerMember({ memberId: 'a', taskId: 'ta', atMs: 1000 })
    governor.recordUsage(usage({ id: 'e2', memberId: 'b', atMs: 1100, model: 'm1', tokens: { input: 10, output: 5 } }))
    governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 1100, model: 'm1', tokens: { input: 100 } }))
    governor.recordProgress({ memberId: 'a', atMs: 1200 })
    return governor
  }
  const first = run()
  const second = run()
  const firstState = first.exportState()
  const secondState = second.exportState()
  assert.deepEqual(firstState, secondState)
  assert.deepEqual(firstState.members.map(member => member.memberId), ['a', 'b'])
  assert.deepEqual(first.snapshot(), second.snapshot())

  // Mutating exported or snapshot objects must not affect governor internals.
  firstState.members[0].seenEventIds.push('injected')
  firstState.members[0].tokensByCategory.input = 999_999
  firstState.members[0].byModel.m1.input = 777
  const snapshot = first.snapshot()
  snapshot.members[0].usage.tokensByCategory.input = 123_456
  snapshot.members[0].reasons.push('token')
  snapshot.members[0].budget.maxTokens = 1
  snapshot.actions.push({ id: 'fake' })
  assert.deepEqual(first.exportState(), secondState)
  assert.deepEqual(first.snapshot(), second.snapshot())
  assert.equal(first.getStatus('a').usage.totalTokens, 100)
  assert.equal(first.tick(1300).actions.length, 0)
})

test('restore rejects corrupt or incompatible checkpoints', () => {
  const config = { teamDefaults: { maxTokens: 1000 }, modelRates: RATES }
  const governor = new ResourceGovernor(config)
  governor.registerMember({ memberId: 'a', taskId: 't1', atMs: 1000 })
  governor.recordUsage(usage({ id: 'e1', memberId: 'a', atMs: 1100, model: 'm1', tokens: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2 } }))
  const base = governor.exportState()
  assert.equal(base.costScale, 7)

  const expectCorrupt = (mutate, pattern) => {
    const copy = structuredClone(base)
    mutate(copy)
    assert.throws(
      () => ResourceGovernor.restore(config, copy),
      error => error instanceof ResourceGovernorInputError && /Invalid governor state/.test(error.message) && (pattern === undefined || pattern.test(error.message)),
    )
  }
  expectCorrupt(state => { state.version = 2 }, /version/)
  expectCorrupt(state => { state.costScale = 8 }, /costScale/)
  expectCorrupt(state => { state.clockMs = -1 }, /clockMs/)
  expectCorrupt(state => { state.members = 'nope' }, /members/)
  expectCorrupt(state => { state.members.push(structuredClone(state.members[0])) }, /duplicate memberId/)
  expectCorrupt(state => { state.members[0].phase = 'paused' }, /phase/)
  expectCorrupt(state => { state.members[0].taskId = '' }, /taskId/)
  expectCorrupt(state => { state.members[0].epoch = -1 }, /epoch/)
  expectCorrupt(state => { state.members[0].startedAtMs = 2000 }, /startedAtMs/)
  expectCorrupt(state => { state.members[0].lastProgressAtMs = 2000 }, /lastProgressAtMs/)
  expectCorrupt(state => { state.members[0].terminalAtMs = 1200 }, /terminalAtMs/)
  expectCorrupt(state => { state.members[0].lastHeartbeatAtMs = 2000 }, /lastHeartbeatAtMs/)
  expectCorrupt(state => { state.members[0].lastModel = '' }, /lastModel/)
  expectCorrupt(state => { state.members[0].stalledExhausted = 'yes' }, /stalledExhausted/)
  expectCorrupt(state => { state.members[0].tokensByCategory.input = -1 }, /tokensByCategory.input/)
  expectCorrupt(state => { state.members[0].tokensByCategory.output = 999 }, /totalTokens/)
  expectCorrupt(state => { state.members[0].tokensByCategory.reasoning = 5 }, /unknown token category/)
  expectCorrupt(state => { state.members[0].totalTokens = 1.5 }, /totalTokens/)
  expectCorrupt(state => { state.members[0].byModel.m1.input += 1 }, /byModel category sums/)
  expectCorrupt(state => { state.members[0].byModel = [] }, /byModel/)
  expectCorrupt(state => { state.members[0].eventCount = -1 }, /eventCount/)
  expectCorrupt(state => { state.members[0].duplicatesIgnored = -1 }, /duplicatesIgnored/)
  expectCorrupt(state => { state.members[0].costUnits = '12.5' }, /costUnits/)
  expectCorrupt(state => { state.members[0].costUnits = '-1' }, /costUnits/)
  expectCorrupt(state => { state.members[0].unpricedTokens = 999_999 }, /unpricedTokens/)
  expectCorrupt(state => { state.members[0].seenEventIds = 'e1' }, /seenEventIds/)
  expectCorrupt(state => { state.members[0].seenEventIds.push('e1') }, /duplicate ids/)
  expectCorrupt(state => { state.members[0].seenEventIds.push('') }, /seenEventIds entries/)
  expectCorrupt(state => {
    state.members[0].terminalAtMs = 1100
  }, /active member cannot have terminalAtMs/)
  expectCorrupt(state => {
    state.members[0].phase = 'completed'
    state.members[0].terminalAtMs = null
  }, /terminal member requires terminalAtMs/)
  for (const bad of [null, [], 'state', 1]) {
    assert.throws(() => ResourceGovernor.restore(config, bad), error => error instanceof ResourceGovernorInputError && /Invalid governor state/.test(error.message))
  }

  // Same state under a config with a different cost precision is not silently reinterpreted.
  const differentScale = { teamDefaults: { maxTokens: 1000 }, modelRates: { m1: { inputUsdPerMillion: 2.55, outputUsdPerMillion: 8 } } }
  assert.throws(
    () => ResourceGovernor.restore(differentScale, base),
    error => error instanceof ResourceGovernorInputError && /costScale 7 does not match/.test(error.message),
  )
})
