import { findOwnSessionEvent } from "./harness-compat.js";
/** Maximum lineage depth resolved for one identity (cycle- and length-bounded). */
export const LINEAGE_MAX_DEPTH = 32;
/**
 * Child-owned events inspected for a DS Bot handoff at the head of a part log.
 * The host queues the handoff package before the part's first model turn, so the
 * marker sits at the start of its own history; the bound keeps prompt assembly
 * cheap for long transcripts.
 */
const HANDOFF_PROBE_EVENTS = 256;
/**
 * Official optional service access. `ctx.get` is the reflection accessor for a
 * service a plugin does not declare in `inject`; a missing service yields
 * `undefined` instead of a contract error, and a getter that still refuses is
 * contained here.
 */
function optionalService(ctx, name) {
    const get = ctx.get;
    if (typeof get !== 'function')
        return undefined;
    try {
        return get.call(ctx, name);
    }
    catch {
        return undefined;
    }
}
/** Ancestry this process already resolved for one session. */
const ancestryCache = new Map();
/** The live session for one id: resident agent first, then the live session store. */
export function liveSession(ctx, id) {
    const branded = id;
    const agent = ctx.agents.get(branded);
    if (agent !== undefined)
        return agent.session;
    return optionalService(ctx, 'sessions')?.get?.(branded);
}
/** Whether one durable header belongs to a top-level conversation. */
function isTopLevelHeader(header) {
    return header.origin !== 'subagent' && (header.delegationDepth ?? 0) === 0;
}
/** Whether one session is a top-level conversation rather than a subagent child. */
export function isTopLevelSession(session) {
    return isTopLevelHeader(session.header);
}
/** The durable handoff predecessor stamped on one DS Bot part user message. */
function handoffFromEvent(event) {
    if (event.type !== 'user/message')
        return undefined;
    const data = event.data;
    const source = data?.source ?? data?.message?.source;
    if (source === null || typeof source !== 'object')
        return undefined;
    const handoff = source;
    if (handoff.handoff !== true)
        return undefined;
    return typeof handoff.handoffFrom === 'string' && handoff.handoffFrom !== '' ? handoff.handoffFrom : undefined;
}
/**
 * Immediate predecessor named by a session's own durable identity. A recorded
 * `header.parentSession` stays authoritative; otherwise a DS Bot part handoff
 * marker in the head of the session's own log links it to the session it
 * continues. The marker is host-generated message source, not model content,
 * and only a top-level session may use it. A marker outside the bounded head
 * is ignored so a long transcript never turns into an unbounded scan.
 */
function predecessorFromSession(session) {
    if (session.header.parentSession !== undefined)
        return session.header.parentSession;
    if (!isTopLevelSession(session))
        return undefined;
    return handoffPredecessorFromSession(session);
}
/** The bounded DS Bot handoff marker at the head of a top-level part's own log. */
function handoffPredecessorFromSession(session) {
    try {
        const event = findOwnSessionEvent(session, candidate => handoffFromEvent(candidate) !== undefined, { order: 'oldest', maxEvents: HANDOFF_PROBE_EVENTS });
        return event === undefined ? undefined : handoffFromEvent(event);
    }
    catch {
        // An unreadable live log ends this chain; authorization then fails closed on
        // the identity the caller itself provides.
        return undefined;
    }
}
/**
 * Whether a live session is itself a DS Bot part opened directly from a
 * handoff message. A recorded `parentSession` (an ordinary session fork) or a
 * subagent origin never qualifies, even if a handoff marker is present later
 * in its log. This is the narrow capability used when the archived previous
 * part can no longer be attached as the team's member-operation parent.
 * @param session - the calling session.
 * @returns true only for a top-level root whose durable head is a handoff.
 */
