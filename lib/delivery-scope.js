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
import { canDeclareDelivery, taskKindOf } from "./quality-gates.js";
const WRITE_KINDS = new Set(['implementation', 'repair', 'integration']);
/** Which tasks are eligible delivery tips: completed write-kind tasks bound to a repository. */
export function deliveryTipTasks(team) {
    const completedRepairs = new Set();
    for (const task of team.tasks) {
        if (task.kind === 'repair' && task.status === 'completed') {
            if (task.sourceTaskId !== undefined)
                completedRepairs.add(task.sourceTaskId);
            for (const id of task.findingSourceTaskIds ?? [])
                completedRepairs.add(id);
        }
    }
    return team.tasks.filter((task) => {
        if (task.status !== 'completed')
            return false;
        if (!WRITE_KINDS.has(taskKindOf(task)))
            return false;
        if (task.repository === undefined || task.repository.headSha === undefined)
            return false;
        // A completed repair supersedes its source implementation: only the repair
        // is a delivery tip.
        if (task.kind === 'implementation' && completedRepairs.has(task.id))
            return false;
        return true;
    });
}
/** Dependency closure over task ids (following only existing task ids). */
function dependencyClosure(team, seeds) {
    const byId = new Map(team.tasks.map((task) => [task.id, task]));
    const closure = new Set();
    const stack = [...seeds];
    while (stack.length > 0) {
        const id = stack.pop();
        if (id === undefined || closure.has(id))
            continue;
        closure.add(id);
        const task = byId.get(id);
        if (task === undefined)
            continue;
        for (const dependency of task.dependencies ?? []) {
            if (byId.has(dependency) && !closure.has(dependency))
                stack.push(dependency);
        }
    }
    return [...closure];
}
/** Audit-linked task ids: tasks bound to one another via reviewedTaskId /
 * sourceTaskId / findingSourceTaskIds, followed transitively. */
