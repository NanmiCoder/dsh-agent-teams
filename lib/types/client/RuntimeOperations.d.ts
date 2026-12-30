import type { ActivityMember, ActivityTeam } from './activity-monitor.ts';
import type { AgentTeamsTranslate } from './locales.ts';
import { type BudgetStopProposal, type MemberBudgetRecord, type OperationsRequestError, type OperationsSnapshot, type SecuritySnapshotView, type WorktreeEntryView } from './runtime-operations.ts';
export interface PolledResource<T> {
    readonly data: T | null;
    readonly error: OperationsRequestError | null;
    readonly loading: boolean;
    readonly refresh: () => void;
}
export interface RuntimeOperationsController {
    readonly active: boolean;
    readonly scopeKey: string;
    readonly operations: PolledResource<OperationsSnapshot>;
    readonly security: PolledResource<SecuritySnapshotView>;
    readonly refreshOperations: () => void;
    readonly refreshSecurity: () => void;
    readonly refreshAll: () => void;
}
/** The only network effects are GET snapshots and polling; integration POSTs live behind the confirmation dialog. */
export declare function useRuntimeOperations(team: ActivityTeam, active: boolean): RuntimeOperationsController;
/** Per-member budget card. A null cost estimate is shown as unavailable, never as $0. */
export declare function MemberBudgetCard({ record, name, t, proposal, stopAttempted }: {
    readonly record: MemberBudgetRecord;
    readonly name: string;
    readonly t: AgentTeamsTranslate;
    readonly proposal?: BudgetStopProposal;
    readonly stopAttempted?: boolean;
}): import("react").JSX.Element;
/** One provisioned worktree record; never offers checkout cleanup or arbitrary Git commands. */
export declare function WorktreeCard({ entry, sessionId, teamId, controller, onRefresh, t }: {
    readonly entry: WorktreeEntryView;
    readonly sessionId: string;
    readonly teamId: string;
    readonly controller: RuntimeOperationsController;
    readonly onRefresh?: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element;
/** Team-level operations band, rendered only for live, editable teams. It never posts on render. */
export declare function TeamOperations({ team, controller, onRefresh, t }: {
    readonly team: ActivityTeam;
    readonly controller: RuntimeOperationsController;
    readonly onRefresh?: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
/** Inspector counterpart: only the selected member's budget record, worktrees and redacted audit records. */
export declare function MemberOperations({ member, sessionId, teamId, controller, onRefresh, t }: {
    readonly member: ActivityMember;
    readonly sessionId: string;
    readonly teamId: string;
    readonly controller: RuntimeOperationsController;
    readonly onRefresh?: () => void;
    readonly t: AgentTeamsTranslate;
}): import("react").JSX.Element | null;