export function sessionContinuesPart(session) {
    return session.header.parentSession === undefined
        && isTopLevelSession(session)
        && handoffPredecessorFromSession(session) !== undefined;
}
/** Durable predecessor of one session id: live first, then stored metadata/events. */
async function durablePredecessor(ctx, id) {
    const live = liveSession(ctx, id);
    if (live !== undefined)
        return predecessorFromSession(live);
    const persistence = optionalService(ctx, 'sessionPersistence');
    if (persistence === undefined)
        return undefined;
    try {
        const snapshot = await persistence.stat?.(id);
        const header = snapshot?.header;
        if (header === undefined)
            return undefined;
        if (header.parentSession !== undefined)
            return header.parentSession;
        if (!isTopLevelHeader(header))
            return undefined;
        if (typeof persistence.open !== 'function')
            return undefined;
        let handle;
        try {
            handle = await persistence.open(id, 'read');
            if (typeof handle.read !== 'function')
                return undefined;
            const inherited = handle.inheritedEventCount;
            const start = typeof inherited === 'number' && Number.isSafeInteger(inherited) ? Math.max(0, inherited) : 0;
            const result = await handle.read(start, HANDOFF_PROBE_EVENTS);
            for (const event of result.events ?? []) {
                if (event.seq < start)
                    continue;
                const predecessor = handoffFromEvent(event);
                if (predecessor !== undefined)
                    return predecessor;
            }
            return undefined;
        }
        finally {
            if (handle !== undefined && typeof handle.close === 'function') {
                try {
                    await handle.close();
                }
                catch { /* a read-handle close failure cannot change the resolved identity */ }
            }
        }
    }
    catch {
        // Unreadable stored metadata/events end this chain; authorization then fails
        // closed on the identity the caller itself provides.
        return undefined;
    }
}
/**
 * Durable ancestry of one session, nearest first. The calling session's own
 * header and bounded handoff probe supply the first hop; later hops come from
 * resident sessions or stored headers and part logs, so a fork or continued
 * part resolves through sessions that are not loaded.
 * @param ctx - the plugin context (injects `agents`).
 * @param session - the calling session.
 * @returns ancestor session ids, bounded by {@link LINEAGE_MAX_DEPTH}.
 */
export async function resolveAncestry(ctx, session) {
    const ancestry = [];
    const seen = new Set([session.id]);
    let predecessor = predecessorFromSession(session);
    while (predecessor !== undefined && ancestry.length < LINEAGE_MAX_DEPTH && !seen.has(predecessor)) {
        seen.add(predecessor);
        ancestry.push(predecessor);
        predecessor = await durablePredecessor(ctx, predecessor);
    }
    ancestryCache.set(session.id, ancestry);
    return ancestry;
}
/**
 * Ancestry resolvable without awaiting: the calling session's durable first hop
 * (including its own head handoff probe), then resident sessions, then whatever
 * the async resolver cached. A non-empty cached chain is immutable; an empty
 * cached result is re-probed because a fresh part may be resolved before its
 * handoff message is committed.
 */
