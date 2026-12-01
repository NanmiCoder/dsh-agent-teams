import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { installMemberSelectionRuntime } from '../lib/members.js'
import { startMemberWithLenientFilter } from '../lib/harness-compat.js'

test('#366: authenticatedWebRoutes registers auth:required and admits Host WebServer owner peers without requestRejection', async () => {
  const registered = []
  let activePeer
  const server = createServer((req, res) => {
    const route = registered.find(item => item.path === req.url)
    if (!route) { res.writeHead(404); res.end(); return }
    Promise.resolve(route.handler(req, res, activePeer)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  const host = {
    register(route) {
      registered.push(route)
      return () => {}
    },
  }
  let calls = 0
  // Harness 0.2.3+ connection has admit() (no requestRejection), and calling
  // admit() from a plugin fiber without injecting connection.authentication throws.
  const cordisGuardedConnection = {
    admit() {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  }
  const routes = authenticatedWebRoutes(host, () => cordisGuardedConnection)
  routes.register({
    kind: 'exact',
    path: '/plugins/dsh-agent-teams/state',
    handler(_req, res) {
      calls += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    },
  })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].auth, 'required')

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // 1. WebServer-admitted owner peer succeeds without touching requestRejection/admit.
    activePeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const ok = await fetch(base + '/plugins/dsh-agent-teams/state')
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true })
    assert.equal(calls, 1)

    // 2. Non-owner peer is rejected 403.
    activePeer = { principal: { kind: 'guest' }, signal: new AbortController().signal }
    const forbidden = await fetch(base + '/plugins/dsh-agent-teams/state')
    assert.equal(forbidden.status, 403)
    assert.deepEqual(await forbidden.json(), { error: 'forbidden' })
    assert.equal(calls, 1)

    // 3. Aborted peer is rejected 401.
    const aborted = new AbortController()
    aborted.abort()
    activePeer = { principal: { kind: 'owner' }, signal: aborted.signal }
    const expired = await fetch(base + '/plugins/dsh-agent-teams/state')
    assert.equal(expired.status, 401)
    assert.deepEqual(await expired.json(), { error: 'unauthorized' })
    assert.equal(calls, 1)

    // 4. Missing peer with Cordis-guarded admit() fails closed (503), never opens the route.
    activePeer = undefined
    const failClosed = await fetch(base + '/plugins/dsh-agent-teams/state')
    assert.equal(failClosed.status, 503)
    assert.deepEqual(await failClosed.json(), { error: 'authentication unavailable' })
    assert.equal(calls, 1)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('#366: authenticatedWebRoutes still honors admit() when peer is absent and admit() is callable', async () => {
  const registered = []
  const host = {
    register(route) {
      registered.push(route)
      return () => {}
    },
  }
  let admitResult = { rejection: 401 }
  let calls = 0
  const routes = authenticatedWebRoutes(host, () => ({ admit: () => admitResult }))
  routes.register({
    kind: 'exact',
    path: '/plugins/dsh-agent-teams/state',
    handler(_req, res) {
      calls += 1
      res.writeHead(200)
      res.end('ok')
    },
  })
  const invoke = async () => {
    let status = 0
    let body = ''
    await registered[0].handler({}, {
      writeHead(code) { status = code },
      end(chunk = '') { body += String(chunk) },
    })
    return { status, body }
  }
  assert.equal((await invoke()).status, 401)
  assert.equal(calls, 0)
  admitResult = { peer: { principal: { kind: 'owner' } } }
  assert.equal((await invoke()).status, 200)
  assert.equal(calls, 1)
})

test('Harness 0.2.3+ identity-only subagent descriptors validate cold resume against own model/selection', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'agent-teams-023-resume-'))
  const teamDir = join(workspace, '.agent-teams', 'demo')
  mkdirSync(join(teamDir, 'inbox'), { recursive: true })
  writeFileSync(join(teamDir, 'team.json'), JSON.stringify({
    id: 'demo',
    name: 'demo',
    captainSessionId: 'captain-1',
    createdAt: Date.now(),
    taskSeq: 0,
    members: [{
      id: 'member-1',
      name: 'worker',
      role: 'engineer',
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'high',
      joinedAt: Date.now(),
      status: 'idle',
      runtimeSetup: { persona: 'worker persona', toolFilter: { deny: ['agent_teams_create'] } },
    }],
    tasks: [],
  }))

  let readyHandler
  const ctx = {
    agents: { list: () => [] },
    subagents: {
      startActivation: async () => ({ childId: 'unused', result: Promise.resolve() }),
      rootOf: agent => agent,
      prompt: async () => 'm',
      manager: { deliverToMember: async () => 'm', resident: new Map(), dispose: async () => {} },
    },
    logger: { warn() {} },
    effect: fn => fn(),
    on(event, fn) {
      if (event === 'agent/created') readyHandler = fn
      return () => {}
    },
  }
  installMemberSelectionRuntime(ctx, '.agent-teams')
  assert.equal(typeof readyHandler, 'function')

  const makeChild = (selectionData, descriptorRoute = {}) => {
    const events = [
      { seq: 0, type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:demo:worker', ...descriptorRoute } },
      ...(selectionData === undefined ? [] : [{ seq: 1, type: 'model/selection', data: selectionData }]),
    ]
    const selected = []
    let disposed = { preStep: 0, restrict: 0, persona: 0 }
    return {
      selected,
      disposed,
      agent: {
        id: 'member-1',
        status: 'idle',
        session: {
          id: 'member-1',
          header: { parentSession: 'captain-1', cwd: workspace, version: 4 },
          inheritedEventCount: 0,
          seq: events.length,
          snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
        },
        model: { select: value => selected.push(value) },
        ctx: {
          on: (event) => () => { if (event === 'agent/pre-step') disposed.preStep += 1 },
          effect: () => () => {},
          tools: { restrict: () => () => { disposed.restrict += 1 } },
          systemPrompt: { getSectionOrder: () => 10, section: () => () => { disposed.persona += 1 } },
        },
      },
    }
  }

  try {
    // Matching initial model/selection succeeds on identity-only descriptor.
    const good = makeChild({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
    assert.doesNotThrow(() => readyHandler({ agent: good.agent, source: 'resume' }))
    assert.deepEqual(good.selected, [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }])

    // Mismatched initial model/selection fails loud AND disposes admission listeners.
    const bad = makeChild({ provider: 'other-provider', model: 'other-model' })
    assert.throws(
      () => readyHandler({ agent: bad.agent, source: 'resume' }),
      /saved model route for member "worker" does not match its recorded initial model selection/,
    )
    assert.equal(bad.disposed.preStep, 1, 'pre-step admission listener must be disposed on initial-selection mismatch')

    // Mismatched descriptor route (0.2.2 style) also fails loud AND disposes admission listeners.
    const badDescriptor = makeChild(undefined, { agentProvider: 'other-provider', agentModel: 'other-model' })
    assert.throws(
      () => readyHandler({ agent: badDescriptor.agent, source: 'resume' }),
      /saved model route for member "worker" does not match its subagent descriptor/,
    )
    assert.equal(badDescriptor.disposed.preStep, 1, 'pre-step admission listener must be disposed on descriptor mismatch')
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('Harness 0.2.3+ unknown inherited tool errors relax built-in deny entries like unknown global tool', async () => {
  const seen = []
  await startMemberWithLenientFilter(async (filter) => {
    seen.push([...filter.deny])
    if (filter.deny.includes('subagent')) {
      throw new Error('tools.restrict() names unknown inherited tool "subagent"; known inherited tools: agent_teams_create')
    }
    return 'ok'
  }, { deny: ['agent_teams_create', 'subagent'] })
  assert.deepEqual(seen, [['agent_teams_create', 'subagent'], ['agent_teams_create']])
})
