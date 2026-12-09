/**
 * Pure client helpers shared across WorkspaceActivity, TeamConsole,
 * RuntimeControls, MemberInspector, CommunicationFeed, StagingPlanEditor,
 * and DSH 0.2.3 Session Island / Sidebar indicators.
 * @module dsh-agent-teams/client/team-running
 */
import { type ActivityFeedMessage, type ActivityMember, type ActivityRuntimeControlStatus, type ActivitySessionTelemetry, type ActivityTask, type ActivityTeam } from './activity-monitor.ts';
/** Providers whose `off` reasoning effort is hidden in DSH 0.2.3-alpha.4 (`92b81f61d8`). */
export declare const OFF_HIDDEN_PROVIDERS: ReadonlySet<string>;
export interface ReasoningEffortChoice {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
}
export interface ClientModelCatalogModel {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly reasoning?: {
        readonly efforts: readonly ReasoningEffortChoice[];
        readonly defaultEffort?: string;
    };
}
export interface ClientModelCatalogGroup {
    readonly id: string;
    readonly name: string;
    readonly models: readonly ClientModelCatalogModel[];
}
export interface ClientModelCatalog {
    readonly groups: readonly ClientModelCatalogGroup[];
    readonly failures: readonly {
        readonly provider: string;
        readonly message: string;
    }[];
    readonly default?: {
        readonly provider: string;
        readonly model: string;
        readonly reasoningEffort?: string;
    };
}
/**
 * Filter reasoning effort choices mirroring DSH `ui-model-selection` (`92b81f61d8`):
 * hide `'off'` on DeepSeek official/account providers unless it is the model's
 * own default effort.
 */
export declare function filterReasoningEfforts(providerId: string, reasoning: {
    readonly efforts: readonly ReasoningEffortChoice[];
    readonly defaultEffort?: string;
} | undefined): readonly ReasoningEffortChoice[];
/** Effective runtime control status of a live (non-historic) team. */
export declare function effectiveControlStatus(team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl'>): ActivityRuntimeControlStatus;
/** Whether a live team is paused or transitioning through pause. */
export declare function isTeamPaused(team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl'>): boolean;
/**
 * Single source of truth for whether a team is actively running.
 * Drives Session Island, sidebar badges, polling priority, and DAG flow animations.
 */
export declare function isTeamRunning(team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl' | 'members' | 'tasks'>, historic?: boolean): boolean;
export type StalledTaskOwnerState = 'paused' | 'halted' | 'retrying' | 'error' | null;
/**
 * Honest stalled-owner indicator for a task card. Prevents animating a fake
 * spinner/progress bar when the owning member is paused, halted, retrying, or errored.
 */
export declare function stalledTaskState(task: Pick<ActivityTask, 'status' | 'assignee'>, team: Pick<ActivityTeam, 'phase' | 'halted' | 'runtimeControl' | 'members'>): StalledTaskOwnerState;
/** Count of members ready to be woken on Resume (prefer server-computed count). */
export declare function resumeEligibleCount(team: Pick<ActivityTeam, 'runtimeControl' | 'members' | 'tasks'>): number;
/**
 * Load the deployment's session-independent model catalog, preferring:
 * 1. DSH 0.2.3-alpha.4+ `remote.models.catalog()`
 * 2. DSH 0.2.2-rc.5 `remote.session.modelCatalog()`
 * 3. Plugin Host route `GET /plugins/dsh-agent-teams/models`
 */
export declare function fetchClientModelCatalog(remote?: unknown, fetchImpl?: typeof fetch): Promise<ClientModelCatalog>;
/** Format token counts compactly (e.g., `12.4k`, `1.2M`). */
export declare function formatTokenCount(count: number): string;
/** Total tokens recorded on a session telemetry object. */
export declare function totalTokensOf(telemetry: ActivitySessionTelemetry | undefined): number;
/** Context window fill percentage (`0..100`), or `undefined` if unknown. */
export declare function contextPressurePercent(telemetry: ActivitySessionTelemetry | undefined): number | undefined;
/** Compact duration format (`420ms`, `3.2s`, `2m 15s`). */
export declare function formatDurationMs(ms: number): string;
export type FeedMessageCategory = 'assignments' | 'direct' | 'reports' | 'system';
/** Classify one team communication-feed message semantically. */
export declare function classifyFeedMessage(message: ActivityFeedMessage): FeedMessageCategory;
export interface CollapsedFeedEntry {
    readonly message: ActivityFeedMessage;
    readonly category: FeedMessageCategory;
    readonly repeats: number;
}
/** Collapse consecutive identical-sender `system` messages into one row with `×N`. */
export declare function collapseFeedMessages(messages: readonly ActivityFeedMessage[], filter?: 'all' | FeedMessageCategory): readonly CollapsedFeedEntry[];
/** Minimal staged-member fields tracked for 3-way conflict reapplication. */
export interface StagedMemberDraftFields {
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort: string;
    readonly executionPrompt: string;
}
/**
 * 3-way merge of a user's staged member edits onto a newer server snapshot.
 * Only fields the user actually modified relative to `baseline` override `latest`;
 * untouched fields automatically pick up the lead's newer proposal!
 */
export declare function reapplyStagedMemberDraft(baseline: StagedMemberDraftFields, draft: StagedMemberDraftFields, latest: StagedMemberDraftFields): StagedMemberDraftFields;
/** Member route display helper including active vs initial indicator. */
export declare function hasSwitchedMemberRoute(member: ActivityMember): boolean;
