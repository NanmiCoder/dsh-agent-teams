/** Save a live team's reusable configuration as a custom template. */
import type { ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export interface SaveTeamTemplateButtonProps {
    readonly team: ActivityTeam;
    readonly t: AgentTeamsTranslate;
    /** `hero` sits in the workspace hero controls; `header` sits in the compact team header. */
    readonly variant: 'hero' | 'header';
}
/**
 * Snapshots only the team's reusable setup through `POST /templates/snapshot`.
 * It never stages, approves, spawns or edits a team: the saved template lands
 * in the library and is reused later from the composer by explicit user action.
 */
export declare function SaveTeamTemplateButton({ team, t, variant }: SaveTeamTemplateButtonProps): import("react").JSX.Element;
