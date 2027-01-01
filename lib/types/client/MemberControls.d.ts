/**
 * Team-scoped runtime controls surfaced from the member inspector.
 * Pause, resume/retry and halt call only routes the plugin already exposes;
 * halt requires confirmation, unavailable actions stay visibly disabled, and
 * resume reuses one requestId per runtime epoch for idempotent retries.
 * @module dsh-agent-teams/client/member-controls-view
 */
import { type ActivityTeam } from './activity-monitor.ts';
import { type AgentTeamsTranslate } from './locales.ts';
export declare function MemberHaltConfirm({ open, team, busy, error, onCancel, onConfirm, t, }: {
    readonly open: boolean;
    readonly team: ActivityTeam;
    readonly busy: boolean;
    readonly error: string;
    readonly onCancel: () => void;
    readonly onConfirm: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
export declare function MemberControls({ team, historic, readOnly, onRefresh, t, }: {
    readonly team: ActivityTeam;
    readonly historic?: boolean;
    readonly readOnly?: boolean;
    readonly onRefresh?: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
