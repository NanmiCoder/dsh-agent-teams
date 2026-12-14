/**
 * Team recovery: repair repository binding and worktree without deleting the
 * team; tasks and team id are preserved.
 * @module dsh-agent-teams/team-recovery
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { inheritedTaskRepository, prepareTaskWorktree, resolveRepositoryBaseAt, } from "./repository-guard.js";
import { PROCESS_RUNTIME_OWNER_ID } from "./state.js";
function errorMessage(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
const defaultGit = async (root, args) => new Promise((done, reject) => {
    execFile('git', ['-C', root, ...args], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
    }, (error, stdout, stderr) => {
        if (error !== null) {
            reject(new Error(`git ${args.join(' ')} failed in ${root}: ${String(stderr || stdout || error.message).trim()}`));
            return;
        }
        done(stdout.trim());
    });
});
export async function recoverTeam(deps, stateRoot, team, request) {
    const blockers = [];
    const checks = [];
    const changed = [];
    const next = { ...team };
    let dryRun = request.dryRun === true;
    const recordChange = (field) => {
        if (!dryRun)
            changed.push(field);
    };
    // ── Bind / rebind repository ──────────────────────────────────────────
    if (request.repositoryPath !== undefined || request.baseRef !== undefined) {
        const repositoryPath = request.repositoryPath ?? next.repository?.root ?? '.';
        const baseRef = request.baseRef ?? next.repository?.baseRef;
        if (!baseRef) {
            blockers.push('recovery needs base_ref to bind a repository');
        }
        else {
            try {
                const resolved = await resolveRepositoryBaseAt(repositoryPath, baseRef, repositoryPath);
                const hasCompletedImplementation = team.tasks.some((task) => (task.kind === 'implementation' || task.kind === 'repair' || task.kind === 'integration')
                    && task.status === 'completed');
                if (hasCompletedImplementation && next.repository !== undefined
                    && resolved.baseSha !== next.repository.baseSha) {
                    blockers.push(`repository base_ref cannot change after completed implementation/repair work: ${next.repository.baseSha.slice(0, 8)} → ${resolved.baseSha.slice(0, 8)}`);
                }
                else {
                    const repository = {
                        ...next.repository,
                        ...resolved,
                        root: resolved.root,
                        baseRef,
                        baseSha: resolved.baseSha,
                        workspaceRelative: resolved.workspaceRelative,
                        worktreeRoot: next.repository?.worktreeRoot ?? resolved.root,
                        worktreePath: next.repository?.worktreePath ?? resolved.root,
                        branch: next.repository?.branch ?? '',
                    };
                    next.repository = repository;
                    recordChange('repository');
                    checks.push({
                        id: 'repository.bound',
                        ok: true,
                        required: true,
                        detail: `bound ${repositoryPath}@${baseRef} → ${resolved.baseSha.slice(0, 8)}`,
                    });
                }
            }
            catch (error) {
                blockers.push(`repository bind failed: ${errorMessage(error)}`);
                checks.push({
                    id: 'repository.bound',
                    ok: false,
                    required: true,
                    detail: errorMessage(error),
                });
            }
        }
    }
    // Clear non-completed task repository bindings when the base changes.
    if (next.repository !== undefined && request.baseRef !== undefined && !dryRun) {
        for (const task of next.tasks) {
            if (task.status === 'completed')
                continue;
            if (task.repository !== undefined) {
                task.repository = undefined;
                recordChange(`task:${task.id}.repository cleared`);
            }
        }
    }
    // ── Recreate / repair worktrees ───────────────────────────────────────
    if (request.recreateWorktrees === true && next.repository !== undefined && !dryRun) {
        for (const task of next.tasks) {
            if (task.kind !== 'implementation' && task.kind !== 'repair')
                continue;
            if (task.status !== 'pending' && task.status !== 'claimed' && task.status !== 'in_progress')
                continue;
            const repo = task.repository ?? inheritedTaskRepository(next, task);
            if (repo === undefined)
                continue;
            let worktreeMissing = false;
            try {
                await stat(repo.worktreeRoot);
            }
            catch {
                worktreeMissing = true;
            }
            if (worktreeMissing || repo.worktreeRoot !== resolvedRepositoryRoot(next.repository)) {
                try {
                    const binding = await prepareTaskWorktree(next, task);
                    task.repository = binding;
                    recordChange(`task:${task.id}.worktree recreated`);
                    checks.push({
                        id: `worktree.${task.id}`,
                        ok: true,
                        required: false,
                        detail: `recreated worktree at ${binding.worktreeRoot}`,
                    });
                }
                catch (error) {
                    blockers.push(`worktree recreate failed for ${task.id}: ${errorMessage(error)}`);
                    checks.push({
                        id: `worktree.${task.id}`,
                        ok: false,
                        required: false,
                        detail: errorMessage(error),
                    });
                }
            }
        }
    }
    // ── Repair sessions ───────────────────────────────────────────────────
    if (request.repairSessions === true && !dryRun) {
        for (const member of next.members) {
            if (member.spawnError !== undefined) {
                member.spawnError = undefined;
                recordChange(`member:${member.name}.spawnError cleared`);
            }
        }
        if (next.runtimeControl !== undefined && next.runtimeControl.ownerId !== PROCESS_RUNTIME_OWNER_ID) {
            next.runtimeControl = {
                ...next.runtimeControl,
                status: 'paused',
                ownerId: PROCESS_RUNTIME_OWNER_ID,
                revision: next.runtimeControl.revision + 1,
                epoch: next.runtimeControl.epoch + 1,
                updatedAt: Date.now(),
            };
            recordChange('runtimeControl paused');
            checks.push({
                id: 'sessions.repaired',
                ok: true,
                required: false,
                detail: 'stale runtime owner cleared; resume path will revive members',
            });
        }
    }
    // ── Reset delivery ────────────────────────────────────────────────────
    if (request.resetDelivery === true && next.deliveries !== undefined && !dryRun) {
        for (const record of next.deliveries) {
            if (record.pushedSha !== undefined || record.prUrl !== undefined || record.status === 'failed') {
                record.blockers = [...(record.blockers ?? []), `reset at recovery: ${request.reason}`];
                record.status = 'failed';
                record.updatedAt = Date.now();
                recordChangedDelivery(record);
            }
        }
        recordChange('deliveries reset');
    }
    // ── Persist ───────────────────────────────────────────────────────────
    if (dryRun) {
        return {
            ok: blockers.length === 0,
            teamId: next.id,
            changed,
            blockers,
            checks,
        };
    }
    if (changed.length > 0) {
        next.checkpoint = { at: Date.now(), revision: (next.checkpoint?.revision ?? 0) + 1, completedTaskIds: [], openTaskIds: [], headShas: {}, deliveryId: next.deliveries?.[0]?.id };
        await deps.writeTeam(stateRoot, next);
        await deps.emitEvent({
            type: 'agent-teams/team-recovered',
            teamId: next.id,
            reason: request.reason,
            changes: changed,
        });
    }
    return {
        ok: blockers.length === 0,
        teamId: next.id,
        changed,
        blockers,
        checks,
    };
}
function resolvedRepositoryRoot(repository) {
    return repository?.root;
}
function recordChangedDelivery(record) {
    // no-op placeholder; the caller owns persistence
}
/**
 * Rebinding: refuse base_ref change when completed implementation/repair work
 * exists; otherwise update path/branch/worktreeReference. Returns `team` with
 * updated repository.
 */
