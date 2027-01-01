/** Read-only dashboard panels with progressive disclosure; safe for SSR (effects only fetch). */
import type { ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import { type DashboardHandoff, type DashboardReportResponse } from './dashboard-api.ts';
export interface TeamLifecycleView {
    readonly teamId: string;
    readonly name: string;
    readonly state: string;
    readonly location?: string;
    readonly pinned?: boolean;
    readonly active?: boolean;
    readonly activeReasons?: readonly string[];
    readonly generation?: number;
    readonly templateId?: string;
    readonly createdAt?: string;
    readonly archivedAt?: string;
    readonly trashedAt?: string;
    readonly trashReason?: string;
    readonly purgeAfterAt?: string;
    readonly retentionDays?: number | null;
    readonly bytes?: number;
    readonly files?: number;
    readonly directories?: number;
    readonly purging?: boolean;
}
export declare function lifecycleTone(state: string | undefined): 'info' | 'success' | 'warn' | 'danger' | 'neutral';
export declare function MembersPanel({ team, t, locale, nowMs, onOpenMember }: {
    readonly team: ActivityTeam;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
    readonly nowMs: number;
    readonly onOpenMember?: (memberSessionId: string) => void;
}): import("react").JSX.Element;
export declare function TasksPanel({ team, t, locale, nowMs }: {
    readonly team: ActivityTeam;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
    readonly nowMs: number;
}): import("react").JSX.Element;
export declare function ReviewPanel({ handoff, loading, errorCode, onRetry, t, locale }: {
    readonly handoff?: DashboardHandoff;
    readonly loading: boolean;
    readonly errorCode?: string;
    readonly onRetry?: () => void;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
}): import("react").JSX.Element;
/** Compact risks + next-step preview reused by the overview tab. */
export declare function HandoffBrief({ handoff, t }: {
    readonly handoff?: DashboardHandoff;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
export declare function CostPanel({ team, report, loading, errorCode, onRetry, t, locale }: {
    readonly team: ActivityTeam;
    readonly report?: DashboardReportResponse;
    readonly loading: boolean;
    readonly errorCode?: string;
    readonly onRetry?: () => void;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
}): import("react").JSX.Element;
export declare function LogsPanel({ team, sessionId, t, locale, nowMs }: {
    readonly team: ActivityTeam;
    readonly sessionId: string;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
    readonly nowMs: number;
}): import("react").JSX.Element;
export declare function StorageDialog({ sessionId, t, locale, onClose, onPurge, onOpenTeam, teams, refreshKey, onChanged }: {
    readonly sessionId: string;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
    readonly onClose: () => void;
    readonly onPurge: (teamId: string, teamName: string) => void;
    readonly onOpenTeam?: (teamId: string) => void;
    readonly teams: readonly {
        readonly key: string;
        readonly teamId: string;
        readonly historic: boolean;
    }[];
    readonly refreshKey: number;
    readonly onChanged: () => void;
}): import("react").JSX.Element;
