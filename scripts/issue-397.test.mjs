/**
 * Regression for #397: DS Bot switches to a new part by opening a fresh root
 * session and delivering its handoff package as a host-stamped user message.
 * That durable `handoffFrom` marker must continue the previous part's lead
 * lineage, including across archived intermediate parts, while members and
 * non-top-level sessions still never inherit lead identity.
 *
 * Sessions and persistence are minimal fakes over the real exported lineage
 * API. The real host acceptance evidence remains the recorded compatibility
 * matrix and a live DS Bot part switch.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeTeam } from '../lib/state.js'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { installMemberSelectionRuntime } from '../lib/members.js'
import {
  leadIdentityOf,
  leadIdentityOfAsync,
  nearestLiveLead,
  sessionContinuesPart,
  sessionLeadsTeam,
  sessionLeadsTeamAsync,
  teamLeadMatch,
} from '../lib/lineage.js'

const MEMBER = 'member-session'

function team(captainSessionId) {
  return { captainSessionId, members: [{ id: MEMBER, status: 'working' }] }
}

function plainUser(text = 'continue') {
  return {
    type: 'user/message',
    data: { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text }] } },
  }
}

function handoff(from, { explicit = true, viaMessage = false } = {}) {
  const source = { ...(explicit ? { handoff: true } : {}), handoffFrom: from }
  return {
    type: 'user/message',
    data: viaMessage ? { message: { source } } : { source },
  }
}

/** One fake session with a mutable own-event log and ranged snapshot reads. */
function session(id, { parentSession, origin, delegationDepth, events = [], inheritedEventCount = 0, isSeeded = false } = {}) {
  const own = []
  const header = { version: 1, createdAt: 0, isSeeded }
  if (parentSession !== undefined) header.parentSession = parentSession
  if (origin !== undefined) header.origin = origin
  if (delegationDepth !== undefined) header.delegationDepth = delegationDepth
  const value = {
    id,
    header,
    inheritedEventCount,
    seq: inheritedEventCount,
    snapshotEvents(from = 0, toExclusive = value.seq) {
      return own.slice(Math.max(0, from - inheritedEventCount), Math.max(0, toExclusive - inheritedEventCount))
    },
    ownEvents() {
      return own.slice()
    },
    append(event) {
      own.push({ seq: inheritedEventCount + own.length, time: 0, ...event })
      value.seq = inheritedEventCount + own.length
      return value
    },
  }
  for (const event of events) value.append(event)
  return value
}

/** A stored-session service with read-handle open/close tracking. */
function storedSessions(sessions) {
  const byId = new Map(sessions.map(item => [item.id, item]))
  const opened = []
  const closed = []
  return {
    opened,
    closed,
    service: {
      stat: async id => {
        const stored = byId.get(id)
        return stored === undefined ? undefined : { header: stored.header }
      },
      open: async (id, access) => {
        assert.equal(access, 'read')
        const stored = byId.get(id)
        if (stored === undefined) throw new Error(`stored session ${id} is missing`)
        opened.push(id)
        return {
          inheritedEventCount: stored.inheritedEventCount,
          read: async (offset = 0, length = Number.POSITIVE_INFINITY) => ({
            eventState: 'owned',
            events: stored.snapshotEvents(offset, offset + length),
          }),
          close: async () => {
            closed.push(id)
          },
        }
      },
    },
  }
}

/** Plugin-context shape read by the lineage resolver, plus its stored sessions. */
function context({ live = [], stored = [] } = {}) {
  const persisted = storedSessions(stored)
  const agents = new Map(live.map(item => [item.id, { id: item.id, session: item }]))
  return {
    persisted,
    ctx: {
      agents: {
        get: id => agents.get(id),
        list: () => [...agents.values()],
      },
      get: name => name === 'sessionPersistence' ? persisted.service : undefined,
    },
  }
}

/** Minimal tool context whose live member is rooted in a chosen captain tree. */
function treeContext({ workspace, partSession, memberId, memberRootForPart }) {
  const disposed = []
  const cancels = []
  const tools = new Map()
  const part = {
    id: partSession.id,
    status: 'idle',
    options: { provider: 'fixture', model: 'fixture' },
    session: partSession,
    requestHeader() { return { config: { provider: 'fixture', model: 'fixture' } } },
  }
  const member = { id: memberId, status: 'idle', session: session(memberId) }
  const memberRoot = memberRootForPart(part)
  const ctx = {
    agents: {
      get: id => id === part.id ? part : id === member.id ? member : undefined,
      list: () => [part, member],
    },
    logger: { warn() {}, debug() {} },
    effect(setup) {
      const cleanup = setup()
      if (typeof cleanup === 'function') cancels.push(cleanup)
      return () => {}
    },
    on() { return () => {} },
    get() { return undefined },
    tools: { register: tool => tools.set(tool.name, tool) },
    subagents: {
      rootOf: agent => agent === part ? part : agent,
      prompt: () => {},
      manager: {
        resident: new Map([[memberId, { childId: memberId, root: memberRoot, ancestors: [part.id] }]]),
        deliverToMember: async () => 'message',
        dispose: async activation => { disposed.push(activation.childId) },
      },
      registerContinuableSetup() {},
      list: () => ['spawn'],
      getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
      async listChildren() { return [] },
      async listDescendants() { return [] },
      async drainContinuableChildren() {},
      async followup() {},
      interrupt() {},
    },
  }
  return { ctx, tools, part, disposed, cancels }
}

