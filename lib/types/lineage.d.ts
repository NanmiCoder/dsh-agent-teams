/**
 * Durable session lineage for team identity.
 *
 * Forking is a first-class DSH operation: the fork receives a new session id
 * and records the source session as `header.parentSession`. Team identity must
 * therefore be resolved along that chain, or a captain that continues in its
 * own fork stops matching the team it leads (#176).
 *
 * A DS Bot part switch is a second durable continuation. DS Bot opens the new
 * part as a fresh root session (no `header.parentSession`) and delivers the
 * handoff package as a user message whose host-generated source carries
 * `handoff: true` and `handoffFrom: <previous session id>`. That marker is the
 * new part's only durable link to the session it continues, so a top-level part
 * inherits lead identity along the same chain (#397). In both cases the team's
 * durable `captainSessionId` remains the sole ownership anchor; no session
 * adopts or rewrites it.
 *
 * Membership keeps its exact id match: a member is a subagent child of its
 * captain, so its parent chain also contains the captain and must never be read
 * as lead identity. Only a top-level conversation may inherit lead identity
 * from an ancestor, and only a top-level continuation may follow a handoff edge.
 *
 * Authorization paths resolve the chain durably: a hop is read from the live
 * session when that session is resident and from the persistence service's
 * stored header otherwise (and, for a DS Bot part, a bounded read of the
 * handoff marker at the head of the stored session's own log), so a fork or
 * continued part still resolves its team while an intermediate session (or the
 * original captain) is not loaded. The synchronous prompt-assembly path uses
 * the calling session's own header and bounded handoff probe plus resolvable
 * live hops; failing to resolve there only leaves the default captain-side
 * prompt in place — every tool re-authorizes asynchronously.
 * @module dsh-agent-teams/lineage
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
/** Maximum lineage depth resolved for one identity (cycle- and length-bounded). */
export declare const LINEAGE_MAX_DEPTH = 32;
/** One calling session's durable identity as the team lookups need it. */
export interface LeadIdentity {
    /** The calling session id. */
    readonly sessionId: string;
    /** Ancestor session ids reachable through `header.parentSession` or a DS Bot part handoff, nearest first. */
    readonly ancestry: readonly string[];
    /** Whether this session may inherit lead identity from an ancestor at all. */
    readonly inheritsLead: boolean;
}
/** The live session for one id: resident agent first, then the live session store. */
export declare function liveSession(ctx: Context, id: string): Session | undefined;
/** Whether one session is a top-level conversation rather than a subagent child. */
export declare function isTopLevelSession(session: Session): boolean;
/**
 * Whether a live session is itself a DS Bot part opened directly from a
 * handoff message. A recorded `parentSession` (an ordinary session fork) or a
 * subagent origin never qualifies, even if a handoff marker is present later
 * in its log. This is the narrow capability used when the archived previous
 * part can no longer be attached as the team's member-operation parent.
 * @param session - the calling session.
 * @returns true only for a top-level root whose durable head is a handoff.
 */
export declare function sessionContinuesPart(session: Session): boolean;
/**
 * Durable ancestry of one session, nearest first. The calling session's own
 * header and bounded handoff probe supply the first hop; later hops come from
 * resident sessions or stored headers and part logs, so a fork or continued
 * part resolves through sessions that are not loaded.
 * @param ctx - the plugin context (injects `agents`).
 * @param session - the calling session.
 * @returns ancestor session ids, bounded by {@link LINEAGE_MAX_DEPTH}.
 */
export declare function resolveAncestry(ctx: Context, session: Session): Promise<readonly string[]>;
/**
 * Ancestry resolvable without awaiting: the calling session's durable first hop
 * (including its own head handoff probe), then resident sessions, then whatever
 * the async resolver cached. A non-empty cached chain is immutable; an empty
 * cached result is re-probed because a fresh part may be resolved before its
 * handoff message is committed.
 */
export declare function sessionAncestry(ctx: Context, session: Session): readonly string[];
/** Resolve one session's lead identity synchronously (prompt-assembly path). */
export declare function leadIdentityOf(ctx: Context, session: Session): LeadIdentity;
/** Resolve one session's lead identity durably (authorization paths). */
export declare function leadIdentityOfAsync(ctx: Context, session: Session): Promise<LeadIdentity>;
/** The lead-relevant view of a team record. */
export interface LeadScopedTeam {
    readonly captainSessionId: string;
    /** Present on real team state; omitting it keeps the pure exact-id contract. */
    readonly members?: readonly {
        readonly id: string;
        readonly status?: string;
    }[];
}
/** Whether one identity leads (or inherits the lead of) a team's recorded captain. */
export declare function teamLeadMatch(team: LeadScopedTeam, lead: LeadIdentity): boolean;
/**
 * Whether one live session id leads a team: the recorded captain itself, or a
 * top-level fork descendant of it. Members never match through their parent
 * chain, and a member's fork does not match either.
 */
export declare function sessionLeadsTeam(ctx: Context, team: LeadScopedTeam, sessionId: string): boolean;
/** Durable {@link sessionLeadsTeam}: resolves the caller's chain through stored headers. */
export declare function sessionLeadsTeamAsync(ctx: Context, team: LeadScopedTeam, sessionId: string): Promise<boolean>;
/**
 * Nearest live lead session of a team: the recorded captain while it is
 * resident, otherwise the closest live fork descendant of it. Captain-directed
 * reports use this so a human working in a fork still receives them, while the
 * durable mail record stays addressed to the recorded captain.
 * @param ctx - the plugin context (injects `agents`).
 * @param team - current team state.
 * @returns the live lead agent, or undefined when no lead session is resident.
 */
export declare function nearestLiveLead(ctx: Context, team: LeadScopedTeam, live?: readonly Agent[]): Agent | undefined;
/**
 * Diagnostic note for a caller that matched no team but is a fork or a DS Bot
 * part continuation, so an operator can distinguish "no team exists" from "a
 * team exists that this session does not lead".
 */
export declare function forkLineageNote(session: Session): string;
