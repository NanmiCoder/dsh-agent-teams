import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { apply as installAgentTeams } from '../lib/index.js'
import { createTeamDir, readTeam } from '../lib/state.js'

function pluginHost(workspaceRegistry) {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('systemPrompt', { section: () => () => {}, getSectionOrder: () => 0 })
  ctx.provide('agents', { get: () => undefined, list: () => [] })
  ctx.provide('llm', {
    listProviders: () => [],
    listModels: async () => [],
    resolveCallConfig: async (config) => config,
  })
  ctx.provide('subagents', {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    list: () => ['spawn'],
    registerContinuableSetup: () => () => {},
    followup: async () => 'message-id',
    drainContinuableChildren: async () => {},
  })
  ctx.provide('workspaceRegistry', workspaceRegistry)
  ctx.provide('connection', { requestRejection: () => undefined })
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  return { ctx, routes }
}

async function startHost(ctx, routes) {
  const server = createServer((req, res) => {
    const route = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })
  installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await ctx.fiber.dispose()
      server.closeAllConnections()
      if (server.listening) await new Promise(resolve => server.close(resolve))
    },
  }
}

function team(teamId, captainSessionId) {
  return {
    id: teamId,
    name: teamId,
    captainSessionId,
    createdAt: 1000,
    phase: 'running',
    taskSeq: 1,
    members: [],
    tasks: [
      { id: 't1', subject: 'Live task', status: 'in_progress', assignee: 'worker', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt: 1000, updatedAt: 1000 },
    ],
  }
}

