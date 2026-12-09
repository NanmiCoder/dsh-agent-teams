/**
 * Filterable, deduplicated team communication feed with progressive reveal
 * and hover-to-highlight DAG dependency linkage.
 * @module dsh-agent-teams/client/communication-feed
 */
import type { ActivityFeedMessage } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
export declare function CommunicationFeed({ messages, onFocusTask, t, }: {
    readonly messages: readonly ActivityFeedMessage[];
    readonly onFocusTask?: (taskId: string | null) => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
