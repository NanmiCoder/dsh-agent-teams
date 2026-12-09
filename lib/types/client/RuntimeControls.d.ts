/**
 * Durable runtime controls bar + paused-state Model Switcher modal for
 * AgentTeams (Pause -> Switch Captain/Member Models -> Explicit Resume / Retry).
 * @module dsh-agent-teams/client/runtime-controls
 */
import { type ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare function RuntimeControls({ team, remote, onRefresh, compact, embedded, t, }: {
    readonly team: ActivityTeam;
    readonly remote?: unknown;
    readonly onRefresh?: () => void;
    readonly compact?: boolean;
    readonly embedded?: boolean;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