test('#397: a fresh DS Bot part inherits lead through its handoff marker', async () => {
  const captainId = 'single-captain'
  const partId = 'single-part-2'
  const captain = session(captainId, { events: [plainUser('team setup')] })
  const part = session(partId, { events: [handoff(captainId), plainUser('continue')] })
  const { ctx } = context({ live: [captain, part] })

  const durable = await leadIdentityOfAsync(ctx, part)
  assert.deepEqual(durable, { sessionId: partId, ancestry: [captainId], inheritsLead: true })
  assert.equal(teamLeadMatch(team(captainId), durable), true)
  assert.equal(await sessionLeadsTeamAsync(ctx, team(captainId), partId), true)

  const sync = leadIdentityOf(ctx, part)
  assert.deepEqual(sync.ancestry, [captainId])
  assert.equal(teamLeadMatch(team(captainId), sync), true)
  assert.equal(sessionLeadsTeam(ctx, team(captainId), partId), true)
})

test('#397: lineage crosses multiple part switches through archived sessions', async () => {
  const captainId = 'multi-captain'
  const part2Id = 'multi-part-2'
  const part3Id = 'multi-part-3'
  const captain = session(captainId, { events: [plainUser('team setup')] })
  const part2 = session(part2Id, { events: [handoff(captainId), plainUser('continue')] })
  const part3 = session(part3Id, { events: [handoff(part2Id), plainUser('continue')] })
  const { ctx, persisted } = context({ live: [part3], stored: [captain, part2] })

  const durable = await leadIdentityOfAsync(ctx, part3)
  assert.deepEqual(durable.ancestry, [part2Id, captainId])
  assert.equal(durable.inheritsLead, true)
  assert.deepEqual(persisted.opened, [part2Id, captainId])
  assert.deepEqual(persisted.closed, [part2Id, captainId])

  assert.equal(await sessionLeadsTeamAsync(ctx, team(captainId), part3Id), true)
  assert.equal(persisted.opened.length, persisted.closed.length)

  // The resolved chain is reused by synchronous prompt/report paths, so a live
  // new part receives captain-directed reports while the recorded captain is cold.
  assert.equal(sessionLeadsTeam(ctx, team(captainId), part3Id), true)
  assert.equal(nearestLiveLead(ctx, team(captainId)), ctx.agents.get(part3Id))
})

test('#397: the handoff marker is also read from the message-source alias', async () => {
  const captainId = 'alias-captain'
  const partId = 'alias-part-2'
  const captain = session(captainId)
  const part = session(partId, { events: [handoff(captainId, { viaMessage: true })] })
  const { ctx } = context({ live: [captain, part] })

  const identity = await leadIdentityOfAsync(ctx, part)
  assert.deepEqual(identity.ancestry, [captainId])
  assert.equal(teamLeadMatch(team(captainId), identity), true)
})

test('#397: a handoffFrom without the explicit handoff flag is not lineage', async () => {
  const captainId = 'implicit-captain'
  const partId = 'implicit-part-2'
  const emptyFromId = 'empty-from-part-2'
  const captain = session(captainId)
  const implicit = session(partId, { events: [handoff(captainId, { explicit: false })] })
  const emptyFrom = session(emptyFromId, {
    events: [{ type: 'user/message', data: { source: { handoff: true, handoffFrom: '' } } }],
  })
  const { ctx } = context({ live: [captain, implicit, emptyFrom] })

  const implicitIdentity = await leadIdentityOfAsync(ctx, implicit)
  assert.deepEqual(implicitIdentity.ancestry, [])
  assert.equal(teamLeadMatch(team(captainId), implicitIdentity), false)

  const emptyFromIdentity = await leadIdentityOfAsync(ctx, emptyFrom)
  assert.deepEqual(emptyFromIdentity.ancestry, [])
})

test('#397: a subagent carrying a handoff marker never inherits lead', async () => {
  const captainId = 'member-captain'
  const captain = session(captainId)
  const member = session(MEMBER, {
    origin: 'subagent',
    delegationDepth: 1,
    events: [handoff(captainId)],
  })
  const { ctx } = context({ live: [captain, member] })

  const identity = await leadIdentityOfAsync(ctx, member)
  assert.deepEqual(identity.ancestry, [])
  assert.equal(identity.inheritsLead, false)
  assert.equal(teamLeadMatch(team(captainId), identity), false)
})

