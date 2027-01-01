/**
 * Member inspector drawer: active vs initial model, native DSH telemetry
 * (tokens, context pressure, timing, live retries), manual compaction,
 * task reassignment, directional messages, and idempotent selected-agent
 * messaging, stop and retry controls with honest delivery state.
 * @module dsh-agent-teams/client/member-inspector
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import { type ActivityMember, type ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import { type RuntimeOperationsController } from './RuntimeOperations.tsx';
import type { FetchLike } from './fallback-policy-view.ts';
export declare function MemberInspector({ team, member, readOnly, historic, onClose, onNavigate, onOpenSidePane, onRefresh, operations, fetchImpl, t, }: {
    readonly team: ActivityTeam;
    readonly member: ActivityMember;
    readonly readOnly?: boolean;
    readonly historic?: boolean;
    readonly onClose: () => void;
    readonly onNavigate: (parentId: SessionId, childId: SessionId) => void;
    readonly onOpenSidePane?: (parentId: SessionId, childId: SessionId) => void;
    readonly onRefresh?: () => void;
    /** Shared team-scoped operations poller; omitted in read-only embeds. */
    readonly operations?: RuntimeOperationsController;
    /** Optional authenticated fetch seam for the live fallback policy editor. */
    readonly fetchImpl?: FetchLike;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
