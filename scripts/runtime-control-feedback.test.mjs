import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { PROCESS_RUNTIME_OWNER_ID, readTeam, writeTeam } from '../lib/state.js'

function fixtureSession(id, cwd) {
  const own = []
  const value = {
    id,
    header: { version: 1, createdAt: 0, cwd },
    inheritedEventCount: 0,
    seq: 0,
    snapshotEvents(from = 0, toExclusive = value.seq) { return own.slice(from, toExclusive) },
    ownEvents() { return own.slice() },
    append(event) {
      own.push({ seq: own.length, time: 0, ...event })
      value.seq = own.length
      return value
    },
  }
  return value
}

function fixtureAgent(id, cwd, status = 'idle') {
  return {
    id,
    status,
    options: { provider: 'fixture', model: 'fixture' },
    session: fixtureSession(id, cwd),
    requestHeader() { return { config: { provider: 'fixture', model: 'fixture' } } },
    steer() {},
  }
}

function fixtureTask(overrides = {}) {
  return {
    id: 't1',
    subject: 'Old work',
    status: 'completed',
    assignee: 'alice',
    dependencies: [],
    attempt: 1,
    attemptId: 'attempt-1',
    createdAt: 1,
    updatedAt: 2,
    output: 'done',
    ...overrides,
  }
}

function fixtureMember(overrides = {}) {
  return {
    id: 'member-a',
    name: 'alice',
    role: 'engineer',
    provider: 'fixture',
    model: 'fixture',
    joinedAt: 1,
    status: 'idle',
    ...overrides,
  }
}

function fixtureTeam(overrides = {}) {
  return {
    id: 'feedback-team',
    name: 'Runtime feedback',
    description: 'Runtime feedback fixture',
    captainSessionId: 'captain-1',
    createdAt: 1,
    phase: 'running',
    taskSeq: 1,
    runtimeControl: {
      status: 'running',
      revision: 4,
      epoch: 2,
      ownerId: PROCESS_RUNTIME_OWNER_ID,
      updatedAt: 2000,
    },
    members: [fixtureMember()],
    tasks: [fixtureTask()],
    ...overrides,
  }
}

async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-runtime-feedback-'))
  const stateRoot = join(workspace, '.agent-teams')
  await mkdir(join(stateRoot, 'feedback-team'), { recursive: true })
  const followups = []
  const steered = []
  const cancels = []
  const captain = fixtureAgent('captain-1', workspace)
  const alice = fixtureAgent('member-a', workspace)
  captain.steer = message => steered.push(message)
  const agents = new Map([[captain.id, captain], [alice.id, alice]])
  const tools = new Map()
  const ctx = {
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
    logger: { warn() {}, debug() {}, info() {} },
    effect(setup) {
      const cleanup = setup()
      if (typeof cleanup === 'function') cancels.push(cleanup)
      return () => {}
    },
    on() { return () => {} },
    get() { return undefined },
    tools: { register: tool => tools.set(tool.name, tool) },
    subagents: {
      registerContinuableSetup() {},
      list: () => ['spawn'],
      getProvider: () => ({
        prepareContinuable() {},
        capabilities: { persona: true, toolFilter: true },
      }),
      async followup(parent, childId, content, options) {
        followups.push({ parentId: parent.id, childId, content, options })
        return `message-${followups.length}`
      },
      async listChildren() { return [] },
      async listDescendants() { return [] },
      async drainContinuableChildren() {},
      interrupt() {},
    },
  }
  registerAgentTeamsTools(ctx, {
    stateDir: '.agent-teams',
    memberProvider: 'spawn',
    memberMaxDepth: 1,
    maxMembers: 8,
    profiles: {},
  })
  t.after(async () => {
    for (const cancel of cancels.splice(0).reverse()) {
      try { cancel() } catch {}
    }
    await rm(workspace, { recursive: true, force: true })
  })
  const tool = name => {
    const registered = tools.get(name)
    assert.ok(registered, `tool ${name} is registered`)
    return registered
  }
  const execute = (name, args) => tool(name).execute(args, {
    agent: captain,
    signal: new AbortController().signal,
  })
  return { workspace, stateRoot, captain, alice, agents, followups, steered, tool, execute }
}

function renderedText(tool, value) {
  const blocks = tool.output.render({}, value)
  return blocks.map(block => block.type === 'text' ? block.text : '').join('\n')
}