export function repairRepositoryBinding(team, request) {
    const blockers = [];
    const repairs = [];
    const next = { ...team };
    const repo = next.repository;
    const baseRef = request.baseRef ?? repo?.baseRef;
    if (!baseRef) {
        blockers.push('repository bind needs base_ref');
    }
    else if (repo !== undefined && baseRef !== repo.baseRef) {
        const hasCompletedWork = team.tasks.some((task) => (task.kind === 'implementation' || task.kind === 'repair' || task.kind === 'integration')
            && task.status === 'completed');
        if (hasCompletedWork) {
            blockers.push(`repository base_ref cannot be changed after completed implementation/repair work: ${repo.baseRef} → ${baseRef}`);
        }
    }
    if (blockers.length === 0 && repo !== undefined && (request.repositoryPath || request.worktreePath || request.branch)) {
        next.repository = {
            ...repo,
            ...(request.repositoryPath ? { root: request.repositoryPath } : {}),
            ...(request.worktreePath ? { worktreePath: request.worktreePath } : {}),
            ...(request.branch ? { branch: request.branch } : {}),
        };
        repairs.push('repository path/branch/worktree updated');
    }
    return { ok: blockers.length === 0, blockers, repairs, team: next };
}
/**
 * Rebind a single task's repository when the team-level base changed but the
 * task is not completed.
 */
export function repairTaskRepository(team, taskId) {
    const blockers = [];
    const next = { ...team };
    const task = next.tasks.find(t => t.id === taskId);
    if (task === undefined) {
        blockers.push(`task ${taskId} not found`);
        return { ok: false, blockers, team: next };
    }
    if (task.status === 'completed') {
        return { ok: true, blockers: [], team: next };
    }
    if (task.repository !== undefined && next.repository !== undefined
        && (task.repository.baseSha !== next.repository.baseSha || task.repository.root !== next.repository.root)) {
        task.repository = undefined;
        blockers.push(`task ${taskId} repository cleared because base changed`);
    }
    return { ok: true, blockers, team: next };
}