export function sessionAncestry(ctx, session) {
    const cached = ancestryCache.get(session.id);
    if (cached !== undefined && cached.length > 0)
        return cached;
    const ancestry = [];
    const seen = new Set([session.id]);
    let predecessor = predecessorFromSession(session);
    while (predecessor !== undefined && ancestry.length < LINEAGE_MAX_DEPTH && !seen.has(predecessor)) {
        seen.add(predecessor);
        ancestry.push(predecessor);
        const live = liveSession(ctx, predecessor);
        predecessor = live === undefined ? undefined : predecessorFromSession(live);
    }
    return ancestry;
}
/** Resolve one session's lead identity synchronously (prompt-assembly path). */
export function leadIdentityOf(ctx, session) {
    return {
        sessionId: session.id,
        ancestry: sessionAncestry(ctx, session),
        inheritsLead: isTopLevelSession(session),
    };
}
/** Resolve one session's lead identity durably (authorization paths). */
export async function leadIdentityOfAsync(ctx, session) {
    return {
        sessionId: session.id,
        ancestry: await resolveAncestry(ctx, session),
        inheritsLead: isTopLevelSession(session),
    };
}
/** Whether one identity leads (or inherits the lead of) a team's recorded captain. */
export function teamLeadMatch(team, lead) {
    const members = team.members ?? [];
    // A listed member is never a lead, retired or not: a member session is a
    // subagent child of its captain, so its parent chain contains the captain id
    // too, and membership revocation must never hand that session lead authority.
    // Member participation itself stays governed by the removed filter in the
    // team lookups.
    if (members.some(member => member.id === lead.sessionId))
        return false;
    if (team.captainSessionId === lead.sessionId)
        return true;
    if (!lead.inheritsLead)
        return false;
    // Descending from a member (a fork of one) is not lead identity either.
    if (members.some(member => lead.ancestry.includes(member.id)))
        return false;
    return lead.ancestry.includes(team.captainSessionId);
}
/**
 * Whether one live session id leads a team: the recorded captain itself, or a
 * top-level fork descendant of it. Members never match through their parent
 * chain, and a member's fork does not match either.
 */
export function sessionLeadsTeam(ctx, team, sessionId) {
    if (team.members?.some(member => member.id === sessionId) === true)
        return false;
    if (team.captainSessionId === sessionId)
        return true;
    const session = liveSession(ctx, sessionId);
    return session !== undefined && teamLeadMatch(team, leadIdentityOf(ctx, session));
}
/** Durable {@link sessionLeadsTeam}: resolves the caller's chain through stored headers. */
export async function sessionLeadsTeamAsync(ctx, team, sessionId) {
    if (team.members?.some(member => member.id === sessionId) === true)
        return false;
    if (team.captainSessionId === sessionId)
        return true;
    const session = liveSession(ctx, sessionId);
    return session !== undefined && teamLeadMatch(team, await leadIdentityOfAsync(ctx, session));
}
/**
 * Nearest live lead session of a team: the recorded captain while it is
 * resident, otherwise the closest live fork descendant of it. Captain-directed
 * reports use this so a human working in a fork still receives them, while the
 * durable mail record stays addressed to the recorded captain.
 * @param ctx - the plugin context (injects `agents`).
 * @param team - current team state.
 * @returns the live lead agent, or undefined when no lead session is resident.
 */
export function nearestLiveLead(ctx, team, live) {
    // The recorded captain is the delivery parent whenever it is resident; a
    // registry without `list` (or with rows the lineage cannot read) only means
    // the fork fallback is unavailable, never that this lookup fails.
    const exact = ctx.agents.get(team.captainSessionId);
    if (exact !== undefined)
        return exact;
    let candidates;
    try {
        candidates = live ?? ctx.agents.list();
    }
    catch {
        return undefined;
    }
    let best;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const agent of candidates) {
        try {
            const identity = leadIdentityOf(ctx, agent.session);
            if (!teamLeadMatch(team, identity))
                continue;
            const distance = identity.ancestry.indexOf(team.captainSessionId);
            if (distance < 0 || distance >= bestDistance)
                continue;
            best = agent;
            bestDistance = distance;
        }
        catch {
            continue;
        }
    }
    return best;
}
/**
 * Diagnostic note for a caller that matched no team but is a fork or a DS Bot
 * part continuation, so an operator can distinguish "no team exists" from "a
 * team exists that this session does not lead".
 */
export function forkLineageNote(session) {
    const parent = session.header.parentSession;
    if (parent !== undefined) {
        return ` (this session is a fork of ${parent}; no active team in this workspace is led by that session or by a lead session in its lineage)`;
    }
    const predecessor = predecessorFromSession(session);
    if (predecessor === undefined)
        return '';
    return ` (this session continues DS Bot part ${predecessor}; no active team in this workspace is led by that session or by a lead session in its lineage)`;
}
