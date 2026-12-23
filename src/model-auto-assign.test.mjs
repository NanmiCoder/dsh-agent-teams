import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTO_CAPABILITY,
  CAPABILITY_TAG_MAP,
  DEFAULT_MAX_EFFORT_TABLE,
  DEFAULT_MODEL_METADATA,
  DEFAULT_POOL_PROVIDERS,
  DEFAULT_TASK_EFFORT,
  DEFAULT_TASK_EFFORT_MAP,
  EFFORT_STRENGTH_ORDER,
  GENERAL_MODEL_METADATA,
  KIND_CAPABILITIES,
  defaultMaxEffortFor,
  effectiveEfforts,
  effortRank,
  effortsSatisfy,
  fittingEffort,
  mergeModelMetadata,
  mergeTagMap,
  mergeTaskEffortMap,
  orderedEfforts,
  parseCapabilityTags,
  readModelPool,
  recommendMemberRoute,
  taskRequiredEffort,
} from '../lib/model-auto-assign.js'

/**
 * Model-pool auto-assignment unit tests (docs/reasoning-tier-next.md).
 * Imports go through the built artifact `../lib/model-auto-assign.js`, so run
 * `npm run build` before `node --test src/model-auto-assign.test.mjs`.
 *
 * No cost/speed semantics remain: coverage is effort ordering, per-model
 * ceilings, the task→required-effort map, capability matching, and the effort
 * a recommended route carries.
 */

// ---------------------------------------------------------------------------
// Per-model effort ceiling table (rule 3, the user-approved first-pass table).
// ---------------------------------------------------------------------------

test('DEFAULT_MAX_EFFORT_TABLE caps every Flash-class model per the first-pass table', () => {
  const expected = {
    'deepseek-v4.1-flash': 'high',
    'glm-5.3-flash': 'high',
    'minimax-m3.1-flash': 'high',
    'hy4-flash': 'high',
    'qwen3.8-flash': 'medium',
    'gemini-3.8-flash': 'high',
    'eazydata-gemini-3.8-flash': 'high',
  }
  for (const [model, cap] of Object.entries(expected)) {
    assert.equal(DEFAULT_MAX_EFFORT_TABLE[model], cap, `${model} must cap at ${cap}`)
  }
})

test('defaultMaxEffortFor resolves by exact id and by trailing segment', () => {
  assert.equal(defaultMaxEffortFor('group/deepseek-v4.1-flash'), 'high')
  assert.equal(defaultMaxEffortFor('group/qwen3.8-flash'), 'medium')
  assert.equal(defaultMaxEffortFor('eazydata/gemini-3.8-flash'), 'high')
  assert.equal(defaultMaxEffortFor('group/glm-5.3'), undefined, 'a non-flash model is uncapped')
  assert.equal(defaultMaxEffortFor(''), undefined)
  assert.equal(defaultMaxEffortFor(undefined), undefined)
})

test('DEFAULT_MODEL_METADATA carries caps + maxEffort only (no cost/speed)', () => {
  assert.equal(Object.keys(DEFAULT_MODEL_METADATA).length, 15)
  for (const [id, row] of Object.entries(DEFAULT_MODEL_METADATA)) {
    assert.ok(Array.isArray(row.caps) && row.caps.length > 0, `${id}.caps present`)
    assert.equal('cost' in row, false, `${id} must not carry cost`)
    assert.equal('speed' in row, false, `${id} must not carry speed`)
  }
  assert.equal(DEFAULT_MODEL_METADATA['group/qwen3.8-flash'].maxEffort, 'medium')
  assert.equal(DEFAULT_MODEL_METADATA['group/gpt-6.1-sol'].maxEffort, undefined, 'gpt-6.1-sol is uncapped')
})

// ---------------------------------------------------------------------------
// Effort ordering (rule 5: low < medium < high < xhigh < max; extras by declaration).
// ---------------------------------------------------------------------------

test('EFFORT_STRENGTH_ORDER is the agreed ladder', () => {
  assert.deepEqual([...EFFORT_STRENGTH_ORDER], ['low', 'medium', 'high', 'xhigh', 'max'])
})

