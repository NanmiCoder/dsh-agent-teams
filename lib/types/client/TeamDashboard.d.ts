/** Overview-first team dashboard: lifecycle actions, grouped notifications, native opt-in, command palette and shortcuts. */
import type { ReactNode } from 'react';
import type { ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import { type DashboardRow } from './dashboard-model.ts';
export type DashboardTab = 'overview' | 'members' | 'tasks' | 'review' | 'cost' | 'logs' | 'workspace' | 'replay' | 'reports' | 'supervise' | 'safety';
export interface TeamDashboardProps {
    readonly team: ActivityTeam;
    readonly rowKey: string;
    readonly rows: readonly DashboardRow[];
    readonly historic: boolean;
    readonly readOnly: boolean;
    readonly workspaceSessionId?: string;
    readonly searchSessionId?: string;
    readonly t: AgentTeamsTranslate;
    readonly locale: string;
    readonly onSelectRow: (row: DashboardRow) => void;
    readonly onRefresh: () => void;
    readonly onOpenMember: (memberSessionId: string) => void;
    readonly advanced?: ReactNode;
}
export declare function TeamDashboard({ team, rowKey, rows, historic, readOnly, workspaceSessionId, searchSessionId, t, locale, onSelectRow, onRefresh, onOpenMember, advanced }: TeamDashboardProps): import("react").JSX.Element;
/** Helper used by tests and the console: how many member tokens are recorded locally. */
export declare function teamLocalTokens(team: ActivityTeam): number;
