/**
 * Independent delivery scope resolution.
 *
 * A delivery may target one task, one phase, or the whole team. Only the
 * target's dependency closure, scope, and mandatory audits are evaluated.
 * Unrelated failed/blocked/pending tasks never block it.
 *
 * Superseded sources: a completed repair bound to an implementation (via
 * `sourceTaskId` / `findingSourceTaskIds`) means only the repair is a delivery
 * tip — the superseded implementation is not, otherwise `canDeclareDelivery`
 * sees two heads for one logical change.
 *
 * Mandatory audit closure: `closureIds` also includes `reviewedTaskId`,
 * `sourceTaskId` and `findingSourceTaskIds`-linked review/verification/repair
 * /integration tasks (transitive) so `canDeclareDelivery` can evaluate them.
 * @module dsh-agent-teams/delivery-scope
 */
import type { DeliveryScope, TeamState, TeamTask } from './types.ts';
import { type DeliveryAudit } from './quality-gates.ts';
/** Which tasks are eligible delivery tips: completed write-kind tasks bound to a repository. */
export declare function deliveryTipTasks(team: TeamState): TeamTask[];
interface ResolveDeliveryScopeOptions {
    scope: DeliveryScope;
    taskId?: string;
    phase?: string;
}
export interface ResolveDeliveryScopeResult {
    ok: boolean;
    /** Delivery tips selected for this scope (target tips, not the whole closure). */
    tips: TeamTask[];
    /** Full dependency + mandatory-audit closure of the selected tips. */
    closureIds: string[];
    /** Ids whose delivery must fail (failed kind tasks, failed reviews on tips). */
    failedIds: string[];
    /** Ids missing from the team (unmet dependencies). */
    missingIds: string[];
    /** Blockers that must stop delivery of this scope. */
    blockers: string[];
}
/**
 * Resolve the delivery scope for one team.
 *
 * Rules:
 * - task: the target tip (must be a completed write-kind task bound to a
 *   repository) plus its dependency + audit closure; failed dependencies block.
 * - phase: all completed tip tasks belonging to that phase.
 * - team: all completed tip tasks.
 * - A failed implementation/repair task that is a tip blocks that target's
 *   delivery. Unrelated failed tasks never block.
 */
export declare function resolveDeliveryScope(team: TeamState, options: ResolveDeliveryScopeOptions): ResolveDeliveryScopeResult;
/** Build the full team view reduced to one delivery scope: all fields are
 * preserved, only `tasks` are filtered to the scope closure. */
export declare function scopedTeamView(team: TeamState, tips: readonly TeamTask[]): TeamState;
/** Filter a delivery audit to the paths referenced by the closure tasks. */
export declare function scopedAudit(team: TeamState, tips: readonly TeamTask[], audit: DeliveryAudit): DeliveryAudit;
/**
 * Delivery blockers for a set of tips: union closure, scoped view + scoped
 * audit, then `canDeclareDelivery`. Pure and unit-testable.
 *
 * `canDeclareDelivery` may emit generic blockers (e.g. "no passing review")
 * that do not identify a specific tip; those are filtered out so that only
 * tip-scoped blockers are returned. A failed review bound to a tip blocks
 * that tip and names it.
 */
export declare function deliveryBlockers(team: TeamState, tips: readonly TeamTask[], audit: DeliveryAudit): string[];
export {};