test('orderedEfforts sorts by the ladder, dedupes, keeps unknown tiers in declaration order last', () => {
  assert.deepEqual(orderedEfforts(['high', 'low', 'medium']), ['low', 'medium', 'high'])
  assert.deepEqual(orderedEfforts(['max', 'xhigh', 'high', 'medium', 'low']), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(orderedEfforts(['b-tier', 'low', 'a-tier']), ['low', 'b-tier', 'a-tier'])
  assert.deepEqual(orderedEfforts(['high', 'high', 'low']), ['low', 'high'])
  assert.deepEqual(orderedEfforts(undefined), [])
  assert.deepEqual(orderedEfforts([]), [])
})

test('effortRank follows the ladder, unknown and empty are -1', () => {
  assert.equal(effortRank('low'), 0)
  assert.equal(effortRank('max'), 4)
  assert.equal(effortRank('ultra'), -1)
  assert.equal(effortRank(''), -1)
  assert.equal(effortRank(undefined), -1)
})

// ---------------------------------------------------------------------------
// Effective efforts under a maxEffort ceiling.
// ---------------------------------------------------------------------------

test('effectiveEfforts caps a model at its maxEffort', () => {
  const all = ['low', 'medium', 'high', 'xhigh', 'max']
  assert.deepEqual(effectiveEfforts(all, 'high'), ['low', 'medium', 'high'])
  assert.deepEqual(effectiveEfforts(all, 'medium'), ['low', 'medium'])
  assert.deepEqual(effectiveEfforts(all, undefined), all)
  // An unknown ceiling is not in this model's catalog: the full list stands.
  assert.deepEqual(effectiveEfforts(['low', 'high'], 'medium'), ['low', 'high'])
  assert.deepEqual(effectiveEfforts(undefined, 'high'), [])
})

test('effortsSatisfy and fittingEffort: the route effort is the weakest tier that still satisfies', () => {
  const effective = ['low', 'medium', 'high']
  assert.equal(effortsSatisfy(effective, 'high'), true)
  assert.equal(effortsSatisfy(effective, 'max'), false, 'no tier reaches max')
  assert.equal(effortsSatisfy(effective, 'low'), true)
  assert.equal(fittingEffort(effective, 'max'), undefined, 'cannot serve a max requirement')
  assert.equal(fittingEffort(effective, 'high'), 'high')
  assert.equal(fittingEffort(effective, 'low'), 'low')
  assert.equal(fittingEffort(effective, 'medium'), 'medium')
  assert.equal(fittingEffort([], 'high'), undefined)
  // Sparse tables: the only satisfying tiers are above the requirement, so the
  // weakest of them is used — never a weaker tier declared to "satisfy" high.
  assert.equal(fittingEffort(['low', 'max'], 'high'), 'max')
  assert.equal(fittingEffort(['max'], 'high'), 'max')
  assert.equal(fittingEffort(['low', 'xhigh'], 'high'), 'xhigh')
  // Catalog declaration order decides: a custom/unknown tier that sits above
  // the known anchor counts as at-or-above the requirement.
  assert.equal(fittingEffort(['low', 'ultra'], 'high'), 'ultra', 'unknown tier above the low anchor serves high')
  assert.equal(effortsSatisfy(['low', 'ultra'], 'high'), true)
  assert.equal(fittingEffort(['high', 'ultra'], 'high'), 'high', 'a known satisfying tier beats a trailing unknown')
  assert.equal(fittingEffort(['custom-a'], 'high'), undefined, 'no known anchor → cannot be judged against a known requirement')
})

// ---------------------------------------------------------------------------
// Finding regression: route effort must never sit below the required effort.
// A model that only offers a tier above the requirement is served at that
// higher tier; it is never reported as satisfied with a weaker tier.
// ---------------------------------------------------------------------------

test("route effort is not below the requirement: catalog ['low','max'] + high requirement", () => {
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/sparse-low-max', ['low', 'max'])],
    metadata: { 'group/sparse-low-max': { caps: ['frontend'] } },
    tags: ['frontend'],
    kinds: ['implementation'], // → high
  })
  assert.ok(route !== undefined, 'a model with a satisfying tier must be selectable')
  assert.equal(route.requiredEffort, 'high')
  assert.equal(route.reasoningEffort, 'max', 'the only satisfying tier is max, not low')
  assert.ok(effortRank(route.reasoningEffort) >= effortRank(route.requiredEffort))
})

