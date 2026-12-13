import { subscribeActivitySnapshots } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare function TeamActivityIcon(): import("react").JSX.Element;
/** Compact session panel section. */
export declare function SessionPanelTeamSection({ sessionId, dismissOverlay, openWorkspace, t, }: {
    readonly sessionId: string;
    readonly dismissOverlay?: () => void;
    readonly openWorkspace: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
/** Read-only trailing readout for the Session Panel section title. */
export declare function SessionPanelTeamActions({ sessionId }: {
    readonly sessionId: string;
}): import("react").JSX.Element | null;
/** Report teams once. The host already tracks each member as a subagent. */
export declare function createTeamSessionActivitySource(title: () => string): {
    id: string;
    title: () => string;
    uncounted: boolean;
    observe(sessionId: string): {
        subscribe: typeof subscribeActivitySnapshots;
        getSnapshot: () => readonly {
            readonly id: string;
            readonly text: string;
            readonly status: "running" | "inactive";
        }[];
    };
};
