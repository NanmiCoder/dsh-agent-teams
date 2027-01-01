export interface ReplayPanelProps {
    readonly workspaceSessionId: string;
    readonly teamId: string;
    readonly lifecycleState: string;
    readonly locale: string;
}
export declare function ReplayPanel({ workspaceSessionId, teamId, lifecycleState, locale }: ReplayPanelProps): import("react").JSX.Element;