test('status text reports paused, pausing, partial, and host-restart ownership', async t => {
  const { stateRoot, tool, execute } = await fixture(t)
  const status = tool('agent_teams_status')

  // Mid-flight work left behind by a previous host process is effectively paused.
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'running',
      revision: 4,
      epoch: 2,
      ownerId: 'previous-host-process',
      updatedAt: 2000,
    },
    tasks: [fixtureTask({ status: 'in_progress', assignee: 'alice', attempt: 1, attemptId: 'attempt-1' })],
  }))
  let value = await execute('agent_teams_status', {})
  let text = renderedText(status, value)
  assert.equal(value.paused, true)
  assert.equal(value.runtime_control.status, 'paused')
  assert.equal(value.runtime_control.owner_restarted, true)
  assert.match(text, /\[paused, owner_restarted\]/u)
  assert.match(text, /Runtime state: paused=true; runtime_control\.status=paused; runtime_control\.revision=4; runtime_control\.epoch=2; runtime_control\.owner_restarted=true/u)
  assert.match(text, /Runtime control: paused \(previous runtime owner; the host process restarted\)/u)
  assert.match(text, /call agent_teams_resume with a reason to continue/u)

  // An explicit pause has no free-text reason, so the derived cause is shown.
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'paused',
      revision: 5,
      epoch: 2,
      ownerId: PROCESS_RUNTIME_OWNER_ID,
      updatedAt: 2500,
      pausedAt: 1700000000000,
    },
    tasks: [fixtureTask({ status: 'pending', assignee: 'alice', attempt: 0, attemptId: undefined })],
  }))
  value = await execute('agent_teams_status', {})
  text = renderedText(status, value)
  assert.equal(value.paused, true)
  assert.equal(value.runtime_control.status, 'paused')
  assert.equal(value.runtime_control.paused_at, 1700000000000)
  assert.equal(value.runtime_control.owner_restarted, undefined)
  assert.match(text, /\[paused\]/u)
  assert.match(text, /Runtime state: paused=true; runtime_control\.status=paused; runtime_control\.revision=5; runtime_control\.epoch=2; runtime_control\.owner_restarted=false; runtime_control\.paused_at=1700000000000/u)
  assert.match(text, /Runtime control: paused \(pause requested; paused at 2023-11-14T22:13:20\.000Z\)/u)

  // A pause still draining toward a restart marker is surfaced as "pausing".
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'pausing',
      revision: 6,
      epoch: 3,
      ownerId: PROCESS_RUNTIME_OWNER_ID,
      updatedAt: 3000,
    },
    tasks: [fixtureTask({ status: 'in_progress', assignee: 'alice', attempt: 1, attemptId: 'attempt-1' })],
  }))
  value = await execute('agent_teams_status', {})
  text = renderedText(status, value)
  assert.equal(value.paused, true)
  assert.equal(value.runtime_control.status, 'pausing')
  assert.match(text, /\[pausing\]/u)
  assert.match(text, /Runtime state: paused=true; runtime_control\.status=pausing; runtime_control\.revision=6; runtime_control\.epoch=3; runtime_control\.owner_restarted=false/u)
  assert.match(text, /Runtime control: pausing \(members are still draining\)/u)
  assert.match(text, /wait for the pause to finish, then call agent_teams_resume/u)

  // A partial resume reports its error even though bulk scheduling is suspended.
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'partial',
      revision: 7,
      epoch: 3,
      ownerId: PROCESS_RUNTIME_OWNER_ID,
      updatedAt: 3500,
      error: 'Resume partially failed for: alice',
    },
    tasks: [fixtureTask({ status: 'in_progress', assignee: 'alice', attempt: 1, attemptId: 'attempt-1' })],
  }))
  value = await execute('agent_teams_status', {})
  text = renderedText(status, value)
  assert.equal(value.paused, false)
  assert.equal(value.runtime_control.status, 'partial')
  assert.match(text, /\[partial\]/u)
  assert.match(text, /Runtime state: paused=false; runtime_control\.status=partial; runtime_control\.revision=7; runtime_control\.epoch=3; runtime_control\.owner_restarted=false; runtime_control\.error="Resume partially failed for: alice"/u)
  assert.match(text, /Runtime control: partial \(reason: Resume partially failed for: alice\)/u)

  // A settled completed team from a previous host stays running for follow-ups,
  // but the stale runtime owner is still visible and explicitly reclaimable.
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'running',
      revision: 8,
      epoch: 3,
      ownerId: 'previous-host-process',
      updatedAt: 4000,
    },
    tasks: [fixtureTask({ id: 't0', status: 'completed' })],
  }))
  value = await execute('agent_teams_status', {})
  text = renderedText(status, value)
  assert.equal(value.paused, false)
  assert.equal(value.runtime_control.status, 'running')
  assert.equal(value.runtime_control.owner_restarted, true)
  assert.match(text, /\[owner_restarted(?:, [^\]]+)*\]/u)
  assert.match(text, /Runtime state: paused=false; runtime_control\.status=running; runtime_control\.revision=8; runtime_control\.epoch=3; runtime_control\.owner_restarted=true/u)
  assert.match(text, /Runtime control: running \(previous runtime owner; the host process restarted\)/u)
  assert.match(text, /reclaim the runtime owner and continue/u)
})