function auditClosure(team, seeds) {
    const byId = new Map(team.tasks.map((task) => [task.id, task]));
    const closure = new Set();
    const stack = [...seeds];
    while (stack.length > 0) {
        const id = stack.pop();
        if (id === undefined || closure.has(id))
            continue;
        closure.add(id);
        const task = byId.get(id);
        if (task === undefined)
            continue;
        const links = [];
        if (task.reviewedTaskId !== undefined)
            links.push(task.reviewedTaskId);
        if (task.sourceTaskId !== undefined)
            links.push(task.sourceTaskId);
        for (const id2 of task.findingSourceTaskIds ?? [])
            links.push(id2);
        for (const link of links) {
            if (byId.has(link) && !closure.has(link))
                stack.push(link);
        }
        // Reverse links: any task reviewing / repairing / verifying this task.
        for (const other of team.tasks) {
            if (other.reviewedTaskId === id || other.sourceTaskId === id
                || (other.findingSourceTaskIds ?? []).includes(id)) {
                if (!closure.has(other.id))
                    stack.push(other.id);
            }
        }
    }
    return [...closure];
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
export function resolveDeliveryScope(team, options) {
    const { scope, taskId, phase } = options;
    const blockers = [];
    const failedIds = [];
    const missingIds = [];
    let tips = [];
    let closureIds = [];
    if (scope === 'task') {
        if (!taskId)
            throw new Error('task scope requires taskId');
        const target = team.tasks.find((task) => task.id === taskId);
        if (target === undefined) {
            blockers.push(`task "${taskId}" not found`);
            return { ok: false, tips: [], closureIds: [], failedIds: [], missingIds: [], blockers };
        }
        // The target must be a completed write-kind tip to be deliverable.
        if (!(target.kind === 'implementation' || target.kind === 'repair' || target.kind === 'integration')
            || target.status !== 'completed'
            || target.repository === undefined || target.repository.headSha === undefined) {
            blockers.push(`task "${taskId}" is not a completed repository-bound implementation/repair/integration tip`);
            return { ok: false, tips: [target], closureIds: [taskId], failedIds: [], missingIds: [], blockers };
        }
        tips = [target];
        const byId = new Map(team.tasks.map((task) => [task.id, task]));
        const depClosure = [];
        const stack = [taskId];
        const seen = new Set();
        while (stack.length > 0) {
            const id = stack.pop();
            if (id === undefined || seen.has(id))
                continue;
            seen.add(id);
            depClosure.push(id);
            const task2 = byId.get(id);
            if (task2 === undefined) {
                missingIds.push(id);
                blockers.push(`dependency "${id}" of task "${taskId}" does not exist`);
                continue;
            }
            for (const dependency of task2.dependencies ?? []) {
                if (!seen.has(dependency))
                    stack.push(dependency);
            }
        }
        for (const id of depClosure) {
            const task2 = byId.get(id);
            if (task2 === undefined)
                continue;
            if ((task2.kind === 'implementation' || task2.kind === 'repair' || task2.kind === 'integration')
                && (task2.status === 'failed' || task2.status === 'cancelled')) {
                failedIds.push(id);
                blockers.push(`task "${id}" is ${task2.status}; ${task2.kind} targets cannot be delivered`);
            }
        }
        // A failed review bound to the target blocks the target's delivery.
        for (const task of team.tasks) {
            if (task.kind === 'review' && task.reviewedTaskId === taskId && task.status === 'failed') {
                failedIds.push(task.id);
                blockers.push(`review "${task.id}" of target "${taskId}" failed with verdict ${task.verdict ?? 'unknown'}`);
            }
        }
        closureIds = [...new Set([...depClosure, ...auditClosure(team, [taskId])])];
    }
    else if (scope === 'phase') {
        if (!phase)
            throw new Error('phase scope requires phase');
        tips = team.tasks.filter((task) => task.status === 'completed'
            && WRITE_KINDS.has(taskKindOf(task))
            && task.phase === phase
            && task.repository !== undefined && task.repository.headSha !== undefined);
        if (tips.length === 0) {
            blockers.push(`no completed delivery tips for phase "${phase}"`);
            return { ok: false, tips: [], closureIds: [], failedIds: [], missingIds: [], blockers };
        }
        const depClosure = dependencyClosure(team, tips.map((task) => task.id));
        closureIds = [...new Set([...depClosure, ...auditClosure(team, depClosure)])];
        for (const id of closureIds) {
            const task = team.tasks.find((t) => t.id === id);
            if (task === undefined) {
                missingIds.push(id);
                blockers.push(`dependency "${id}" does not exist`);
                continue;
            }
            if ((task.kind === 'implementation' || task.kind === 'repair' || task.kind === 'integration')
                && task.status === 'failed') {
                failedIds.push(id);
                blockers.push(`task "${id}" is failed; ${task.kind} targets cannot be delivered`);
            }
        }
        // Failed reviews bound to phase tips block the phase delivery.
        const tipIds = new Set(tips.map((task) => task.id));
        for (const task of team.tasks) {
            if (task.kind === 'review' && task.status === 'failed'
                && task.reviewedTaskId !== undefined && tipIds.has(task.reviewedTaskId)) {
                failedIds.push(task.id);
                blockers.push(`review "${task.id}" of phase "${phase}" target "${task.reviewedTaskId}" failed`);
            }
        }
    }
    else {
        // scope === 'team'
        tips = deliveryTipTasks(team);
        if (tips.length === 0) {
            blockers.push('no completed delivery tips for this team');
            return { ok: false, tips: [], closureIds: [], failedIds: [], missingIds: [], blockers };
        }
        const depClosure = dependencyClosure(team, tips.map((task) => task.id));
        closureIds = [...new Set([...depClosure, ...auditClosure(team, depClosure)])];
        for (const id of closureIds) {
            const task = team.tasks.find((t) => t.id === id);
            if (task === undefined) {
                missingIds.push(id);
                blockers.push(`dependency "${id}" does not exist`);
                continue;
            }
            if ((task.kind === 'implementation' || task.kind === 'repair' || task.kind === 'integration')
                && task.status === 'failed') {
                failedIds.push(id);
                blockers.push(`task "${id}" is failed; ${task.kind} targets cannot be delivered`);
            }
        }
    }
    return {
        ok: blockers.length === 0,
        tips,
        closureIds,
        failedIds,
        missingIds,
        blockers,
    };
}
/** Build the full team view reduced to one delivery scope: all fields are
 * preserved, only `tasks` are filtered to the scope closure. */
export function scopedTeamView(team, tips) {
    const closure = new Set(dependencyClosure(team, tips.map((task) => task.id)));
    const auditClosureIds = new Set(auditClosure(team, tips.map((task) => task.id)));
    const ids = new Set([...closure, ...auditClosureIds]);
    return {
        ...team,
        tasks: team.tasks.filter((task) => ids.has(task.id)),
    };
}
/** Paths referenced by the closure tasks (changedPaths + audited actual paths). */
function closurePaths(team, ids) {
    const byId = new Map(team.tasks.map((task) => [task.id, task]));
    const paths = new Set();
    for (const id of ids) {
        const task = byId.get(id);
        if (task === undefined)
            continue;
        for (const path of task.changedPaths ?? [])
            paths.add(path);
        if (task.repository?.actualChangedPaths !== undefined) {
            for (const path of task.repository.actualChangedPaths)
                paths.add(path);
        }
    }
    return [...paths];
}
/** Filter a delivery audit to the paths referenced by the closure tasks. */
export function scopedAudit(team, tips, audit) {
    const ids = new Set(dependencyClosure(team, tips.map((task) => task.id)));
    const auditIds = new Set(auditClosure(team, tips.map((task) => task.id)));
    const allIds = new Set([...ids, ...auditIds]);
    const paths = closurePaths(team, [...allIds]);
    const pathSet = new Set(paths);
    const keep = (entry) => entry !== undefined && entry.path !== undefined && pathSet.has(entry.path);
    return {
        ...(audit.artifacts === undefined ? {} : { artifacts: audit.artifacts.filter(keep) }),
        ...(audit.expandedScope === undefined
            ? {}
            : { expandedScope: audit.expandedScope.filter((entry) => entry.path !== undefined && pathSet.has(entry.path)) }),
        ...(audit.gaps === undefined ? {} : { gaps: [...audit.gaps] }),
        ...(audit.budgetBlockers === undefined ? {} : { budgetBlockers: [...audit.budgetBlockers] }),
    };
}
/**
 * Delivery blockers for a set of tips: union closure, scoped view + scoped
 * audit, then `canDeclareDelivery`. Pure and unit-testable.
 *
 * `canDeclareDelivery` may emit generic blockers (e.g. "no passing review")
 * that do not identify a specific tip; those are filtered out so that only
 * tip-scoped blockers are returned. A failed review bound to a tip blocks
 * that tip and names it.
 */
export function deliveryBlockers(team, tips, audit) {
    const tipIds = new Set(tips.map((task) => task.id));
    if (tipIds.size === 0)
        return ['no delivery tips for this scope'];
    const ids = new Set(dependencyClosure(team, tips.map((task) => task.id)));
    const auditIds = new Set(auditClosure(team, tips.map((task) => task.id)));
    const allIds = new Set([...ids, ...auditIds]);
    for (const id of allIds) {
        const task = team.tasks.find((t) => t.id === id);
        if (task === undefined)
            continue;
        // Every non-tip dependency must be completed (or cancelled); an incomplete
        // dependency blocks delivery of its dependent tip.
        if (task.status !== 'completed' && task.status !== 'cancelled') {
            const isTip = tipIds.has(id);
            if (!isTip) {
                const allDepsDone = task.dependencies.every((dep) => dep === id || team.tasks.some((t) => t.id === dep && (t.status === 'completed' || t.status === 'cancelled')));
                if (!allDepsDone)
                    return [`task "${id}" is ${task.status}; its dependencies are not all completed`];
            }
        }
    }
    const view = scopedTeamView(team, tips);
    const scoped = scopedAudit(team, tips, audit);
    const delivery = canDeclareDelivery(view, scoped);
    const blockers = new Set();
    for (const blocker of delivery.blockers) {
        // Keep only blockers that name a specific tip task id.
        if ([...tipIds].some((id) => blocker.includes(id)))
            blockers.add(blocker);
    }
    // A failed review bound to a tip blocks that tip and names it.
    for (const task of team.tasks) {
        if (task.kind === 'review' && task.status === 'failed'
            && task.reviewedTaskId !== undefined && tipIds.has(task.reviewedTaskId)) {
            blockers.add(`review "${task.id}" of target "${task.reviewedTaskId}" failed with verdict ${task.verdict ?? 'unknown'}`);
        }
    }
    return [...blockers];
}
