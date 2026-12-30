import type { FormEvent } from 'react';
import type { ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import { AgentControlRequestError, agentDeliveryLocaleKey } from './agent-controls.ts';
import type { AgentControlAction, AgentControlSnapshot, AgentMessageResult, AgentRetryResult, AgentStopResult } from './agent-controls.ts';
type Feedback = {
    readonly action: 'message';
    readonly result: AgentMessageResult;
    readonly name: string;
} | {
    readonly action: 'stop';
    readonly result: AgentStopResult;
    readonly name: string;
} | {
    readonly action: 'retry';
    readonly result: AgentRetryResult;
    readonly name: string;
};
type ActionFailure = {
    readonly action: AgentControlAction;
    readonly error: AgentControlRequestError;
};
/**
 * Read-only snapshot polling plus explicit idempotent actions for one member.
 * Mounting only issues GETs (when active); no POST is reachable from render.
 */
export declare function useAgentControls(team: ActivityTeam, memberName: string, active: boolean, onRefresh?: () => void): {
    snapshot: AgentControlSnapshot | undefined;
    loadError: AgentControlRequestError | undefined;
    pending: AgentControlAction | null;
    error: ActionFailure | undefined;
    feedback: Feedback | undefined;
    stopOpen: boolean;
    text: string;
    setDraft: (value: string) => void;
    refresh: () => Promise<void>;
    sendMessage: (event?: FormEvent) => Promise<void>;
    openStop: () => void;
    cancelStop: () => void;
    confirmStopAction: () => Promise<void>;
    retryMember: () => Promise<void>;
    deliveryFor: (messageId: string) => import("./agent-controls.ts").AgentDeliveryState | undefined;
};
export type AgentControlsController = ReturnType<typeof useAgentControls>;
/** Confirmation dialog for stopping one member only; honest about the host's reported effects. */
export declare function AgentStopConfirm({ open, snapshot, memberName, pending, error, onCancel, onConfirm, t }: {
    readonly open: boolean;
    readonly snapshot?: AgentControlSnapshot;
    readonly memberName: string;
    readonly pending: boolean;
    readonly error?: AgentControlRequestError;
    readonly onCancel: () => void;
    readonly onConfirm: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
/** Selected-agent UI; reads only the sanitized snapshot and clears stale feedback on member switches. */
export declare function AgentControls({ team, memberName, controller, t, onRefresh }: {
    readonly team: ActivityTeam;
    readonly memberName: string;
    readonly controller: AgentControlsController;
    readonly t: AgentTeamsTranslate;
    readonly onRefresh?: () => void;
}): import("react").JSX.Element;
export { agentDeliveryLocaleKey };