test('#397: a recorded parentSession stays authoritative over a handoff marker', async () => {
  const captainId = 'parent-captain'
  const forkId = 'parent-fork-of-member'
  const captain = session(captainId)
  const fork = session(forkId, { parentSession: MEMBER, events: [handoff(captainId)] })
  const { ctx } = context({ live: [captain, fork] })

  const identity = await leadIdentityOfAsync(ctx, fork)
  assert.deepEqual(identity.ancestry, [MEMBER])
  assert.equal(teamLeadMatch(team(captainId), identity), false)
})

test('#397: only the part-head handoff is considered', async () => {
  const captainId = 'head-captain'
  const partId = 'head-part-2'
  const captain = session(captainId)
  const part = session(partId, { events: [...Array(256).fill(plainUser()), handoff(captainId)] })
  const { ctx } = context({ live: [captain, part] })

  const identity = await leadIdentityOfAsync(ctx, part)
  assert.deepEqual(identity.ancestry, [])
})

test('#397: the sync path re-probes after an early empty resolution', async () => {
  const captainId = 'late-captain'
  const partId = 'late-part-2'
  const captain = session(captainId)
  const part = session(partId)
  const { ctx } = context({ live: [captain, part] })

  // A capability or settlement path may resolve the fresh part before DS Bot
  // commits the handoff message. That negative cache must not outlive the marker.
  const early = await leadIdentityOfAsync(ctx, part)
  assert.deepEqual(early.ancestry, [])

  part.append(handoff(captainId))
  const sync = leadIdentityOf(ctx, part)
  assert.deepEqual(sync.ancestry, [captainId])
  assert.equal(teamLeadMatch(team(captainId), sync), true)
  assert.equal(sessionLeadsTeam(ctx, team(captainId), partId), true)
})

test('#397: only a top-level DS Bot handoff root is a continuing part', () => {
  assert.equal(sessionContinuesPart(session('part', { events: [handoff('captain')] })), true)
  assert.equal(sessionContinuesPart(session('plain', { events: [plainUser()] })), false)
  // A normal fork records parentSession; its parent remains authoritative.
  assert.equal(sessionContinuesPart(session('fork', { parentSession: 'part', events: [handoff('captain')] })), false)
  // A subagent child never acts as the team's continuing owner.
  assert.equal(sessionContinuesPart(session('member', { origin: 'subagent', delegationDepth: 1, events: [handoff('captain')] })), false)
  // The bounded head probe and explicit handoff flag still apply.
  assert.equal(sessionContinuesPart(session('late', { events: [...Array(256).fill(plainUser()), handoff('captain')] })), false)
  assert.equal(sessionContinuesPart(session('implicit', { events: [handoff('captain', { explicit: false })] })), false)
})

test('#397: status is readable from a continuing part after the previous part is archived', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-397-'))
  const stateRoot = join(workspace, '.agent-teams')
  const cancels = []
  try {
    await mkdir(join(stateRoot, 'part-team'), { recursive: true })
    await writeTeam(stateRoot, {
      id: 'part-team', name: 'Part team', description: 'Issue 397 read path',
      captainSessionId: 'session-part-1', createdAt: 1, taskSeq: 0,
      members: [], tasks: [], phase: 'running',
    })
    const partSession = session('session-part-2', { events: [handoff('session-part-1')] })
    partSession.header.cwd = workspace
    const part = {
      id: partSession.id, status: 'idle',
      options: { provider: 'fixture', model: 'fixture' },
      session: partSession,
      requestHeader() { return { config: { provider: 'fixture', model: 'fixture' } } },
    }
    const tools = new Map()
    const ctx = {
      // The archived previous part is deliberately absent and cannot resume.
      agents: { get: id => id === part.id ? part : undefined, list: () => [part] },
      logger: { warn() { throw new Error('status unexpectedly warned') }, debug() {} },
      effect(setup) {
        const cleanup = setup()
        if (typeof cleanup === 'function') cancels.push(cleanup)
        return () => {}
      },
      on() { return () => {} },
      get() { return undefined },
      tools: { register: tool => tools.set(tool.name, tool) },
      subagents: {
        registerContinuableSetup() {}, list: () => ['spawn'],
        getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
        async listChildren() { return [] }, async listDescendants() { return [] },
        async drainContinuableChildren() {}, async followup() {}, interrupt() {},
      },
    }
    registerAgentTeamsTools(ctx, {
      stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 1, maxMembers: 8, profiles: {},
    })
    const status = await tools.get('agent_teams_status').execute({}, {
      agent: part, signal: new AbortController().signal,
    })
    assert.equal(status.team_id, 'part-team')
    assert.equal(status.viewer, 'captain')
  } finally {
    for (const cleanup of cancels) await cleanup()
    await rm(workspace, { recursive: true, force: true })
  }
})