test("route effort is not below the requirement: catalog ['max'] + high requirement", () => {
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/max-only', ['max'])],
    metadata: { 'group/max-only': { caps: ['general'] } },
    tags: [],
    kinds: ['implementation'], // → high
  })
  assert.ok(route !== undefined, 'a max-only candidate must serve a high requirement, not fail')
  assert.equal(route.requiredEffort, 'high')
  assert.equal(route.reasoningEffort, 'max')
  assert.ok(effortRank(route.reasoningEffort) >= effortRank(route.requiredEffort))
})

test("catalog declared order drives selection: ['low','ultra'] + high → ultra, never low", () => {
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/low-ultra', ['low', 'ultra'])],
    metadata: { 'group/low-ultra': { caps: ['general'] } },
    tags: [],
    kinds: ['implementation'], // → high
  })
  assert.ok(route !== undefined, 'a custom tier above the anchor must be selectable')
  assert.equal(route.requiredEffort, 'high')
  assert.equal(route.reasoningEffort, 'ultra', 'the declared-order tier above low is used, never low')
  const ordered = orderedEfforts(['low', 'ultra'])
  assert.ok(
    ordered.indexOf(route.reasoningEffort) > ordered.indexOf('low'),
    'the route effort sits above the anchor in the model catalog order',
  )
})

test('no recommended route ever lands below its required effort across sparse tier tables', () => {
  const pools = [
    ['low', 'max'],
    ['max'],
    ['low', 'xhigh'],
    ['medium', 'max'],
    ['low', 'medium', 'high', 'xhigh', 'max'],
  ]
  const kinds = [['implementation'], ['review'], ['work']]
  for (const efforts of pools) {
    for (const kind of kinds) {
      const route = recommendMemberRoute({
        pool: [entry('magpie', 'group/sparse', efforts)],
        metadata: { 'group/sparse': { caps: ['general'] } },
        tags: [],
        kinds: kind,
      })
      if (route === undefined) continue // the model may legitimately be unable to serve max
      assert.ok(
        effortRank(route.reasoningEffort) >= effortRank(route.requiredEffort),
        `route effort ${route.reasoningEffort} < required ${route.requiredEffort} for efforts ${JSON.stringify(efforts)} kinds ${JSON.stringify(kind)}`,
      )
    }
  }
})

// ---------------------------------------------------------------------------
// Task → required effort (rule 4) — tag × kind matrix.
// ---------------------------------------------------------------------------

test('taskRequiredEffort: 攻坚 kinds/tags → max', () => {
  for (const kind of ['review', 'requirements', 'security', 'research']) {
    assert.equal(taskRequiredEffort({ kinds: [kind] }), 'max', `${kind} → max`)
  }
  for (const tag of ['review', 'requirements', 'security', 'research', 'hard']) {
    assert.equal(taskRequiredEffort({ tags: [tag], kinds: ['implementation'] }), 'max', `[${tag}] → max`)
  }
})

test('taskRequiredEffort: explicit [quick]/[fast] → low', () => {
  for (const tag of ['quick', 'fast']) {
    assert.equal(taskRequiredEffort({ tags: [tag], kinds: ['implementation'] }), 'low', `[${tag}] → low`)
    assert.equal(taskRequiredEffort({ tags: [tag], kinds: ['review'] }), 'low', `[${tag}] wins over a hard kind`)
  }
})

test('taskRequiredEffort: everything else → high (work/impl/verification/repair/integration + neutral tags)', () => {
  for (const kind of ['work', 'implementation', 'verification', 'repair', 'integration']) {
    assert.equal(taskRequiredEffort({ kinds: [kind] }), 'high', `${kind} → high`)
  }
  for (const tag of ['frontend', 'backend', 'bulk', 'office', '3d', 'data', 'multimodal']) {
    assert.equal(taskRequiredEffort({ tags: [tag], kinds: ['implementation'] }), 'high', `[${tag}] → high`)
  }
  assert.equal(taskRequiredEffort({}), 'high', 'no signal → high')
  assert.equal(DEFAULT_TASK_EFFORT, 'high')
})

test('mergeTaskEffortMap: absent keeps the built-in map; present replaces it; empty falls back', () => {
  assert.deepEqual(mergeTaskEffortMap(undefined), { ...DEFAULT_TASK_EFFORT_MAP })
  assert.deepEqual(mergeTaskEffortMap({ 'my-kind': ['xhigh'] }), { 'my-kind': ['xhigh'] })
  assert.deepEqual(mergeTaskEffortMap({}), { ...DEFAULT_TASK_EFFORT_MAP })
})

