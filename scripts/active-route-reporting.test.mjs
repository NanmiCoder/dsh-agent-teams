// Honest active route reporting regression (bugfix slice from PR #351):
// After fallback activates (`fallbackActive: true`, `activeProvider`,
// `activeModel`), `agent_teams_status`, `agent_teams_create`, and
// `assembleTeamSnapshot` / `memberModelRoute` must report the active fallback
// route instead of the stale spawn-time primary route and primary effort.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountToolStack } from './test-native-root.mjs'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { effectiveMemberRoute } from '../lib/members.js'
import { assembleTeamSnapshot, memberModelRoute } from '../lib/snapshot.js'
import { readTeam, writeTeam } from '../lib/state.js'

const requireTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href)

const noop = () => {}

async function mountFixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-active-route-'))
  const host = new Context()
  // DSH 0.4.0-rc.1: ToolRuntime has no `mode` config and loads only above a
  // `sessionProjections` provider; mountToolStack supplies the minimal chain
  // and selects the root registry `ctx.tools.setRoot()` now requires.
  await mountToolStack(host)
  const definitions = []
  const agents = []
  const pluginCtx = {
    on: () => noop,
    effect: setup => setup(),
    logger: { warn: noop, debug: noop },
    tools: { register: definition => definitions.push(definition) },
    agents: { get: id => agents.find(agent => agent.id === id) },
    llm: { async resolveCallConfig(config) { return config }, async listModels() { return [] } },
    subagents: { followup: async () => {}, registerContinuableSetup: () => noop },
  }
  registerAgentTeamsTools(pluginCtx, {
    stateDir: '.agent-teams',
    memberProvider: 'spawn',
    memberMaxDepth: 0,
    maxMembers: 8,
  })
  let owned
  const business = host.plugin({
    inject: ['tools'],
    apply(ctx) {
      owned = ctx
      for (const definition of definitions) ctx.tools.register(definition)
      ctx.provide('agents', { list: () => agents })
    },
  })
  await business.await()
  let seq = 0
  const createAgent = (id, status = 'idle') => {
    const events = []
    const agent = {
      id,
      status,
      options: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'high' },
      session: {
        id,
        header: { cwd: workspace, seedLength: 0 },
        events,
        inheritedEventCount: 0,
        get seq() { return events.length },
        snapshotEvents: () => events.slice(),
        eventAt: index => events[index],
        requestHeader: () => ({ config: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'high' } }),
        append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event },
      },
    }
    const scope = createScope(owned, agent)
    agent.ctx = scope.ctx
    agents.push(agent)
    return agent
  }
  // DSH 0.4.0-rc.1: `tools.execute` takes a batch of `ToolCallBlock`s and
  // returns per-call results; unwrap the single call's execution result.
  const executeTool = async (agent, name, args) => (await host.tools.execute({
    calls: [{ type: 'tool-call', id: `route-${name}-${++seq}`, name, arguments: JSON.stringify(args) }],
    agent,
    signal: new AbortController().signal,
  })).results[0].result
  const stateRoot = join(workspace, '.agent-teams')
  return {
    workspace,
    stateRoot,
    pluginCtx,
    createAgent,
    executeTool,
    dispose: () => rm(workspace, { recursive: true, force: true }),
  }
}

test('effectiveMemberRoute and memberModelRoute honor active fallback route and drop stale primary effort', () => {
  const primary = {
    provider: 'primary-provider',
    model: 'primary-model',
    reasoningEffort: 'high',
  }
  assert.deepEqual(effectiveMemberRoute(primary), {
    provider: 'primary-provider',
    model: 'primary-model',
    reasoningEffort: 'high',
  })
  assert.equal(memberModelRoute(primary), 'primary-provider/primary-model')

  const switched = {
    ...primary,
    activeProvider: 'backup-provider',
    activeModel: 'backup-model',
    fallbackActive: true,
  }
  assert.deepEqual(effectiveMemberRoute(switched), {
    provider: 'backup-provider',
    model: 'backup-model',
  })
  assert.equal(memberModelRoute(switched), 'backup-provider/backup-model')

  const unchangedActive = {
    ...primary,
    activeProvider: 'primary-provider',
    activeModel: 'primary-model',
    fallbackActive: false,
  }
  assert.deepEqual(effectiveMemberRoute(unchangedActive), {
    provider: 'primary-provider',
    model: 'primary-model',
    reasoningEffort: 'high',
  })
})

