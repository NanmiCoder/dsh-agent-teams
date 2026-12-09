/**
 * Native DSH 0.2.2+ & 0.2.3-alpha.4 extension surfaces:
 * - Above-composer quick control dock (`conversation.input.dock`)
 * - Composer left AgentTeams launcher with dismissible cost notice (`conversation.input.left`)
 * - Session Panel section + Session Island activity source (`ui-session-panel`, 0.2.3-alpha.4)
 * - Sidebar console active-count badge (`sidebar.panellist.trailing`, 0.2.3+)
 * - Sidebar captain session row badge + hover summary (`sidebar.session.row.*`, 0.2.2+)
 * @module dsh-agent-teams/client/dock-and-entry
 */
import { subscribeActivitySnapshots, type ActivityLiveCoverage, type ActivitySnapshots, type ActivityTeam } from './activity-monitor.ts';
import type { TeamConsoleStore } from './team-console-state.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare const COST_NOTICE_STORAGE_KEY = "dsh-agent-teams:cost-notice-v1";
/** Compact above-composer control dock for active/paused/partial running teams. */
export declare function TeamInputDock({ sessionId, remote, t, }: {
    readonly sessionId: string;
    readonly remote?: unknown;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
/** Composer toolbar button with first-time cost notice modal. */
export declare function AgentTeamsComposerToggle({ t }: {
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
/** 16px vector icon for Session Island (`conversation.session.panel.activity.icon`) & composer toggle. */
export declare function TeamActivityIcon(): import("react").JSX.Element;
/** Compact Session Panel section (DSH 0.2.3-alpha.4 `conversation.session.panel.section`). */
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
/**
 * Create an official DSH 0.2.3-alpha.4 `SessionActivitySource` reporting
 * active teams (not individual members, avoiding double-counting with `ui-subagent`).
 */
export declare function createTeamSessionActivitySource(title: () => string): {
    id: string;
    title: () => string;
    uncounted: boolean;
    observe(sessionId: string): {
        subscribe: typeof subscribeActivitySnapshots;
        getSnapshot: () => readonly {
            readonly id: string;
            readonly status: "running" | "inactive";
        }[];
    };
};
/**
 * Merge live teams from the active conversation monitor and the console store
 * for sidebar badges/hovers.
 *
 * The active conversation monitor (`activitySnap`) always takes precedence over
 * potentially frozen console snapshots when `TeamConsole` is unmounted:
 * - Any team present in `activitySnap.teams` overrides a stale console row.
 * - Any captain session scope freshly polled by `activitySnap` (or globally
 *   polled) suppresses stale console rows that disappeared (e.g. archived).
 * - Any team known to be in `activitySnap.archivedTeams` is never shown live.
 */
export declare function mergeSidebarTeams(activitySnap: ActivitySnapshots, consoleLive: readonly ActivityTeam[], coverage?: ActivityLiveCoverage): readonly ActivityTeam[];
/** Live active-team count badge for `sidebar.panellist.trailing` (DSH 0.2.3+). */
export declare function ConsoleNavBadge({ state }: {
    readonly state: TeamConsoleStore;
}): import("react").JSX.Element | null;
/** Subtle non-interactive badge on captain session rows (`sidebar.session.row.trailing`, 0.2.2+). */
export declare function SessionRowTeamBadge({ sessionId, consoleState, t, }: {
    readonly sessionId: string;
    readonly consoleState: TeamConsoleStore;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
/** Hover card detail for captain session rows (`sidebar.session.row.hover`, 0.2.2+). */
export declare function SessionRowTeamHover({ sessionId, consoleState, t, }: {
    readonly sessionId: string;
    readonly consoleState: TeamConsoleStore;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