// ---------------------------------------------------------------------------
// Metadata merge — maxEffort overrides, malformed skips.
// ---------------------------------------------------------------------------

test('mergeModelMetadata keeps maxEffort and drops cost/speed', () => {
  const merged = mergeModelMetadata({
    'group/gpt-6.1-sol': { caps: ['review'], maxEffort: 'xhigh' },
    'brand/new-model': { caps: ['frontend'] },
    bad: { caps: [], maxEffort: 'high' },
  })
  assert.deepEqual(merged['group/gpt-6.1-sol'], { caps: ['review'], maxEffort: 'xhigh' })
  assert.deepEqual(merged['brand/new-model'], { caps: ['frontend'] })
  assert.equal(merged.bad, undefined, 'empty caps are skipped')
  assert.equal(GENERAL_MODEL_METADATA.caps[0], 'general')
})

test('mergeModelMetadata with no overrides returns a deep copy of the built-in table', () => {
  const merged = mergeModelMetadata(undefined)
  assert.notEqual(merged['group/deepseek-v4.1-flash'], DEFAULT_MODEL_METADATA['group/deepseek-v4.1-flash'])
  assert.deepEqual(merged['group/deepseek-v4.1-flash'], DEFAULT_MODEL_METADATA['group/deepseek-v4.1-flash'])
})

// ---------------------------------------------------------------------------
// Capability tags and tag map.
// ---------------------------------------------------------------------------

test('parseCapabilityTags splits known and unknown bracketed tags', () => {
  const parsed = parseCapabilityTags('[frontend] build [t1] and [Review] the [urgent] page')
  assert.deepEqual(parsed.known, ['frontend', 'review'])
  assert.deepEqual(parsed.unknown, ['t1', 'urgent'])
  assert.deepEqual(parseCapabilityTags('no tags here'), { known: [], unknown: [] })
})

test('mergeTagMap: absent keeps built-in, present replaces, empty falls back', () => {
  assert.deepEqual(mergeTagMap(undefined), { ...CAPABILITY_TAG_MAP })
  assert.deepEqual(mergeTagMap({ landing: ['frontend'] }), { landing: ['frontend'] })
  assert.deepEqual(mergeTagMap({}), { ...CAPABILITY_TAG_MAP })
})

// ---------------------------------------------------------------------------
// readModelPool: settings projection and catalog fallback.
// ---------------------------------------------------------------------------

function settingsCtx(providersModels) {
  return {
    settings: {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers: providersModels } }],
    },
  }
}

test('readModelPool reads settings models with list and map reasoningEfforts', async () => {
  const ctx = settingsCtx({
    magpie: {
      models: [
        { id: 'group/a', reasoningEfforts: ['low', 'high'] },
        { id: 'group/b', reasoningEfforts: { low: 'low', max: 'max' } },
      ],
    },
  })
  const pool = await readModelPool(ctx, { enabled: true })
  assert.equal(pool.source, 'settings')
  assert.deepEqual(pool.models.map((m) => m.model), ['group/a', 'group/b'])
  assert.deepEqual(pool.models[0].reasoningEfforts, ['low', 'high'])
  assert.deepEqual(pool.models[1].reasoningEfforts, ['low', 'max'])
})

test('readModelPool fills missing reasoningEfforts from the host catalog when the settings projection omits them', async () => {
  // Real profiles: settings.describe lists magpie models WITHOUT reasoningEfforts,
  // while ctx.llm.resolveModelInfo still reports the tiers. The pool must enrich
  // so models keep selectable tiers instead of silently disabling auto-assign.
  const ctx = settingsCtx({ magpie: { models: [{ id: 'group/a' }, { id: 'group/b', reasoningEfforts: ['low'] }] } })
  ctx.llm = {
    resolveModelInfo: async (_provider, model) =>
      model === 'group/a' ? { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } } : ({ reasoning: { efforts: [{ id: 'low' }] } }),
  }
  const pool = await readModelPool(ctx, { enabled: true })
  assert.equal(pool.source, 'settings')
  assert.deepEqual(pool.models[0].reasoningEfforts, ['low', 'high', 'max'])
  assert.deepEqual(pool.models[1].reasoningEfforts, ['low'])
})

