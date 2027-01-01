import { type SafetyMemberLike } from './safety-model.ts';
export interface SafetyCenterProps {
    readonly workspaceSessionId: string;
    readonly teamId: string;
    readonly teamName: string;
    readonly lifecycleState: string;
    readonly locale: string;
    readonly members: readonly SafetyMemberLike[];
}
export declare function SafetyCenter({ workspaceSessionId, teamId, teamName, lifecycleState, locale, members }: SafetyCenterProps): import("react").JSX.Element;
