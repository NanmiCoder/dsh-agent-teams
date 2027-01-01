export interface SharedWorkspacePanelProps {
    readonly workspaceSessionId: string;
    readonly teamId: string;
    readonly lifecycleState: string;
    readonly locale: string;
    readonly handoffCounts?: {
        readonly notes: number;
        readonly decisions: number;
        readonly artifacts: number;
    };
    readonly onOpenTask?: (taskId: string) => void;
    readonly onOpenMemberName?: (name: string) => void;
}
export declare function SharedWorkspacePanel(props: SharedWorkspacePanelProps): import("react").JSX.Element;
