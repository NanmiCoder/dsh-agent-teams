import type { ActivityMember, ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import type { FetchLike } from './fallback-policy-view.ts';
/**
 * Renders only recorded snapshot facts in read-only/historic views: no fetch is issued.
 * Active views GET the authoritative policy, keep unsaved drafts across background polls,
 * bind each POST to the revision the draft started from, and always follow a confirmed
 * update with a fresh GET. A failed response never changes the visible server state.
 */
export declare function FallbackPolicyEditor({ team, member, active, t, fetchImpl, pollMs, }: {
    readonly team: ActivityTeam;
    readonly member: ActivityMember;
    readonly active: boolean;
    readonly t: AgentTeamsTranslate;
    readonly fetchImpl?: FetchLike;
    readonly pollMs?: number;
}): import("react").JSX.Element;