test('readModelPool reads reasoning tiers from the host ModelController catalog', async () => {
  const ctx = {
    get: (key) => key === 'modelController'
      ? { catalog: async () => ({ groups: [{ id: 'magpie', models: [{ id: 'group/a', reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } }] }] }) }
      : undefined,
  }
  const pool = await readModelPool(ctx, { enabled: true })
  assert.equal(pool.source, 'catalog')
  assert.deepEqual(pool.models[0].reasoningEfforts, ['low', 'max'])
})

test('readModelPool merges host reasoning tiers onto settings models that omit them', async () => {
  const ctx = {
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { magpie: { models: [{ id: 'group/a' }] } } } }] },
    get: (key) => key === 'modelController'
      ? { catalog: async () => ({ groups: [{ id: 'magpie', models: [{ id: 'group/a', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }] }) }
      : undefined,
    llm: { resolveModelInfo: async () => ({}) },
  }
  const pool = await readModelPool(ctx, { enabled: true })
  assert.equal(pool.source, 'settings')
  assert.deepEqual(pool.models[0].reasoningEfforts, ['low', 'high'])
})

test('readModelPool survives a settings service that throws on access and uses the host catalog', async () => {
  // Real hosts throw on merely reading ctx.settings unless the plugin declared
  // the injection ("cannot get property settings without inject"). That must not
  // abort the pool read; the host catalog still supplies models with tiers.
  const ctx = {
    get: (key) => key === 'modelController'
      ? { catalog: async () => ({ groups: [{ id: 'magpie', models: [{ id: 'group/a', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }] }] }) }
      : undefined,
  }
  Object.defineProperty(ctx, 'settings', { get () { throw new Error('cannot get property "settings" without inject') } })
  const pool = await readModelPool(ctx, { enabled: true })
  assert.equal(pool.source, 'catalog')
  assert.deepEqual(pool.models[0].reasoningEfforts, ['low', 'high'])
})

test('readModelPool falls back to the llm catalogs, then reports none', async () => {
  const catalogCtx = {
    llm: {
      listProviders: () => [{ id: 'magpie' }],
      listModels: async () => [{ id: 'group/x', inputModalities: ['text'] }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
    },
  }
  const pool = await readModelPool(catalogCtx, { enabled: true })
  assert.equal(pool.source, 'catalog')
  assert.deepEqual(pool.models[0].reasoningEfforts, ['low', 'high'])

  const empty = await readModelPool({}, { enabled: true })
  assert.equal(empty.source, 'none')
  assert.deepEqual(empty.models, [])
})

test('DEFAULT_POOL_PROVIDERS defaults to magpie', () => {
  assert.deepEqual([...DEFAULT_POOL_PROVIDERS], ['magpie'])
})

// ---------------------------------------------------------------------------
// recommendMemberRoute: effort-carrying routes, capability match, ceilings,
// and the auto-mode downgrade/switch discipline (rule 2).
// ---------------------------------------------------------------------------

function entry(provider, model, reasoningEfforts) {
  return { provider, model, ...reasoningEfforts === undefined ? {} : { reasoningEfforts } }
}

test('recommendMemberRoute returns a paired route that carries a concrete reasoningEffort', () => {
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/glm-5.3', ['low', 'medium', 'high', 'max'])],
    metadata: { 'group/glm-5.3': { caps: ['deep-code'] } },
    tags: ['backend'],
    kinds: ['implementation'],
  })
  assert.ok(route !== undefined)
  assert.equal(route.provider, 'magpie')
  assert.equal(route.model, 'group/glm-5.3')
  assert.equal(typeof route.reasoningEffort, 'string')
  assert.ok(route.reasoningEffort.length > 0, 'the recommended route must carry a reasoning effort')
  assert.equal(route.requiredEffort, 'high', 'implementation → high')
  assert.equal(route.reasoningEffort, route.requiredEffort, 'the route effort equals the task-required tier')
  assert.equal(route.reasoningEffort, 'high')
  assert.equal(route.matched, true)
})

test('recommendMemberRoute with [frontend] picks a model whose caps include frontend', () => {
  const route = recommendMemberRoute({
    pool: [
      entry('magpie', 'group/backend', ['low', 'high']),
      entry('magpie', 'group/front', ['low', 'high']),
    ],
    metadata: {
      'group/backend': { caps: ['backend'] },
      'group/front': { caps: ['frontend', 'interactive'] },
    },
    tags: ['frontend'],
    kinds: ['implementation'],
  })
  assert.equal(route.model, 'group/front')
  assert.ok(route.caps.includes('frontend'))
})