test('agent_teams_status and assembleTeamSnapshot report the active fallback route accurately', async () => {
  const fixture = await mountFixture()
  try {
    const captain = fixture.createAgent('captain-route-1')
    const worker = fixture.createAgent('member-route-1', 'running')
    const peer = fixture.createAgent('member-route-2', 'idle')

    const created = await fixture.executeTool(captain, 'agent_teams_create', {
      name: 'Fallback Route Team',
      approval: 'required',
      plan: {
        members: [
          { name: 'worker', role: 'engineer' },
          { name: 'peer', role: 'reviewer' },
        ],
        tasks: [
          { id: 'impl', subject: 'Implement fix', assignee: 'worker' },
          { id: 'rev', subject: 'Review fix', assignee: 'peer', dependencies: ['impl'] },
        ],
      },
    })
    assert.equal(created.isError, false, JSON.stringify(created))
    assert.equal(created.value.members[0].provider, 'primary-provider')
    assert.equal(created.value.members[0].model, 'primary-model')
    assert.equal(created.value.members[0].reasoning_effort, 'high')

    const team = await readTeam(fixture.stateRoot, created.value.team_id)
    team.phase = 'running'
    delete team.planReviewState
    team.members[0].id = worker.id
    team.members[0].status = 'working'
    team.members[0].activeProvider = 'backup-provider'
    team.members[0].activeModel = 'backup-model'
    team.members[0].fallbackActive = true
    team.members[1].id = peer.id
    team.members[1].status = 'idle'
    team.tasks[0].status = 'in_progress'
    team.tasks[0].attempt = 1
    team.tasks[0].attemptId = 'attempt-1'
    await writeTeam(fixture.stateRoot, team)

    // 1. agent_teams_status structured payload + rendered text
    const status = await fixture.executeTool(captain, 'agent_teams_status', {})
    assert.equal(status.isError, false, JSON.stringify(status))
    const statusWorker = status.value.members.find(m => m.name === 'worker')
    const statusPeer = status.value.members.find(m => m.name === 'peer')
    assert.equal(statusWorker.provider, 'backup-provider')
    assert.equal(statusWorker.model, 'backup-model')
    assert.equal(statusWorker.reasoning_effort, '')
    assert.equal(statusPeer.provider, 'primary-provider')
    assert.equal(statusPeer.model, 'primary-model')
    assert.equal(statusPeer.reasoning_effort, 'high')

    const renderedText = (status.content ?? []).map(block => block.text ?? '').join('\n')
    assert.match(renderedText, /worker \[engineer\] working\/running · backup-provider\/backup-model(?:\s|$)/)
    assert.doesNotMatch(renderedText, /worker.*primary-provider\/primary-model/)
    assert.doesNotMatch(renderedText, /worker.*reasoning high/)

    // 2. assembleTeamSnapshot JSON (members + tasks[].model)
    const snapshot = await assembleTeamSnapshot(
      fixture.pluginCtx,
      fixture.stateRoot,
      fixture.workspace,
      await readTeam(fixture.stateRoot, team.id),
    )
    const snapWorker = snapshot.members.find(m => m.name === 'worker')
    const snapPeer = snapshot.members.find(m => m.name === 'peer')
    assert.equal(snapWorker.provider, 'backup-provider')
    assert.equal(snapWorker.model, 'backup-model')
    assert.equal(snapWorker.reasoningEffort, '')
    assert.equal(snapPeer.provider, 'primary-provider')
    assert.equal(snapPeer.model, 'primary-model')
    assert.equal(snapPeer.reasoningEffort, 'high')

    const snapWorkerTask = snapshot.tasks.find(t => t.assignee === 'worker')
    const snapPeerTask = snapshot.tasks.find(t => t.assignee === 'peer')
    assert.equal(snapWorkerTask.model, 'backup-provider/backup-model')
    assert.equal(snapPeerTask.model, 'primary-provider/primary-model')

    // 3. agent_teams_edit_plan roster summary on a running team also reflects active fallback route
    const edited = await fixture.executeTool(captain, 'agent_teams_edit_plan', {
      operations: [{ action: 'update_task', task_id: team.tasks[1].id, subject: 'Review fix thoroughly', assignee: 'peer', dependencies: [team.tasks[0].id] }],
    })
    assert.equal(edited.isError, false, JSON.stringify(edited))
    const editedWorkerLine = edited.value.roster.find(line => line.startsWith('worker '))
    const editedPeerLine = edited.value.roster.find(line => line.startsWith('peer '))
    assert.match(editedWorkerLine, /backup-provider\/backup-model/)
    assert.doesNotMatch(editedWorkerLine, /primary-provider\/primary-model/)
    assert.match(editedPeerLine, /primary-provider\/primary-model/)
  } finally {
    await fixture.dispose()
  }
})
