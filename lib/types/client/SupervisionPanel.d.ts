/** Server outcomes update the revision and then refetch the authoritative snapshot; drafts never claim success locally. */
export declare function SupervisionPanel({ workspaceSessionId, teamId, locale, lifecycleState }: {
    readonly workspaceSessionId?: string;
    readonly teamId: string;
    readonly locale: string;
    readonly lifecycleState?: string;
}): import("react").JSX.Element;