async function removeMemberFromContinuingPart(memberRootForPart) {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-issue397-remove-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    await mkdir(join(stateRoot, 'part-team'), { recursive: true })
    await writeTeam(stateRoot, {
      id: 'part-team', name: 'Part team', description: 'Issue 397 member removal',
      captainSessionId: 'session-part-1', createdAt: 1, taskSeq: 0,
      members: [{
        id: 'session-member', name: 'worker', role: 'engineer',
        provider: 'fixture', model: 'fixture', joinedAt: 0, status: 'idle',
      }],
      tasks: [], phase: 'running',
    })
    const partSession = session('session-part-2', { events: [handoff('session-part-1')] })
    partSession.header.cwd = workspace
    const { ctx, tools, part, disposed, cancels } = treeContext({
      workspace, partSession, memberId: 'session-member', memberRootForPart,
    })
    registerAgentTeamsTools(ctx, {
      stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 1, maxMembers: 8, profiles: {},
    })
    try {
      const value = await tools.get('agent_teams_remove_member').execute({ name: 'worker' }, {
        agent: part, signal: new AbortController().signal,
      })
      return { value, disposed }
    } finally {
      for (const cleanup of cancels) await cleanup()
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

test('a continuing part removes a member rooted in its own subagent tree', async () => {
  const { value, disposed } = await removeMemberFromContinuingPart(part => part)
  assert.equal(value.status, 'removed')
  assert.deepEqual(disposed, ['session-member'])
})

test('a continuing part refuses to remove a member rooted in the archived part tree', async () => {
  await assert.rejects(
    removeMemberFromContinuingPart(() => ({ id: 'session-part-1' })),
    /under another captain tree/,
  )
})

test('a member spawned by a continuing part passes member admission', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-397-member-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    await mkdir(join(stateRoot, 'part-team'), { recursive: true })
    await writeTeam(stateRoot, {
      id: 'part-team', name: 'Part team', description: 'Issue 397 member admission',
      captainSessionId: 'session-part-1', createdAt: 1, taskSeq: 0,
      members: [{
        id: 'session-member', name: 'worker', role: 'engineer',
        provider: 'fixture', model: 'fixture', joinedAt: 0, status: 'idle',
        runtimeSetup: { persona: 'worker persona', toolFilter: { deny: ['agent_teams_create'] } },
      }],
      tasks: [], phase: 'running',
    })
    const partSession = session('session-part-2', { events: [handoff('session-part-1')] })
    partSession.header.cwd = workspace
    const parent = { id: partSession.id, session: partSession }
    let registerSetup
    const ctx = {
      agents: {
        get: id => id === parent.id ? parent : undefined,
        list: () => [parent],
      },
      logger: { warn() {}, debug() {} },
      effect(setup) {
        const cleanup = setup()
        return () => { if (typeof cleanup === 'function') cleanup() }
      },
      on() { return () => {} },
      get() { return undefined },
      subagents: {
        registerContinuableSetup(setup) { registerSetup = setup },
      },
    }
    installMemberSelectionRuntime(ctx, '.agent-teams')
    assert.equal(typeof registerSetup, 'function')

    const descriptor = {
      type: 'subagent/descriptor',
      data: {
        version: 3, mode: 'continuable', provider: 'spawn',
        label: 'agent-teams:part-team:worker',
        agentProvider: 'fixture', agentModel: 'fixture',
      },
    }
    const listeners = new Map()
    const child = {
      id: 'session-member',
      status: 'idle',
      whenIdle: async () => {},
      options: { provider: 'fixture', model: 'fixture' },
      session: {
        header: { cwd: workspace, parentSession: partSession.id, version: 4 },
        inheritedEventCount: 0,
        ownEvents: () => [descriptor],
        snapshotEvents: () => [descriptor],
      },
    }
    const childCtx = {
      agent: child,
      listeners,
      on(event, handler) {
        const set = listeners.get(event) ?? new Set()
        listeners.set(event, set)
        set.add(handler)
        return () => set.delete(handler)
      },
      effect(setup) {
        const cleanup = setup()
        return () => { if (typeof cleanup === 'function') cleanup() }
      },
      logger: { warn() {}, debug() {} },
    }
    registerSetup(childCtx)

    const preStep = [...listeners.get('agent/pre-step') ?? []][0]
    assert.equal(typeof preStep, 'function')
    const decision = await preStep({ agent: child }, async () => ({ kind: 'enter', messages: [] }))
    assert.deepEqual(decision, { kind: 'enter', messages: [] })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
