/**
 * Compact per-member observability strip for the delegation list.
 * Shows host-reported live state, effective route, recorded execution timing
 * and the first recorded error, without inventing wall-clock metrics.
 * @module dsh-agent-teams/client/member-observability-view
 */
import type { ActivityMember, ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare function MemberObservabilityLine({ team, member, historic, t, }: {
    readonly team: ActivityTeam;
    readonly member: ActivityMember;
    readonly historic?: boolean;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