test('recommendMemberRoute honors the maxEffort ceiling: qwen3.8-flash tops out at medium', () => {
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/qwen3.8-flash', ['low', 'medium', 'high', 'max'])],
    metadata: mergeModelMetadata(undefined),
    tags: ['review'],
    kinds: ['review'],
  })
  assert.ok(route !== undefined)
  assert.equal(route.model, 'group/qwen3.8-flash')
  // The model is capped at medium, and a review task wants max; it downgrades
  // to the strongest effort the capped model can actually serve.
  assert.equal(route.maxEffort, 'medium')
  assert.equal(route.reasoningEffort, 'medium')
  assert.equal(route.requiredEffort, 'medium', 'requirement downgraded from max to medium')
})

test('auto mode: capability-matched model with insufficient tiers → another model serves the requirement', () => {
  const route = recommendMemberRoute({
    pool: [
      entry('magpie', 'group/front-custom', ['custom-a']),
      entry('magpie', 'group/all-tiers', ['low', 'medium', 'high', 'max']),
    ],
    metadata: {
      'group/front-custom': { caps: ['frontend', 'interactive'] },
      'group/all-tiers': { caps: ['general'] },
    },
    tags: ['frontend'],
    kinds: ['implementation'],
    capabilityMode: 'auto',
  })
  assert.ok(route !== undefined, 'auto mode never fails while a satisfiable model exists')
  assert.equal(route.model, 'group/all-tiers', 'the serving model must satisfy the requirement')
  assert.equal(route.requiredEffort, 'high')
  assert.equal(route.reasoningEffort, 'high')
})

test('auto mode: capability match is the first ranking signal', () => {
  const route = recommendMemberRoute({
    pool: [
      entry('magpie', 'group/plain', ['low', 'medium', 'high', 'max']),
      entry('magpie', 'group/front', ['low', 'high']),
    ],
    metadata: {
      'group/plain': { caps: ['general'] },
      'group/front': { caps: ['frontend'] },
    },
    tags: ['frontend'],
    kinds: ['implementation'],
    capabilityMode: 'auto',
  })
  assert.equal(route.model, 'group/front', 'a capability hit beats a non-matching model in auto mode')
})

test('builtin mode downgrades the requirement when the only capable model is capped lower', () => {
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/review-capped', ['low', 'medium'])],
    metadata: { 'group/review-capped': { caps: ['review'] } },
    tags: ['review'],
    kinds: ['review'],
  })
  assert.ok(route !== undefined)
  assert.equal(route.requiredEffort, 'medium', 'review(max) downgraded to the model ceiling')
  assert.equal(route.reasoningEffort, 'medium')
})

test('recommendMemberRoute returns undefined with a reason when the pool is empty', () => {
  const reasons = []
  const route = recommendMemberRoute({ pool: [], tags: ['frontend'], onReason: (r) => reasons.push(r) })
  assert.equal(route, undefined)
  assert.equal(reasons.length, 1)
})

test('recommendMemberRoute returns undefined with a reason when no model discloses efforts', () => {
  const reasons = []
  const route = recommendMemberRoute({
    pool: [entry('magpie', 'group/no-efforts')],
    metadata: { 'group/no-efforts': { caps: ['frontend'] } },
    tags: ['frontend'],
    onReason: (r) => reasons.push(r),
  })
  assert.equal(route, undefined)
  assert.match(reasons[0], /reasoning efforts/)
})

test('recommendMemberRoute never throws on hostile inputs and is deterministic', () => {
  assert.equal(recommendMemberRoute(undefined), undefined)
  assert.equal(recommendMemberRoute({ pool: null, tags: [42, null] }), undefined)
  const input = {
    pool: [entry('magpie', 'group/glm-5.3', ['low', 'high'])],
    metadata: { 'group/glm-5.3': { caps: ['deep-code'] } },
    tags: ['backend'],
    kinds: ['implementation'],
  }
  assert.deepEqual(recommendMemberRoute(input), recommendMemberRoute(input))
})

test('KIND_CAPABILITIES and AUTO_CAPABILITY remain exported constants', () => {
  assert.deepEqual(KIND_CAPABILITIES.implementation, ['deep-code'])
  assert.equal(AUTO_CAPABILITY, 'auto')
})