test('reassigning a member task is rejected while the team is paused', async t => {
  const { stateRoot, followups, execute, captain } = await fixture(t)
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'paused',
      revision: 3,
      epoch: 1,
      ownerId: PROCESS_RUNTIME_OWNER_ID,
      updatedAt: 1000,
      pausedAt: 1000,
    },
    members: [fixtureMember(), fixtureMember({ id: 'member-b', name: 'bob' })],
    tasks: [fixtureTask({ status: 'pending', assignee: 'alice', attempt: 0, attemptId: undefined })],
  }))

  await assert.rejects(
    execute('agent_teams_reassign_task', { task_id: 't1', assignee: 'bob', reason: 'pause guard' }),
    /team "Runtime feedback" is paused; resume it before reassigning task t1 to a member/u,
  )
  assert.equal(followups.length, 0)

  const stored = await readTeam(stateRoot, 'feedback-team')
  assert.ok(stored)
  const task = stored.tasks.find(candidate => candidate.id === 't1')
  assert.ok(task)
  assert.equal(task.assignee, 'alice')
  assert.equal(task.status, 'pending')
  assert.equal(task.attempt, 0)
  assert.equal(task.attemptId, undefined)
  assert.equal(task.reassigning, undefined)
  assert.equal(stored.members.find(member => member.name === 'bob')?.status, 'idle')
  assert.equal(captain.id, 'captain-1')
})

test('resuming a completed team reclaims a stale owner and dispatches follow-up work', async t => {
  const { stateRoot, alice, followups, execute, tool } = await fixture(t)
  const status = tool('agent_teams_status')
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'running',
      revision: 8,
      epoch: 3,
      ownerId: 'previous-host-process',
      updatedAt: 4000,
    },
    tasks: [fixtureTask({ id: 't0', status: 'completed' })],
  }))

  const before = await execute('agent_teams_status', {})
  assert.equal(before.paused, false)
  assert.equal(before.runtime_control.owner_restarted, true)
  assert.match(renderedText(status, before), /reclaim the runtime owner/u)

  const resumed = await execute('agent_teams_resume', { reason: 'host restarted; continue the team' })
  assert.equal(resumed.status, 'resumed')
  assert.equal(resumed.owner_reclaimed, true)

  const reclaimed = await readTeam(stateRoot, 'feedback-team')
  assert.ok(reclaimed)
  assert.equal(reclaimed.runtimeControl.ownerId, PROCESS_RUNTIME_OWNER_ID)
  assert.ok(reclaimed.runtimeControl.revision > before.runtime_control.revision)
  assert.equal(reclaimed.runtimeControl.epoch, before.runtime_control.epoch + 1)

  const after = await execute('agent_teams_status', {})
  assert.equal(after.paused, false)
  assert.equal(after.runtime_control.owner_restarted, undefined)
  assert.equal(after.runtime_control.status, 'running')
  assert.match(renderedText(status, after), /Runtime state: paused=false; runtime_control\.status=running; runtime_control\.revision=\d+; runtime_control\.epoch=\d+; runtime_control\.owner_restarted=false/u)

  const created = await execute('agent_teams_create_task', { subject: 'Follow-up work', assignee: 'alice' })
  assert.equal(created.assignee, 'alice')
  assert.equal(followups.length, 1)
  assert.equal(followups[0].childId, 'member-a')
  assert.ok(JSON.stringify(followups[0].content).includes('Follow-up work'))

  // The host has now woken the member; the scheduler must not treat it as lost.
  alice.status = 'running'
  const dispatched = await readTeam(stateRoot, 'feedback-team')
  assert.ok(dispatched)
  const followUpTask = dispatched.tasks.find(task => task.id === created.task_id)
  assert.ok(followUpTask)
  assert.ok(followUpTask.status === 'claimed' || followUpTask.status === 'in_progress')
  assert.equal(followUpTask.assignee, 'alice')
  assert.equal(followUpTask.attempt, 1)
  assert.ok(followUpTask.attemptId)
  assert.equal(dispatched.members.find(member => member.name === 'alice')?.status, 'working')

  const afterDispatch = await execute('agent_teams_status', {})
  assert.equal(afterDispatch.paused, false)
  assert.equal(afterDispatch.runtime_control.owner_restarted, undefined)
  assert.equal(afterDispatch.runtime_control.status, 'running')
  assert.equal(followups.length, 1)
})

test('resuming a current-owner paused team does not claim stale ownership', async t => {
  const { stateRoot, execute } = await fixture(t)
  await writeTeam(stateRoot, fixtureTeam({
    runtimeControl: {
      status: 'paused',
      revision: 3,
      epoch: 1,
      ownerId: PROCESS_RUNTIME_OWNER_ID,
      updatedAt: 1000,
      pausedAt: 1000,
    },
    tasks: [fixtureTask({ id: 't0', status: 'completed' })],
  }))

  const resumed = await execute('agent_teams_resume', { reason: 'continue' })
  assert.equal(resumed.status, 'resumed')
  assert.equal(resumed.owner_reclaimed, false)
  const stored = await readTeam(stateRoot, 'feedback-team')
  assert.ok(stored)
  assert.equal(stored.runtimeControl.ownerId, PROCESS_RUNTIME_OWNER_ID)
})
