/** Native service dispatch plus targeted compatibility lifecycle regressions.
 * Real full-CLI/composition validation is recorded separately by the host lab.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { drainMemberChildren, guardSubagentCreation, guardSubagentDelivery, installContinuableMemberSetup, memberToolFilter, queueMemberPrompt, restrictableToolNames, findOwnSessionEvent, startMember, supportsContinuableMembers, steerMemberPrompt } from '../lib/harness-compat.js'
import { installMemberSelectionRuntime, spawnMember } from '../lib/members.js'
import { workspaceMainDirectory } from '../lib/index.js'
import { createTeamDir } from '../lib/state.js'
import { CAPTAIN_TOOL_NAMES } from '../lib/tool-names.js'

const queueKey = Symbol.for('dsh.subagent.queuePrompt')
const deliverKey = Symbol.for('dsh.subagent.deliverPrompt')
const signal = new AbortController().signal
const source = { kind: 'agent-teams' }
const content = [{ type: 'text', text: 'next distinct turn' }]

function scope(extra = {}) {
  const listeners = new Map()
  const effects = []
  const ctx = {
    agents: { list: () => [] },
    ...extra, listeners,
    logger: { warn() {} },
    on(name, fn) {
      const set = listeners.get(name) ?? new Set()
      listeners.set(name, set)
      set.add(fn)
      return () => set.delete(fn)
    },
    effect(setup) { const dispose = setup(); effects.push(dispose); return dispose },
    emit(name, payload) { for (const fn of [...listeners.get(name) ?? []]) fn(payload) },
    dispose() { for (const dispose of effects.splice(0).reverse()) dispose() },
  }
  return ctx
}

function modernRuntime() {
  return { [deliverKey]() {}, sendMessage() {} }
}

function treeRuntime() {
  const accepted = []
  const root = { id: 'captain', session: { header: {} } }
  const manager = {
    resident: new Map(),
    async deliverToMember(owner, id, body, options) {
      assert.equal(this, manager)
      options.signal.throwIfAborted()
      options.authorize?.()
      accepted.push({ owner, id, body, ...options })
      return 'accepted'
    },
    async dispose(activation) { assert.equal(this, manager); manager.resident.delete(activation.childId) },
  }
  const runtime = {
    manager,
    rootOf(agent) { assert.equal(this, runtime); if (agent !== root) throw Error('unavailable caller'); return root },
    async startActivation(spec) { assert.equal(this, runtime); assert.equal(spec.parent, root); assert.ok(!('request' in spec)); return { childId: 'child', result: Promise.resolve({}) } },
    sendMessage(sender, id, body, options) { return manager.deliverToMember(runtime.rootOf(sender), id, body, { ...options, delivery: 'steer', source: { kind: 'agent', sessionId: sender.id } }) },
    prompt(request, signal) { return manager.deliverToMember(root, request.childSessionId, request.content, { signal, delivery: request.delivery, source: { kind: 'user', rpcId: request.requestId } }) },
  }
  return { runtime, root, manager, accepted }
}

await test('0.2.2-rc.2 tree ABI activates setup, flattens creation and preserves host FIFO provenance', async () => {
  const { runtime, root, accepted } = treeRuntime()
  const ctx = scope({ subagents: runtime })
  installContinuableMemberSetup(ctx, () => () => {})
  guardSubagentCreation(ctx, parent => assert.equal(parent, root))
  const spec = { provider: 'spawn', label: 'worker', signal, request: { parent: root, prompt: content, persona: 'role', toolFilter: { deny: [] }, agentOptions: { model: 'chosen' } } }
  assert.equal((await startMember(runtime, spec)).childId, 'child')
  await queueMemberPrompt(runtime, root, 'child', content, signal)
  await steerMemberPrompt(runtime, root, 'child', content, signal)
  assert.deepEqual(accepted.map(item => [item.delivery, item.source]), [['queue', source], ['steer', source]])
  ctx.dispose()
})

await test('0.2.2-rc.2 retirement guard covers host, model and browser delivery, survives HMR and preserves attribution', async () => {
  const { runtime, root, manager, accepted } = treeRuntime()
  const before = Object.getOwnPropertyDescriptor(manager, 'deliverToMember')
  const first = scope({ subagents: runtime }), second = scope({ subagents: runtime })
  guardSubagentDelivery(first, async (owner, id) => { assert.equal(owner, root); return id === 'retired-first' })
  guardSubagentDelivery(second, async (_owner, id) => id === 'retired-second')
  for (const id of ['retired-first', 'retired-second']) {
    await assert.rejects(queueMemberPrompt(runtime, root, id, content, signal), { code: 'NOT_RESUMABLE' })
    await assert.rejects(steerMemberPrompt(runtime, root, id, content, signal), { code: 'NOT_RESUMABLE' })
    await assert.rejects(runtime.sendMessage(root, id, content, { signal }), { code: 'NOT_RESUMABLE' })
    await assert.rejects(runtime.prompt({ childSessionId: id, content, delivery: 'queue', requestId: 'browser-id' }, signal), { code: 'NOT_RESUMABLE' })
  }
  assert.equal(accepted.length, 0)
  await runtime.prompt({ childSessionId: 'unrelated', content, delivery: 'queue', requestId: 'browser-id' }, signal)
  assert.deepEqual(accepted[0].source, { kind: 'user', rpcId: 'browser-id' })
  first.dispose()
  await queueMemberPrompt(runtime, root, 'retired-first', content, signal)
  await assert.rejects(queueMemberPrompt(runtime, root, 'retired-second', content, signal), { code: 'NOT_RESUMABLE' })
  second.dispose()
  await queueMemberPrompt(runtime, root, 'retired-second', content, signal)
  assert.notEqual(manager.deliverToMember, undefined)
  // Out-of-order HMR may retain an inactive outer wrapper; it must be inert.
  assert.equal(accepted.length, 3)
  assert.ok(before.value)
})

await test('0.2.2-rc.2 targeted drain stops only the selected member branch and awaits in-flight creation', async () => {
  const { runtime, root, manager } = treeRuntime()
  const other = { id: 'other-root' }
  for (const [id, owner, ancestors] of [['worker', root, ['captain']], ['grandchild', root, ['captain', 'worker']], ['sibling', root, ['captain']], ['outsider', other, ['other-root']]]) {
    manager.resident.set(id, { childId: id, root: owner, ancestors })
  }
  let childSignal
  const parent = { id: 'worker' }
  runtime.rootOf = () => root
  runtime.startActivation = async spec => {
    childSignal = spec.signal
    await new Promise((resolve, reject) => spec.signal.addEventListener('abort', () => reject(spec.signal.reason), { once: true }))
  }
  const ctx = scope({ subagents: runtime })
  guardSubagentCreation(ctx, () => {})
  const pending = runtime.startActivation({ parent, provider: 'spawn', label: 'pending', prompt: content, signal, delivery: 'parent' })
  const rejected = assert.rejects(pending, error => error.name === 'AbortError')
  await drainMemberChildren(runtime, root, ['worker'])
  await rejected
  assert.equal(childSignal.aborted, true)
  assert.deepEqual([...manager.resident.keys()], ['sibling', 'outsider'])
  ctx.dispose()
})

function child({ workspace = process.cwd(), effort, inherited = false } = {}) {
  const descriptor = { type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:team:worker',
    agentProvider: 'primary', agentModel: 'model',
  } }
  const agent = {
    id: 'member-id', status: 'idle', whenIdle: async () => {},
    options: { provider: 'primary', model: 'model', reasoningEffort: effort },
    session: { header: { cwd: workspace, parentSession: 'captain' }, ownEvents: () => inherited ? [] : [descriptor] },
  }
  agent.ctx = scope() // Harness 0.1.5 no longer exposes Context.agent.
  return agent
}

async function selection(agent) {
  for (const assemble of agent.ctx.listeners.get('system-prompt/assemble') ?? []) {
    await assemble({}, {}, async () => ({ variables: {} }))
  }
  return requestSelection(agent)
}

async function requestSelection(agent) {
  let config = { provider: 'inherited', model: 'parent-model', reasoningEffort: 'low' }
  for (const request of agent.ctx.listeners.get('agent/request') ?? []) {
    const previous = config
    config = await request({ agent }, async () => previous)
  }
  return config
}

await test('native SubagentRuntime keeps its receiver through FIFO delivery and retirement guard', async t => {
  const host = new Context()
  host.provide('workingDirectory', {})
  const fiber = host.plugin(SubagentRuntime)
  t.after(() => fiber.dispose())
  await fiber.await()
  const runtime = host.subagents
  assert.ok(runtime)
  if (typeof runtime.registerContinuableSetup === 'function') {
    // The real implementation reads this.ctx and this.setupRegistry. Its
    // internal ctx.effect must belong to the caller plugin, not the service.
    let installed = 0
    let disposed = 0
    const caller = host.plugin({ inject: ['subagents'], apply(ctx) {
      installContinuableMemberSetup(ctx, () => { installed++; return () => { disposed++ } })
    } })
    t.after(() => caller.dispose())
    await caller.await()
    const firstChild = scope({ agent: { id: 'first' } })
    runtime.setupRegistry.apply(firstChild).commit()
    assert.deepEqual({ installed, disposed }, { installed: 1, disposed: 0 })
    await caller.dispose()
    assert.deepEqual({ installed, disposed }, { installed: 1, disposed: 1 })
    const laterChild = scope({ agent: { id: 'later' } })
    runtime.setupRegistry.apply(laterChild).commit()
    assert.equal(installed, 1)
    firstChild.dispose()
    laterChild.dispose()
    assert.equal(disposed, 1)
  }
  const accepted = []
  const manager = {
    async followup(parent, id, body, options) {
      assert.equal(this, manager)
      accepted.push({ path: 'followup', parent, id, body, source: options.source })
      return 'accepted'
    },
    async queuePrompt(parent, id, body, provenance) {
      assert.equal(this, manager)
      accepted.push({ path: 'queue', parent, id, body, source: provenance })
      return 'accepted'
    },
    async sendMessage(parent, id, body) {
      assert.equal(this, manager)
      accepted.push({ path: 'steer', parent, id, body })
      return 'steered'
    },
  }
  // Only the downstream continuation manager is replaced. The real Cordis
  // service method still executes this.requireContinuations(), unlike old fakes.
  if (typeof runtime.startActivation === 'function') runtime.manager = manager
  else runtime.continuations = manager
  const captain = { id: 'captain', session: { header: {} } }
  const ctx = scope({ subagents: runtime })
  const methodKey = typeof runtime.followup === 'function' ? 'followup' : typeof runtime[deliverKey] === 'function' ? deliverKey : queueKey
  const before = Object.getOwnPropertyDescriptor(runtime, methodKey)
  guardSubagentDelivery(ctx, async (_sender, id) => id === 'retired')
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.deepEqual(accepted[0].source, source)
  assert.notEqual(accepted[0].path, 'steer')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired', content, signal), { code: 'NOT_RESUMABLE' })
  if (typeof runtime.sendMessage === 'function') {
    await assert.rejects(runtime.sendMessage(captain, 'retired', content, { signal }), { code: 'NOT_RESUMABLE' })
    assert.equal(await runtime.sendMessage(captain, 'unrelated', content, { signal }), 'steered')
  }
  ctx.dispose()
  assert.deepEqual(Object.getOwnPropertyDescriptor(runtime, methodKey), before)
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired', content, signal), 'accepted')
})

await test('modern queue and public messaging are both guarded, including nested HMR disposal', async () => {
  const calls = []
  const runtime = {
    [queueKey](...args) { assert.equal(this, runtime); calls.push(['queue', ...args]); return Promise.resolve('queued') },
    sendMessage(...args) { assert.equal(this, runtime); calls.push(['steer', ...args]); return Promise.resolve('steered') },
  }
  const captain = { id: 'captain' }
  const first = scope({ subagents: runtime })
  const second = scope({ subagents: runtime })
  guardSubagentDelivery(first, async (_sender, id) => id === 'retired-first')
  guardSubagentDelivery(second, async (_sender, id) => id === 'retired-second')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired-first', content, signal), { code: 'NOT_RESUMABLE' })
  await assert.rejects(runtime.sendMessage(captain, 'retired-second', content, { signal }), { code: 'NOT_RESUMABLE' })
  first.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-first', content, signal), 'queued')
  second.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-second', content, signal), 'queued')
  assert.ok(calls.every(([path]) => path === 'queue'))
})

await test('unsupported queue-only or send-only contract fails explicitly', async () => {
  const runtime = { sendMessage() { assert.fail('must never substitute steer') } }
  assert.throws(() => installContinuableMemberSetup(scope({ subagents: runtime }), () => () => {}), /unsupported Harness/)
  assert.throws(() => guardSubagentDelivery(scope({ subagents: runtime }), async () => false), /unsupported Harness/)
  await assert.rejects(queueMemberPrompt(runtime, {}, 'child', content, signal), /missing host FIFO/)
  assert.throws(() => findOwnSessionEvent({ header: {} }, () => true), /missing ownEvents/)
})

await test('legacy session history excludes its inherited prefix; modern uses ownEvents receiver', () => {
  const inherited = { type: 'subagent/descriptor', data: { label: 'foreign' } }
  const own = { type: 'subagent/descriptor', data: { label: 'member' } }
  assert.equal(findOwnSessionEvent({ header: { seedLength: 1 }, events: [inherited, own] }, () => true), own)
  const session = { header: {}, ownEvents() { assert.equal(this, session); return [own] } }
  assert.equal(findOwnSessionEvent(session, () => true), own)
})

await test('member detection reads a bounded prefix of its own long session (#356)', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
  const agent = child()
  const [descriptor] = agent.session.ownEvents()
  const inheritedEventCount = 12_000
  const seq = 46_000
  const ranges = []
  Object.assign(agent.session, {
    inheritedEventCount,
    seq,
    ownEvents() { assert.fail('member detection must not materialize the whole session') },
    snapshotEvents(from, to) {
      assert.equal(this, agent.session)
      ranges.push([from, to])
      return Array.from({ length: to - from }, (_, index) =>
        from + index === inheritedEventCount + 2 ? descriptor : { type: 'turn/start' })
    },
  })
  await bridge.withPending('captain', 'agent-teams:team:worker', {
    provider: 'primary', model: 'model',
  }, async () => {
    assert.equal(bridge.isPendingMember(agent), true)
    assert.equal(bridge.isPendingMember(agent), true)
    assert.equal(ranges.length, 1)
    assert.equal(ranges[0][0], inheritedEventCount)
    assert.ok(ranges[0][1] - ranges[0][0] <= 256)
  })
  ctx.dispose()
})

await test('reverse history search reaches an older batch and stops at the nearest owned turn boundary (#356)', () => {
  const inheritedEventCount = 20_000
  const seq = 46_000
  const turnStart = { type: 'turn/start' }
  const stepStart = { type: 'step/start', data: { turn: 42 } }
  const ranges = []
  const session = {
    inheritedEventCount,
    seq,
    ownEvents() { assert.fail('mail admission must not copy the whole log') },
    snapshotEvents(from, to) {
      assert.ok(from >= inheritedEventCount && to - from <= 256)
      ranges.push([from, to])
      return Array.from({ length: to - from }, (_, index) => {
        const position = from + index
        if (position === seq - 300) return stepStart
        if (position === seq - 310) return turnStart
        return { type: 'assistant/message' }
      })
    },
  }
  assert.equal(findOwnSessionEvent(session, event =>
    event.type === 'turn/start' || (event.type === 'step/start' && event.data.turn === 42),
  { order: 'newest' }), stepStart)
  assert.deepEqual(ranges, [[seq - 256, seq], [seq - 512, seq - 256]])
})

await test('synchronous modern setup selects the first request, deduplicates events, and disposes for HMR', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
  const agent = child()
  await bridge.withPending('captain', 'agent-teams:team:worker', {
    provider: 'selected', model: 'selected-model', reasoningEffort: 'high',
  }, async () => {
    ctx.emit('agent/session-start', { agent, source: 'startup' })
    assert.equal(agent.ctx.listeners.get('agent/request').size, 1)
    ctx.emit('agent/session-start', { agent, source: 'compact' })
    assert.equal(agent.ctx.listeners.get('agent/request').size, 1)
    assert.deepEqual(await selection(agent), { provider: 'selected', model: 'selected-model', reasoningEffort: 'high' })
  })
  ctx.dispose()
  assert.equal(agent.ctx.listeners.get('agent/request').size, 0)
  assert.equal(agent.ctx.listeners.get('agent/error').size, 0)
  agent.ctx.dispose()
})

await test('child disposal releases lifecycle contributions and permits a same-id resumed Agent', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  let setups = 0
  let disposals = 0
  installContinuableMemberSetup(ctx, () => { setups++; return () => { disposals++ } })
  const first = child()
  ctx.emit('agent/session-start', { agent: first })
  first.ctx.dispose()
  assert.equal(disposals, 1)
  const second = child()
  ctx.emit('agent/session-start', { agent: second, source: 'resume' })
  assert.equal(setups, 2)
  ctx.dispose()
  assert.equal(disposals, 2)
  second.ctx.dispose()
  assert.equal(disposals, 2)
})

await test('setup exception blocks request instead of being swallowed by session-start dispatch', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  installContinuableMemberSetup(ctx, () => { throw new Error('damaged durable model route') })
  const agent = child()
  ctx.emit('agent/session-start', { agent })
  await assert.rejects(selection(agent), /member initialization failed.*damaged durable model route/)
  ctx.dispose()
  assert.equal(agent.ctx.listeners.get('agent/request').size, 0)
})

await test('a child inheriting another member descriptor does not acquire member selection or failure hooks', () => {
  const ctx = scope({ subagents: modernRuntime() })
  installMemberSelectionRuntime(ctx, '.agent-teams')
  const agent = child({ inherited: true })
  ctx.emit('agent/session-start', { agent })
  assert.equal(agent.ctx.listeners.size, 0)
  const foreign = child()
  foreign.session.ownEvents = () => [{ type: 'subagent/descriptor', data: {
    version: 3, mode: 'continuable', provider: 'spawn', label: 'external-research-worker',
    agentProvider: 'primary', agentModel: 'model',
  } }]
  ctx.emit('agent/session-start', { agent: foreign })
  assert.equal(foreign.ctx.listeners.size, 0)
  ctx.dispose()
})

for (const fallbackActive of [false, true]) {
  await test(`cold resume restores route and effort coherently (fallbackActive=${fallbackActive})`, async t => {
    const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-compat-'))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    await createTeamDir(join(workspace, '.agent-teams'), {
      id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
      members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
        provider: 'primary', model: 'model', reasoningEffort: 'high',
        fallback: { provider: 'backup', model: 'backup-model' }, fallbackActive,
        ...(fallbackActive ? { activeProvider: 'backup', activeModel: 'backup-model' } : {}),
      }],
    })
    const ctx = scope({ subagents: modernRuntime() })
    t.after(() => ctx.dispose())
    installMemberSelectionRuntime(ctx, '.agent-teams')
    const agent = child({ workspace })
    ctx.emit('agent/session-start', { agent, source: 'resume' })
    assert.deepEqual(await selection(agent), fallbackActive
      ? { provider: 'backup', model: 'backup-model' }
      : { provider: 'primary', model: 'model', reasoningEffort: 'high' })
    if (fallbackActive) {
      let delegated = 0
      const handler = [...agent.ctx.listeners.get('agent/request-error')][0]
      assert.equal(await handler({ agent, signal, failure: { code: 'AUTH' } }, async () => { delegated++ }), undefined)
      assert.equal(delegated, 1)
    } else {
      const handler = [...agent.ctx.listeners.get('agent/request-error')][0]
      assert.deepEqual(await handler({ agent, signal, failure: { code: 'AUTH' } }, async () => undefined), { kind: 'retry' })
      // Harness retries inside the SAME step, without assembling the prompt
      // again. The accepted fallback must replace the captured request route.
      assert.deepEqual(await requestSelection(agent), { provider: 'backup', model: 'backup-model' })
    }
  })
}

for (const fallbackActive of [false, true]) {
  await test(`0.4 agent/request-finish passes successes through and recovers only failed member attempts (fallbackActive=${fallbackActive})`, async t => {
    const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-compat-'))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    await createTeamDir(join(workspace, '.agent-teams'), {
      id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
      members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
        provider: 'primary', model: 'model', reasoningEffort: 'high',
        fallback: { provider: 'backup', model: 'backup-model' }, fallbackActive,
        ...(fallbackActive ? { activeProvider: 'backup', activeModel: 'backup-model' } : {}),
      }],
    })
    const ctx = scope({ subagents: modernRuntime() })
    t.after(() => ctx.dispose())
    installMemberSelectionRuntime(ctx, '.agent-teams')
    const agent = child({ workspace })
    ctx.emit('agent/session-start', { agent, source: 'resume' })
    const handlers = [...(agent.ctx.listeners.get('agent/request-finish') ?? [])]
    assert.equal(handlers.length, 1, 'the child installs one request-finish fallback listener')
    let delegated = 0
    const next = async () => { delegated += 1; return undefined }
    const payload = reason => ({
      agent, turn: 1, step: 0, attemptId: 'attempt-1',
      config: { provider: 'primary', model: 'model', reasoningEffort: 'high' },
      reason, signal, startTime: 0, endTime: 1, retryPolicy: undefined,
    })
    // A successful request is not a failure: never consume it as a fallback trigger.
    assert.equal(await handlers[0](payload({ kind: 'stop' }), next), undefined)
    assert.equal(delegated, 1)
    // An error code outside the fallback set delegates without touching the route.
    assert.equal(await handlers[0](payload({ kind: 'error', failure: { code: 'TIMEOUT', message: 'slow' } }), next), undefined)
    assert.equal(delegated, 2)
    const failed = payload({ kind: 'error', failure: { code: 'AUTH', message: 'denied' } })
    if (fallbackActive) {
      assert.equal(await handlers[0](failed, next), undefined)
      assert.equal(delegated, 3)
    } else {
      assert.deepEqual(await handlers[0](failed, next), { kind: 'retry' })
      assert.equal(delegated, 2)
      assert.deepEqual(await selection(agent), { provider: 'backup', model: 'backup-model' })
      // Once switched, a later aborted attempt must fall through rather than loop.
      assert.equal(await handlers[0](payload({ kind: 'aborted', failure: { code: 'AUTH', message: 'denied' } }), next), undefined)
      assert.equal(delegated, 3)
    }
  })
}

await test('workspace activity directories use the default environment on 0.4 and workspace.path on legacy hosts', () => {
  const requested = []
  const modernRegistry = { environments: { mainDirectory(id) { requested.push(id); return '/workspace/main' } } }
  assert.equal(workspaceMainDirectory(modernRegistry, { title: 'modern', defaultEnvironmentId: 'env-1' }), '/workspace/main')
  assert.deepEqual(requested, ['env-1'])
  // A version 3 workspace has no own path property at all.
  assert.equal(workspaceMainDirectory(modernRegistry, { title: 'modern-v3' }), undefined)
  assert.equal(workspaceMainDirectory({}, { title: 'legacy', path: '/legacy/workspace' }), '/legacy/workspace')
  assert.equal(workspaceMainDirectory({}, { title: 'unknown' }), undefined)
})

await test('continuable provider declarations work across the 0.3 boundary and reject one-shot providers', () => {
  assert.equal(supportsContinuableMembers({ continuable: true }), true)
  assert.equal(supportsContinuableMembers({ prepareContinuable() {} }), true)
  assert.equal(supportsContinuableMembers({ start() {} }), false)
  assert.equal(supportsContinuableMembers({ continuable: false, prepareContinuable() {} }), false)
  assert.equal(supportsContinuableMembers({ continuable: 'true' }), false)
})

await test('spawn explicitly passes reasoning effort, preserving persona and tool filters', async () => {
  let received
  const ctx = { subagents: {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    startContinuable: async spec => { received = spec; return { childId: 'child' } },
  } }
  const captain = { id: 'captain' }
  const team = { id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 }
  const member = { id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' }
  await spawnMember(ctx, { provider: 'spawn', maxDepth: 0 }, { withPending: (_p, _l, _s, run) => run() },
    { provider: 'chosen', model: 'model', reasoningEffort: 'high' }, captain, team, member, '.agent-teams', signal)
  assert.deepEqual(received.request.agentOptions, { provider: 'chosen', model: 'model', reasoningEffort: 'high' })
  assert.match(received.request.persona, /engineer/)
  assert.ok(received.request.toolFilter.deny.includes('agent_teams_create'))
  assert.ok(received.request.toolFilter.deny.includes('send_message'), 'default members have only one parent-report channel')
  assert.ok(received.request.toolFilter.deny.includes('subagent'))
  assert.equal(member.id, 'child')
})

await test('depth deny entries resolve against the host tool registry (#163, #164)', async () => {
  // Host compositions register the delegation tool under a configurable
  // name (dsh-tool-subagent `toolName`, default `subagent`; the dsh-base
  // web-style composition ships `subagent_fork`). tools.restrict() rejects
  // unknown names and aborts the whole spawn, so the deny list may only
  // forward names the running host actually registered.
  const hostNames = new Set(['subagent_fork', 'send_message', 'skill', 'todo_write', ...CAPTAIN_TOOL_NAMES])
  const modern = { ctx: { tools: { view: () => ({ restrictableNames: hostNames }) } } }

  const resolved = memberToolFilter(0, restrictableToolNames(modern))
  assert.ok(resolved.deny.includes('send_message'), 'parent-report channel stays denied')
  assert.ok(CAPTAIN_TOOL_NAMES.every(name => resolved.deny.includes(name)), 'captain tools stay denied')
  assert.ok(!resolved.deny.includes('subagent'), 'the renamed delegation tool is dropped instead of killing the spawn')

  assert.equal(restrictableToolNames({ ctx: {} }), undefined, 'hosts without a registry view keep the verbatim list')
  assert.deepEqual(
    memberToolFilter(0, restrictableToolNames({ ctx: {} })).deny,
    [...CAPTAIN_TOOL_NAMES, 'subagent', 'send_message'],
    'unknown host shape: entries pass through unchanged',
  )
  assert.equal(restrictableToolNames({ ctx: { tools: { view: () => { throw new Error('older host shape') } } } }), undefined)
  assert.deepEqual(memberToolFilter(1, undefined).deny, [...CAPTAIN_TOOL_NAMES], 'delegation-allowed members carry no depth entries')

  // End to end through spawnMember on a host whose registry lacks `subagent`.
  let received
  const ctx = { subagents: {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    startContinuable: async spec => { received = spec; return { childId: 'child' } },
  } }
  const captain = { id: 'captain', ctx: { tools: { view: () => ({ restrictableNames: hostNames }) } } }
  const team = { id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 }
  const member = { id: '', name: 'worker', role: 'engineer', joinedAt: 1, status: 'idle' }
  await spawnMember(ctx, { provider: 'spawn', maxDepth: 0 }, { withPending: (_p, _l, _s, run) => run() },
    { provider: 'chosen', model: 'model', reasoningEffort: 'high' }, captain, team, member, '.agent-teams', signal)
  assert.ok(received.request.toolFilter.deny.includes('send_message'))
  assert.ok(!received.request.toolFilter.deny.includes('subagent'), 'spawn survives hosts that renamed the delegation tool')
  assert.equal(member.id, 'child')
})

await test('0.1.5 delivery queues team jobs and guards both host modes across HMR', async () => {
  const calls = []
  const runtime = {
    [deliverKey](...args) { assert.equal(this, runtime); calls.push(args); return Promise.resolve('accepted') },
    sendMessage(...args) { assert.equal(this, runtime); return Promise.resolve('steered') },
  }
  const original = Object.getOwnPropertyDescriptor(runtime, deliverKey)
  const captain = { id: 'captain' }
  const first = scope({ subagents: runtime }), second = scope({ subagents: runtime })
  guardSubagentDelivery(first, async (_sender, id) => id === 'retired-first')
  guardSubagentDelivery(second, async (_sender, id) => id === 'retired-second')
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.deepEqual(calls[0], [captain, 'active', content, source, signal, 'queue'])
  for (const id of ['retired-first', 'retired-second']) {
    for (const mode of ['queue', 'steer']) {
      await assert.rejects(runtime[deliverKey](captain, id, content, source, signal, mode), { code: 'NOT_RESUMABLE' })
    }
    await assert.rejects(runtime.sendMessage(captain, id, content, { signal }), { code: 'NOT_RESUMABLE' })
  }
  first.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'retired-first', content, signal), 'accepted')
  await assert.rejects(queueMemberPrompt(runtime, captain, 'retired-second', content, signal), { code: 'NOT_RESUMABLE' })
  second.dispose()
  assert.equal(await runtime[deliverKey](captain, 'retired-second', content, source, signal, 'steer'), 'accepted')
  assert.equal(calls.at(-1).at(-1), 'steer')
  // The surviving wrapper of an already disposed parent becomes inert.
  const clean = scope({ subagents: runtime })
  guardSubagentDelivery(clean, async () => true)
  clean.dispose()
  assert.equal(await queueMemberPrompt(runtime, captain, 'active', content, signal), 'accepted')
  assert.equal(typeof original.value, 'function')
})

await test('serial agent/created installs before first request, skips old early notification and cleans up', async () => {
  const ctx = scope({ subagents: modernRuntime() })
  const agent = child()
  let installed = 0, disposed = 0
  installContinuableMemberSetup(ctx, () => { installed++; return () => { disposed++ } })
  ctx.emit('agent/created', { agent })
  assert.equal(installed, 0, 'legacy publication must wait for session-start')
  ctx.emit('agent/created', { agent, source: 'startup' })
  assert.equal(installed, 1)
  ctx.emit('agent/created', { agent, source: 'resume' })
  assert.equal(installed, 1, 'duplicate setup must not leak handlers')
  ctx.dispose()
  assert.equal(disposed, 1)
  agent.ctx.dispose()
  assert.equal(disposed, 1)
})

await test('serial initialization failure vetoes creation instead of admitting a default-model request', () => {
  const ctx = scope({ subagents: modernRuntime() })
  installContinuableMemberSetup(ctx, () => { throw new Error('damaged durable model route') })
  assert.throws(() => ctx.emit('agent/created', { agent: child(), source: 'resume' }), /damaged durable model route/)
  ctx.dispose()
})

await test('managed activations restore scoped persona and tools before fresh and cold requests', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-managed-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const setup = { persona: 'EXACT_MEMBER_PERSONA', toolFilter: { deny: ['captain_only'] } }
  const team = { id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
    members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1,
      provider: 'primary', model: 'model', runtimeSetup: setup }] }
  await createTeamDir(join(workspace, '.agent-teams'), team)
  for (const cold of [false, true]) {
    const ctx = scope({ subagents: { ...modernRuntime(), startActivation() {} } })
    const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
    const agent = child({ workspace })
    const installed = new Map()
    agent.ctx.tools = { restrict(filter) { installed.set('filter', filter); return () => installed.delete('filter') } }
    agent.ctx.systemPrompt = { getSectionOrder: () => 1, section(section) {
      installed.set('persona', section.text); return () => installed.delete('persona')
    } }
    const admit = async () => {
      ctx.emit('agent/created', { agent, source: cold ? 'resume' : 'create' })
      assert.deepEqual(installed.get('filter'), setup.toolFilter)
      assert.equal(installed.get('persona'), setup.persona)
      assert.equal((await selection(agent)).provider, 'primary')
    }
    if (cold) await admit()
    else await bridge.withPending('captain', 'agent-teams:team:worker', { provider: 'primary', model: 'model' }, admit, setup)
    ctx.dispose()
    assert.equal(installed.size, 0)
  }
})

await test('managed start strips retired options and guards native activation creation', async () => {
  const { startMember, guardSubagentCreation, drainMemberChildren } = await import('../lib/harness-compat.js')
  let received, drained
  const runtime = {
    async startActivation(spec) { assert.equal(this, runtime); received = spec; return { childId: 'child', result: Promise.resolve({}) } },
    async drainChildren(parent, ids) { assert.equal(this, runtime); drained = ids },
  }
  const ctx = scope({ subagents: runtime })
  guardSubagentCreation(ctx, parent => { if (parent.id === 'member') throw Error('depth exceeded') })
  const spec = { provider: 'spawn', label: 'worker', signal, request: { parent: { id: 'captain' }, prompt: content, persona: 'role', toolFilter: { deny: [] } } }
  assert.equal((await startMember(runtime, spec)).childId, 'child')
  assert.equal(received.delivery, 'parent')
  assert.ok(!('persona' in received.request)); assert.ok(!('toolFilter' in received.request))
  await assert.rejects(runtime.startActivation({ ...spec, request: { ...spec.request, parent: { id: 'member' } } }), /depth exceeded/)
  await drainMemberChildren(runtime, spec.request.parent, ['child'])
  assert.deepEqual(drained, ['child'])
  ctx.dispose()
  await runtime.startActivation({ ...spec, request: { ...spec.request, parent: { id: 'member' } } })
})

await test('managed cold resume rejects missing setup and fresh failed persona rolls back tool scope', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-managed-failure-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await createTeamDir(join(workspace, '.agent-teams'), {
    id: 'team', name: 'Team', captainSessionId: 'captain', createdAt: 1, taskSeq: 0, tasks: [],
    members: [{ id: 'member-id', name: 'worker', status: 'idle', joinedAt: 1, provider: 'primary', model: 'model' }],
  })
  const ctx = scope({ subagents: { ...modernRuntime(), startActivation() {} } })
  const bridge = installMemberSelectionRuntime(ctx, '.agent-teams')
  const cold = child({ workspace })
  assert.throws(() => ctx.emit('agent/created', { agent: cold, source: 'resume' }), /runtime setup is missing/)
  assert.equal(cold.ctx.listeners.get('agent/pre-step').size, 0)
  const fresh = child({ workspace })
  let restricted = false
  fresh.ctx.tools = { restrict() { restricted = true; return () => { restricted = false } } }
  fresh.ctx.systemPrompt = { getSectionOrder: () => 1, section() { throw Error('persona refused') } }
  await assert.rejects(bridge.withPending('captain', 'agent-teams:team:worker', { provider: 'primary', model: 'model' }, async () => {
    ctx.emit('agent/created', { agent: fresh, source: 'create' })
  }, { persona: 'role', toolFilter: { deny: [] } }), /persona refused/)
  assert.equal(restricted, false)
  assert.equal(fresh.ctx.listeners.get('agent/pre-step').size, 0)
  assert.equal(bridge.isPendingMember(fresh), false)
  ctx.dispose()
})

await test('reload rehydrates live agents once and rejects requests when restoration fails', async () => {
  const agent = child()
  const extra = { subagents: modernRuntime(), agents: { list: () => [agent] } }
  let installed = 0, disposed = 0
  const setup = () => { installed++; return () => { disposed++ } }
  const first = scope(extra)
  installContinuableMemberSetup(first, setup)
  first.dispose()
  const second = scope(extra)
  installContinuableMemberSetup(second, setup)
  second.emit('agent/created', { agent, source: 'resume' })
  assert.deepEqual({ installed, disposed }, { installed: 2, disposed: 1 })
  second.dispose()
  assert.equal(disposed, 2)
  const broken = scope(extra)
  installContinuableMemberSetup(broken, () => { throw new Error('invalid saved setup') })
  await assert.rejects(() => requestSelection(agent), /invalid saved setup/)
  broken.dispose()
  assert.equal((await requestSelection(agent)).model, 'parent-model')
  agent.ctx.dispose()
  assert.equal(disposed, 2)
})
