/**
 * Member inspector drawer: active vs initial model, native DSH telemetry
 * (tokens, context pressure, timing, live retries), manual compaction,
 * task reassignment, directional messages, and direct human steering.
 * @module dsh-agent-teams/client/member-inspector
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { type ActivityMember, type ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare function MemberInspector({ team, member, readOnly, historic, onClose, onNavigate, onOpenSidePane, onRefresh, t, }: {
    readonly team: ActivityTeam;
    readonly member: ActivityMember;
    readonly readOnly?: boolean;
    readonly historic?: boolean;
    readonly onClose: () => void;
    readonly onNavigate: (parentId: SessionId, childId: SessionId) => void;
    readonly onOpenSidePane?: (parentId: SessionId, childId: SessionId) => void;
    readonly onRefresh?: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
