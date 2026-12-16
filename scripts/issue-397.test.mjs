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
import {
  leadIdentityOf,
  leadIdentityOfAsync,
  nearestLiveLead,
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
