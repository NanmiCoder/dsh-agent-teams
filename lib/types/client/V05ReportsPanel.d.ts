export interface ReportTeamOption {
    readonly teamId: string;
    readonly name: string;
    readonly state?: string;
}
export interface ReportsPanelProps {
    readonly workspaceSessionId: string;
    readonly teamId: string;
    readonly teamName?: string;
    readonly lifecycleState: string;
    readonly teams?: readonly ReportTeamOption[];
    readonly locale: string;
}
export declare function ReportsPanel({ workspaceSessionId, teamId, teamName, lifecycleState, teams, locale }: ReportsPanelProps): import("react").JSX.Element;