test('DSH 0.4 workspaces resolve team state through their environment directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-teams-workspace-environment-'))
  const main = join(root, 'main')
  const extra = join(root, 'extra')
  await mkdir(main, { recursive: true })
  await mkdir(extra, { recursive: true })
  const stateRoot = join(extra, '.agent-teams')
  await createTeamDir(stateRoot, team('modern-team', 'cap-modern'))

  const workspace = {
    id: 'workspace-modern',
    title: 'Modern workspace',
    defaultEnvironmentId: 'environment-modern',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessionIds: [],
    getSessionHeaders: () => [],
  }
  const environment = {
    id: 'environment-modern',
    resources: [
      { kind: 'dir', path: main },
      { kind: 'dir', path: extra },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const workspaceRegistry = {
    list: () => [workspace],
    environments: {
      get: id => id === environment.id ? environment : undefined,
      require: id => {
        if (id !== environment.id) throw new Error(`missing environment ${id}`)
        return environment
      },
      mainDirectory: id => {
        if (id !== environment.id) throw new Error(`missing environment ${id}`)
        return main
      },
    },
  }
  const { ctx, routes } = pluginHost(workspaceRegistry)
  const host = await startHost(ctx, routes)
  try {
    const state = await fetch(`${host.base}/plugins/dsh-agent-teams/state?session=cap-modern&summary=1`)
    assert.equal(state.status, 200)
    const payload = await state.json()
    assert.deepEqual(payload.teams.map(item => [item.teamId, item.workspace]), [['modern-team', 'Modern workspace']])

    const pause = await fetch(`${host.base}/plugins/dsh-agent-teams/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'cap-modern', teamId: 'modern-team' }),
    })
    assert.equal(pause.status, 200)
    assert.equal((await pause.json()).status, 'paused')
    const paused = await readTeam(stateRoot, 'modern-team')
    assert.equal(paused.runtimeControl.status, 'paused')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('mainDirectory-only environments, session cwd roots and duplicate roots resolve once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-teams-workspace-fallbacks-'))
  const main = join(root, 'main')
  const cwd = join(root, 'cwd')
  await mkdir(main, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await createTeamDir(join(main, '.agent-teams'), team('main-team', 'cap-main'))
  await createTeamDir(join(cwd, '.agent-teams'), team('cwd-team', 'cap-cwd'))

  const workspaceRegistry = {
    list: () => [
      {
        id: 'workspace-main', title: 'Main directory workspace',
        defaultEnvironmentId: 'environment-main',
        getSessionHeaders: () => [],
      },
      {
        id: 'workspace-cwd', title: 'Session cwd workspace',
        defaultEnvironmentId: 'environment-missing',
        getSessionHeaders: () => [{ cwd: main }, { cwd }],
      },
    ],
    environments: {
      // No `get`/`require`: only mainDirectory is available.
      mainDirectory: id => id === 'environment-main' ? main : undefined,
    },
  }
  const { ctx, routes } = pluginHost(workspaceRegistry)
  const host = await startHost(ctx, routes)
  try {
    const state = await fetch(`${host.base}/plugins/dsh-agent-teams/state?summary=1`)
    assert.equal(state.status, 200)
    const payload = await state.json()
    const rows = payload.teams.map(item => [item.teamId, item.workspace])
    // main/.agent-teams is reached both from workspace-main's mainDirectory and
    // from workspace-cwd's session cwd: the shared root is scanned once, under
    // the first workspace that named it. workspace-cwd still contributes its
    // own session cwd root.
    assert.deepEqual(rows, [
      ['main-team', 'Main directory workspace'],
      ['cwd-team', 'Session cwd workspace'],
    ])
    assert.equal(rows.filter(([teamId]) => teamId === 'main-team').length, 1)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('an unresolvable workspace is skipped without failing the state route', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-teams-workspace-broken-'))
  const main = join(root, 'main')
  await mkdir(main, { recursive: true })
  await createTeamDir(join(main, '.agent-teams'), team('healthy-team', 'cap-healthy'))

  const workspaceRegistry = {
    list: () => [
      {
        id: 'workspace-broken', title: 'Broken workspace',
        defaultEnvironmentId: 'environment-broken',
        // No legacy path, no usable environment and no session directories.
        getSessionHeaders: () => [],
      },
      {
        id: 'workspace-healthy', title: 'Healthy workspace',
        defaultEnvironmentId: 'environment-healthy',
        getSessionHeaders: () => [],
      },
    ],
    environments: {
      get: () => undefined,
      mainDirectory: id => {
        if (id === 'environment-broken') throw new Error('environment is unavailable')
        if (id === 'environment-healthy') return main
        return undefined
      },
    },
  }
  const { ctx, routes } = pluginHost(workspaceRegistry)
  const host = await startHost(ctx, routes)
  try {
    const state = await fetch(`${host.base}/plugins/dsh-agent-teams/state?summary=1`)
    assert.equal(state.status, 200)
    const payload = await state.json()
    assert.deepEqual(payload.teams.map(item => [item.teamId, item.workspace]), [['healthy-team', 'Healthy workspace']])
    // The healthy workspace remains addressable by the cold-captain control routes.
    const pause = await fetch(`${host.base}/plugins/dsh-agent-teams/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'cap-healthy', teamId: 'healthy-team' }),
    })
    assert.equal(pause.status, 200)
    assert.equal((await pause.json()).status, 'paused')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('legacy workspace.path remains supported for older hosts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-teams-workspace-legacy-'))
  const stateRoot = join(root, '.agent-teams')
  await createTeamDir(stateRoot, team('legacy-team', 'cap-legacy'))
  const workspaceRegistry = {
    list: () => [{ id: 'workspace-legacy', title: 'Legacy workspace', path: root }],
  }
  const { ctx, routes } = pluginHost(workspaceRegistry)
  const host = await startHost(ctx, routes)
  try {
    const state = await fetch(`${host.base}/plugins/dsh-agent-teams/state?session=cap-legacy&summary=1`)
    assert.equal(state.status, 200)
    const payload = await state.json()
    assert.deepEqual(payload.teams.map(item => [item.teamId, item.workspace]), [['legacy-team', 'Legacy workspace']])
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
