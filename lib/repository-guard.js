import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { canDeclareDelivery, classifyChangedPath, normalizeWorkspacePath } from "./quality-gates.js";
import { deliveryTipTasks } from "./delivery-scope.js";
import { resolveDeliveryScope } from "./delivery-scope.js";
import { runTeamPreflight } from "./delivery-preflight.js";
const FULL_SHA = /^[0-9a-f]{40}$/u;
async function git(root, args) {
    return new Promise((done, reject) => {
        execFile('git', ['-C', root, ...args], {
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            if (error !== null) {
                const detail = String(stderr || stdout || error.message).trim();
                reject(new Error(`git ${args.join(' ')} failed in ${root}: ${detail}`));
                return;
            }
            done(stdout.trim());
        });
    });
}
function safeName(value) {
    const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '');
    return cleaned === '' ? 'task' : cleaned.slice(0, 80);
}
function nullSeparated(value) {
    return value.split('\0').map(item => item.trim()).filter(item => item !== '');
}
function sortedUnique(paths) {
    return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
}
/** DSH runtime/state/configuration must never become customer-repository content. */
export function isDshInfrastructurePath(path) {
    const normalized = normalizeWorkspacePath(path);
    if (normalized === undefined)
        return true;
    const segments = normalized.split('/');
    const base = segments[segments.length - 1] ?? '';
    if (segments.some(segment => ['.agent-teams', '.dsh', '.code-security', '.worktree', '.wip-backups'].includes(segment)))
        return true;
    if (['cordis.yml', 'cordis.yaml', 'cordis.patch.yml', 'cordis.patch.yaml'].includes(base.toLowerCase()))
        return true;
    if (/^dsh[.-](?:config|patch|profile|state)/iu.test(base))
        return true;
    if (/^(?:DSH|AGENT[-_]TEAMS)[-_].*\.md$/u.test(base))
        return true;
    const joined = segments.join('/');
    return joined.includes('node_modules/@deepseek-ai/') || joined.includes('node_modules/@nanmicoder/dsh-');
}
/**
 * Resolve a base ref to a full commit without trusting a member-supplied SHA.
 * The repository root and captain workspace offset are retained so declarations
 * remain workspace-relative even when the captain starts in a subdirectory.
 */
export async function resolveRepositoryBase(workspace, baseRef) {
    return resolveRepositoryBaseAt(workspace, baseRef, workspace);
}
/**
 * Resolve the git worktree root of `repositoryPath` and `baseRef^{commit}` to a
 * full 40-char SHA. When `workspace` is inside the root, `workspaceRelative` is
 * the relative POSIX path; otherwise it is `''`. This lets a team bind a
 * repository the captain's session workspace is not inside.
 */
export async function resolveRepositoryBaseAt(repositoryPath, baseRef, workspace) {
    const ref = baseRef.trim();
    if (ref === '')
        throw new Error('base_ref must not be empty');
    if (ref.startsWith('-') || ref.includes('\0'))
        throw new Error('base_ref is not a safe Git ref');
    const root = await realpath(await git(repositoryPath, ['rev-parse', '--show-toplevel']));
    const baseSha = await git(root, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!FULL_SHA.test(baseSha))
        throw new Error(`base_ref ${ref} did not resolve to a full commit SHA`);
    let workspaceRelative = '';
    try {
        const workspaceReal = await realpath(workspace);
        const resolvedRelative = relative(root, workspaceReal).split(/\\/gu).join('/');
        if (resolvedRelative !== '..' && !resolvedRelative.startsWith('../') && resolve(root, resolvedRelative) === workspaceReal) {
            workspaceRelative = resolvedRelative;
        }
    }
    catch {
        // Workspace outside the root: leave workspaceRelative empty.
    }
    return { root, workspaceRelative, baseRef: ref, baseSha };
}
export function worktreeRootFor(team, task, root = process.env.DSH_AGENT_TEAMS_WORKTREE_ROOT ?? join(tmpdir(), 'dsh-agent-teams-worktrees')) {
    return join(root, `${safeName(team.id)}-${team.createdAt}`, safeName(task.id));
}
/** Create or reattach one implementation branch at the exact verified base SHA. */
export async function prepareTaskWorktree(team, task, root) {
    const base = team.repository;
    if (base === undefined) {
        throw new Error(`task ${task.id} needs isolated repository work: recreate the team with base_ref so DSH can verify the base SHA`);
    }
    let preferredRoot;
    let preferredBranch;
    let preferredHead;
    let preferredCommitCount;
    let preferredChanged;
    let preferredAuditedAt;
    if (task.repository !== undefined) {
        const existing = task.repository;
        if (existing.baseSha !== base.baseSha || existing.root !== base.root) {
            throw new Error(`task ${task.id} worktree base differs from the team's verified base`);
        }
        let exists = false;
        try {
            const info = await stat(existing.worktreeRoot);
            exists = info.isDirectory();
        }
        catch {
            exists = false;
        }
        if (exists) {
            const actualRoot = await realpath(await git(existing.worktreeRoot, ['rev-parse', '--show-toplevel']));
            if (actualRoot !== await realpath(existing.worktreeRoot))
                throw new Error(`task ${task.id} worktree root is not canonical`);
            await git(existing.worktreeRoot, ['merge-base', '--is-ancestor', base.baseSha, 'HEAD']);
            return existing;
        }
        // The bound directory disappeared: clear the stale binding and reattach at the same path.
        preferredRoot = existing.worktreeRoot;
        preferredBranch = existing.branch;
        preferredHead = existing.headSha;
        preferredCommitCount = existing.commitCount;
        preferredChanged = existing.actualChangedPaths;
        preferredAuditedAt = existing.auditedAt;
        task.repository = undefined;
    }
    const worktreeRoot = preferredRoot ?? worktreeRootFor(team, task, root);
    const branch = preferredBranch ?? `agent-teams/${safeName(team.id)}/${safeName(task.id)}`;
    const worktreePath = join(worktreeRoot, base.workspaceRelative);
    await git(base.root, ['worktree', 'prune']).catch(() => '');
    let branchExists = true;
    try {
        await git(base.root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    }
    catch {
        branchExists = false;
    }
    if (branchExists) {
        await git(base.root, ['merge-base', '--is-ancestor', base.baseSha, branch]);
        await git(base.root, ['worktree', 'add', worktreeRoot, branch]);
        // Reattaching an existing branch keeps its commits; the verified base must
        // be an ancestor of its HEAD.
        await git(worktreeRoot, ['merge-base', '--is-ancestor', base.baseSha, 'HEAD']);
    }
    else {
        await git(base.root, ['worktree', 'add', '-b', branch, worktreeRoot, base.baseSha]);
        const newHeadSha = await git(worktreeRoot, ['rev-parse', 'HEAD']);
        if (newHeadSha !== base.baseSha) {
            throw new Error(`task ${task.id} new worktree HEAD ${newHeadSha} is not verified base ${base.baseSha}`);
        }
    }
    const currentHead = await git(worktreeRoot, ['rev-parse', 'HEAD']);
    if (preferredHead !== undefined && currentHead === preferredHead) {
        return {
            ...base,
            worktreeRoot,
            worktreePath,
            branch,
            headSha: preferredHead,
            ...preferredCommitCount === undefined ? {} : { commitCount: preferredCommitCount },
            ...preferredChanged === undefined ? {} : { actualChangedPaths: preferredChanged },
            ...preferredAuditedAt === undefined ? {} : { auditedAt: preferredAuditedAt },
        };
    }
    return { ...base, worktreeRoot, worktreePath, branch };
}
/** Reuse the implementation worktree for repair; reviewers/testers read the same bytes. */
export function inheritedTaskRepository(team, task) {
    const sourceId = task.sourceTaskId ?? task.reviewedTaskId ?? task.findingSourceTaskIds?.[0];
    if (sourceId === undefined)
        return undefined;
    const source = team.tasks.find(candidate => candidate.id === sourceId);
    return source?.repository === undefined ? undefined : { ...source.repository };
}
/** Single source of truth for auditing/verdict binding: isolated worktree first, workspace fallback. */
export function resolveAuditRoot(workspace, team, task) {
    if (task?.repository?.worktreePath !== undefined && task.repository.worktreePath !== '') {
        return task.repository.worktreePath;
    }
    if (task !== undefined) {
        const inherited = inheritedTaskRepository(team, task);
        if (inherited?.worktreePath !== undefined && inherited.worktreePath !== '') {
            return inherited.worktreePath;
        }
    }
    const bound = team.tasks.find(item => item.repository?.worktreePath !== undefined && item.repository.worktreePath !== '');
    return bound?.repository?.worktreePath ?? workspace;
}
function workspacePath(repository, repoPath) {
    const normalized = normalizeWorkspacePath(repoPath);
    if (normalized === undefined)
        return undefined;
    const prefix = repository.workspaceRelative;
    if (prefix === '')
        return normalized;
    if (normalized === prefix)
        return '';
    if (!normalized.startsWith(`${prefix}/`))
        return undefined;
    return normalized.slice(prefix.length + 1);
}
/** Pure declaration/diff/scope comparison, shared by completion and delivery. */
export function compareRepositoryChanges(repository, actualRepoPaths, declaredWorkspacePaths, inScope = [], outOfScope = []) {
    const blockers = [];
    const actual = [];
    for (const repoPath of actualRepoPaths) {
        if (isDshInfrastructurePath(repoPath))
            blockers.push(`DSH infrastructure path is forbidden in a customer change: ${repoPath}`);
        const path = workspacePath(repository, repoPath);
        if (path === undefined || path === '') {
            blockers.push(`change is outside the task workspace: ${repoPath}`);
            continue;
        }
        actual.push(path);
        if (isDshInfrastructurePath(path))
            blockers.push(`DSH infrastructure path is forbidden in a customer change: ${path}`);
        const classification = classifyChangedPath(path, inScope, outOfScope);
        if (classification !== 'in_scope')
            blockers.push(`actual Git path ${path} is ${classification.replaceAll('_', ' ')}`);
    }
    const normalizedDeclared = declaredWorkspacePaths.map(path => normalizeWorkspacePath(path));
    if (normalizedDeclared.some(path => path === undefined))
        blockers.push('declared changedPaths contain an invalid path');
    const declared = sortedUnique(normalizedDeclared.filter((path) => path !== undefined));
    const observed = sortedUnique(actual);
    const missing = observed.filter(path => !declared.includes(path));
    const invented = declared.filter(path => !observed.includes(path));
    if (missing.length > 0)
        blockers.push(`declared changedPaths omit actual Git changes: ${missing.join(', ')}`);
    if (invented.length > 0)
        blockers.push(`declared changedPaths are absent from the real Git diff: ${invented.join(', ')}`);
    return { blockers: sortedUnique(blockers), actualChangedPaths: observed };
}
/**
 * Compute committed + staged + unstaged + untracked changes against baseSha.
 * No report text, declared commit count, or artifact digest is trusted as a
 * substitute for this server-side Git query.
 */
export async function auditTaskWorktree(task, declaredWorkspacePaths = task.changedPaths ?? []) {
    const repository = task.repository;
    if (repository === undefined)
        throw new Error(`task ${task.id} has no isolated worktree binding`);
    const root = repository.worktreeRoot;
    const headSha = await git(root, ['rev-parse', 'HEAD']);
    if (!FULL_SHA.test(headSha))
        throw new Error(`task ${task.id} HEAD is not a full SHA`);
    await git(root, ['merge-base', '--is-ancestor', repository.baseSha, headSha]);
    const committedAndWorking = nullSeparated(await git(root, ['diff', '--name-only', '-z', repository.baseSha, '--']));
    const untracked = nullSeparated(await git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
    const actualRepoPaths = sortedUnique([...committedAndWorking, ...untracked]);
    const comparison = compareRepositoryChanges(repository, actualRepoPaths, declaredWorkspacePaths, task.inScope, task.outOfScope);
    const commitCount = Number(await git(root, ['rev-list', '--count', `${repository.baseSha}..HEAD`]));
    if (!Number.isSafeInteger(commitCount) || commitCount < 0)
        throw new Error(`task ${task.id} commit count is invalid`);
    const blockers = [...comparison.blockers];
    if (repository.headSha !== undefined && repository.headSha !== headSha) {
        blockers.push(`HEAD changed after the recorded repository audit (${repository.headSha} -> ${headSha})`);
    }
    if (repository.commitCount !== undefined && repository.commitCount !== commitCount) {
        blockers.push(`commit count changed after the recorded repository audit (${repository.commitCount} -> ${commitCount})`);
    }
    return {
        ok: blockers.length === 0,
        blockers: sortedUnique(blockers),
        baseSha: repository.baseSha,
        headSha,
        commitCount,
        actualChangedPaths: comparison.actualChangedPaths,
    };
}
const WRITE_KINDS = new Set(['implementation', 'repair']);
const READ_KINDS = new Set(['review', 'verification', 'requirements', 'repair']);
/**
 * Bind an isolated worktree when the team has a verified base.
 * Repair and review reuse the source task's worktree; implementation creates one.
 * Teams without `repository` are unchanged.
 */
export async function ensureTaskWorktree(team, task) {
    const kind = task.kind ?? 'work';
    if (team.repository === undefined && task.repository === undefined)
        return;
    if (task.repository === undefined && READ_KINDS.has(kind)) {
        const inherited = inheritedTaskRepository(team, task);
        if (inherited !== undefined) {
            // A repair/review inherits the worktree bytes, not the source task's
            // completed audit receipt: its own completion must record the HEAD it
            // produced. Keeping the source headSha would reject the repair commit as
            // "HEAD changed after the recorded repository audit".
            task.repository = {
                ...inherited,
                headSha: undefined,
                commitCount: undefined,
                actualChangedPaths: undefined,
                auditedAt: undefined,
            };
        }
    }
    if (!WRITE_KINDS.has(kind) || team.repository === undefined)
        return;
    if (kind === 'repair' && task.repository !== undefined) {
        // A repair inherits the worktree bytes from its source, not the source's
        // completed audit receipt. Its own completion records the HEAD it produced.
        task.repository = {
            ...task.repository,
            headSha: undefined,
            commitCount: undefined,
            actualChangedPaths: undefined,
            auditedAt: undefined,
        };
    }
    task.repository = await prepareTaskWorktree(team, task);
}
/** Re-audit every completed implementation/repair before claiming delivery. */
export async function auditTeamRepositories(team) {
    const blockers = [];
    // Audit the current delivery tips only: a completed repair supersedes the
    // implementation it fixed, whose recorded HEAD intentionally predates the
    // repair commit. Auditing the old task would block every repaired delivery.
    for (const task of deliveryTipTasks(team)) {
        if (task.repository === undefined) {
            blockers.push(`${task.id} has no verified repository audit`);
            continue;
        }
        try {
            const audit = await auditTaskWorktree(task, task.repository.actualChangedPaths ?? task.changedPaths ?? []);
            blockers.push(...audit.blockers.map(blocker => `${task.id}: ${blocker}`));
            if (task.repository.auditedAt === undefined)
                blockers.push(`${task.id} has no completion-time repository audit`);
        }
        catch (error) {
            blockers.push(`${task.id}: repository audit failed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return blockers;
}
export async function verifyDeliveryRepository(task, options = {}) {
    const repo = task.repository;
    if (repo === undefined) {
        return {
            ok: false,
            blockers: [`${task.id} has no isolated worktree binding`],
            commitCount: 0,
            clean: false,
            changedPaths: [],
        };
    }
    const audit = await auditTaskWorktree(task, repo.actualChangedPaths ?? task.changedPaths ?? []);
    const blockers = [...audit.blockers];
    const porcelain = await git(repo.worktreeRoot, ['status', '--porcelain']);
    const clean = porcelain === '';
    if (options.cleanRequired !== false && !clean) {
        blockers.push(`${task.id}: worktree has uncommitted changes; commit inside the isolated worktree before delivery`);
    }
    if (options.requireCommits !== false && audit.commitCount < 1) {
        blockers.push(`${task.id}: worktree has 0 commits ahead of base ${repo.baseSha.slice(0, 8)}`);
    }
    if (options.expectedHeadSha !== undefined && options.expectedHeadSha !== '' && options.expectedHeadSha !== audit.headSha) {
        blockers.push(`${task.id}: expected commit ${options.expectedHeadSha} does not match audited worktree HEAD ${audit.headSha}`);
    }
    const committedDiffPaths = nullSeparated(await git(repo.worktreeRoot, ['diff', '--name-only', '-z', `${repo.baseSha}..${audit.headSha}`, '--']));
    const committedCheck = compareRepositoryChanges(repo, committedDiffPaths, task.changedPaths ?? audit.actualChangedPaths, task.inScope, task.outOfScope);
    for (const blocker of committedCheck.blockers) {
        if (!blockers.includes(blocker))
            blockers.push(blocker);
    }
    return {
        ok: blockers.length === 0,
        blockers: sortedUnique(blockers),
        baseSha: audit.baseSha,
        headSha: audit.headSha,
        branch: repo.branch,
        worktreeRoot: repo.worktreeRoot,
        commitCount: audit.commitCount,
        clean,
        changedPaths: audit.actualChangedPaths,
    };
}
async function execGh(cwd, args) {
    return new Promise((done, reject) => {
        execFile('gh', [...args], {
            cwd,
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            if (error !== null) {
                reject(new Error(`gh ${args.join(' ')} failed: ${String(stderr || stdout || error.message).trim()}`));
                return;
            }
            done(stdout.trim());
        });
    });
}
function errorMessage(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
/**
 * Single controlled delivery path for AgentTeams.
 * Verifies delivery gates, repository audits, commit/base ancestry, and
 * review-to-commit binding before pushing only the audited worktree commit.
 */
export async function deliverTeamWorktree(team, audit, options = {}) {
    const blockers = [];
    const warnings = [];
    // ── Resolve targets ----------------------------------------------------
    const selection = {
        scope: options.scope ?? 'team',
        taskId: options.taskId,
        phase: options.phase,
        taskIds: options.taskIds,
    };
    const scopeResult = resolveDeliveryScope(team, selection);
    if (scopeResult.ok === false && scopeResult.tips.length === 0) {
        blockers.push(...scopeResult.blockers);
        return {
            ok: false,
            status: 'blocked',
            blockers: sortedUnique(blockers),
            warnings,
            commitCount: 0,
            changedPaths: [],
            targets: [],
        };
    }
    // ── Preflight ----------------------------------------------------------
    if (options.preflight !== false && team.repository !== undefined) {
        try {
            const root = team.repository.root;
            const remote = options.remote?.trim() || 'origin';
            const preflight = await runTeamPreflight(undefined, team, {
                workspace: root,
                remote,
                checkRemote: true,
                checkModels: false,
            });
            for (const blocker of preflight.blockers)
                blockers.push(blocker);
            for (const check of preflight.checks) {
                if (!check.ok)
                    warnings.push(`preflight ${check.id}: ${check.detail}`);
            }
        }
        catch (error) {
            warnings.push(`preflight skipped: ${errorMessage(error)}`);
        }
    }
    if (blockers.length > 0) {
        return {
            ok: false,
            status: 'blocked',
            blockers: sortedUnique(blockers),
            warnings,
            commitCount: 0,
            changedPaths: [],
            targets: [],
        };
    }
    // ── Per-target delivery (independent, continue on failure) -------------
    const targets = [];
    let anyDelivered = false;
    let anyFailed = false;
    const priorById = new Map(options.priorRecords?.map((r) => [r.id, r]) ?? []);
    for (const targetTask of scopeResult.tips) {
        const recordId = `${selection.scope}:${targetTask.id}`;
        const prior = priorById.get(recordId);
        const targetBlockers = [];
        let pushed = false;
        let prUrl;
        let status = 'blocked';
        let baseSha;
        let headSha;
        let branch;
        let commitCount = 0;
        let changedPaths = [];
        const steps = [];
        const persistRecord = async (stat, detail) => {
            const deliveryRecord = {
                id: recordId,
                scope: selection.scope,
                taskIds: [targetTask.id],
                phase: selection.phase,
                branch: branch ?? prior?.branch ?? undefined,
                remote: options.remote ?? prior?.remote ?? undefined,
                baseSha,
                headSha,
                pushedSha: pushed ? headSha : prior?.pushedSha,
                prUrl: prUrl ?? prior?.prUrl ?? undefined,
                status: stat,
                steps,
                blockers: targetBlockers.length > 0 ? targetBlockers : prior?.blockers ?? [],
                createdAt: prior?.createdAt ?? Date.now(),
                updatedAt: Date.now(),
                ...(detail !== undefined ? {} : {}),
            };
            if (options.onDeliveryRecord !== undefined) {
                try {
                    await options.onDeliveryRecord(deliveryRecord);
                }
                catch (error) {
                    warnings.push(`delivery record persist failed for ${targetTask.id}: ${errorMessage(error)}`);
                }
            }
        };
        // ── Each target gets its own task-scoped closure so a failed review on
        // one tip never blocks another tip. -----------------------------------
        const targetScope = resolveDeliveryScope(team, { scope: 'task', taskId: targetTask.id });
        const targetClosureIds = targetScope.closureIds;
        const recordStep = (name, stat, detail, sha, url) => {
            steps.push({ name, status: stat, at: Date.now(), ...(detail !== undefined ? { detail } : {}), ...(sha !== undefined ? { sha } : {}), ...(url !== undefined ? { url } : {}) });
        };
        recordStep('preflight', 'completed');
        await persistRecord('planned');
        // ── 1. Verify repository ----------------------------------------------
        const repo = targetTask.repository;
        if (repo === undefined) {
            targetBlockers.push(`${targetTask.id} has no isolated worktree binding`);
            status = 'blocked';
            recordStep('repository', 'failed', targetBlockers.join('; '));
            await persistRecord('failed');
            targets.push({ taskId: targetTask.id, status, pushed: false, prUrl, blockers: targetBlockers, commitCount: 0, changedPaths: [] });
            anyFailed = true;
            continue;
        }
        branch = repo.branch;
        const verification = await verifyDeliveryRepository(targetTask, {
            expectedHeadSha: options.expectedHeadSha,
            requireCommits: true,
            cleanRequired: true,
        });
        baseSha = verification.baseSha;
        headSha = verification.headSha;
        commitCount = verification.commitCount;
        changedPaths = verification.changedPaths;
        targetBlockers.push(...verification.blockers);
        if (targetBlockers.length > 0) {
            status = 'blocked';
            recordStep('repository', 'failed', targetBlockers.join('; '));
            await persistRecord('failed');
            targets.push({ taskId: targetTask.id, branch, headSha, baseSha, commitCount, changedPaths, status, pushed: false, prUrl, blockers: targetBlockers });
            anyFailed = true;
            continue;
        }
        recordStep('repository', 'completed', `HEAD ${headSha}`, headSha);
        await persistRecord('ready');
        // ── 2. Evaluate scoped gates ------------------------------------------
        let targetAudit = audit;
        if (options.auditFor !== undefined) {
            try {
                targetAudit = await options.auditFor(targetTask);
            }
            catch (error) {
                warnings.push(`audit for ${targetTask.id} unavailable: ${errorMessage(error)}`);
            }
        }
        const view = {
            ...team,
            tasks: team.tasks.filter((task) => targetClosureIds.includes(task.id)),
        };
        // Include artifact paths from all closure tasks (review artifacts may live
        // outside changedPaths).
        const closurePaths = new Set(changedPaths);
        for (const id of targetClosureIds) {
            const task = team.tasks.find((t) => t.id === id);
            if (task === undefined)
                continue;
            for (const p of task.changedPaths ?? [])
                closurePaths.add(p);
            for (const artifact of task.reviewedArtifacts ?? [])
                closurePaths.add(artifact.path);
            if (task.repository?.actualChangedPaths !== undefined) {
                for (const p of task.repository.actualChangedPaths)
                    closurePaths.add(p);
            }
        }
        const scoped = {
            ...targetAudit,
            artifacts: targetAudit.artifacts?.filter((a) => closurePaths.has(a.path)),
            expandedScope: targetAudit.expandedScope?.filter((e) => closurePaths.has(e.path)),
        };
        const gate = canDeclareDelivery(view, scoped);
        targetBlockers.push(...gate.blockers);
        recordStep('gates', gate.ok ? 'completed' : 'failed', gate.blockers.length > 0 ? gate.blockers.join('; ') : undefined);
        // Review/verification lineage requirement for this target.
        const hasPassingReview = team.tasks.some((task) => task.kind === 'review'
            && task.status === 'completed'
            && task.verdict === 'pass'
            && (task.reviewedTaskId === targetTask.id || task.reviewedHeadSha === headSha));
        if (!hasPassingReview) {
            const hasAnyReview = team.tasks.some((task) => (task.kind === 'review' || task.kind === 'verification')
                && task.status === 'completed'
                && task.reviewedTaskId === targetTask.id);
            if (!hasAnyReview) {
                targetBlockers.push(`${targetTask.id}: no completed review/verification for this target lineage`);
            }
        }
        if (targetBlockers.length > 0) {
            status = 'blocked';
            recordStep('gates', 'failed', targetBlockers.join('; '));
            await persistRecord('failed');
            targets.push({ taskId: targetTask.id, branch, headSha, baseSha, commitCount, changedPaths, status, pushed: false, prUrl, blockers: targetBlockers });
            anyFailed = true;
            continue;
        }
        // ── 3. Idempotent push ------------------------------------------------
        recordStep('push', 'pending');
        await persistRecord('pushing');
        const remote = options.remote?.trim() || 'origin';
        const targetBranch = repo.branch;
        const targetHead = headSha;
        let remoteHeadSha;
        try {
            const remoteLine = await git(repo.root, ['ls-remote', remote, `refs/heads/${targetBranch}`]);
            remoteHeadSha = remoteLine.split(/\s+/u)[0] || undefined;
        }
        catch {
            remoteHeadSha = undefined;
        }
        if (remoteHeadSha === targetHead) {
            pushed = true;
            recordStep('push', 'completed', `remote already at ${targetHead.slice(0, 8)}`, targetHead);
        }
        else if (remoteHeadSha === undefined || remoteHeadSha === '') {
            try {
                await git(repo.root, ['push', remote, `${targetHead}:refs/heads/${targetBranch}`]);
                const verifyLine = await git(repo.root, ['ls-remote', remote, `refs/heads/${targetBranch}`]);
                const pushedSha = verifyLine.split(/\s+/u)[0] || '';
                if (pushedSha !== targetHead) {
                    targetBlockers.push(`remote ${remote} refs/heads/${targetBranch} is "${pushedSha}", expected "${targetHead}"`);
                    status = 'blocked';
                    recordStep('push', 'failed', targetBlockers.join('; '));
                    await persistRecord('failed');
                    targets.push({ taskId: targetTask.id, branch, headSha, baseSha, commitCount, changedPaths, status, pushed: false, prUrl, blockers: targetBlockers });
                    anyFailed = true;
                    continue;
                }
                pushed = true;
                recordStep('push', 'completed', `pushed ${targetHead.slice(0, 8)}`, targetHead);
            }
            catch (error) {
                targetBlockers.push(`push failed: ${errorMessage(error)}`);
                status = 'blocked';
                recordStep('push', 'failed', targetBlockers.join('; '));
                await persistRecord('failed');
                targets.push({ taskId: targetTask.id, branch, headSha, baseSha, commitCount, changedPaths, status, pushed: false, prUrl, blockers: targetBlockers });
                anyFailed = true;
                continue;
            }
        }
        else {
            targetBlockers.push(`remote ${remote} refs/heads/${targetBranch} is at ${remoteHeadSha}, expected ${targetHead}`);
            status = 'blocked';
            recordStep('push', 'failed', targetBlockers.join('; '));
            await persistRecord('failed');
            targets.push({ taskId: targetTask.id, branch, headSha, baseSha, commitCount, changedPaths, status, pushed: false, prUrl, blockers: targetBlockers });
            anyFailed = true;
            continue;
        }
        // ── 4. PR creation (resumable) ----------------------------------------
        if (targetBlockers.length === 0 && options.createPr === true) {
            recordStep('pull_request', 'pending');
            await persistRecord('pushed');
            let existingPrUrl;
            if (prior?.prUrl !== undefined) {
                existingPrUrl = prior.prUrl;
                try {
                    await execGh(repo.root, ['pr', 'view', prior.prUrl, '--json', 'state']);
                }
                catch { /* fall through to list */ }
            }
            else if (prUrl !== undefined) {
                existingPrUrl = prUrl;
            }
            if (existingPrUrl === undefined) {
                try {
                    const list = await execGh(repo.root, ['pr', 'list', '--head', targetBranch, '--state', 'open', '--json', 'url']);
                    const parsed = JSON.parse(list);
                    if (Array.isArray(parsed) && parsed.length > 0) {
                        existingPrUrl = parsed[0].url;
                    }
                }
                catch { /* no open PR */ }
            }
            if (existingPrUrl !== undefined) {
                prUrl = existingPrUrl;
                recordStep('pull_request', 'completed', `reused ${prUrl}`, undefined, prUrl);
            }
            else {
                try {
                    const baseBranch = (options.baseBranch?.trim() || repo.baseRef).replace(/^origin\//u, '');
                    const title = options.title?.trim() || team.name;
                    const body = options.body?.trim() || `Verified AgentTeams delivery from ${targetBranch} (${targetHead}).`;
                    prUrl = await execGh(repo.root, ['pr', 'create', '--base', baseBranch, '--head', targetBranch, '--title', title, '--body', body]);
                    recordStep('pull_request', 'completed', `created ${prUrl}`, undefined, prUrl);
                }
                catch (error) {
                    targetBlockers.push(`PR creation failed: ${errorMessage(error)}`);
                    status = 'blocked';
                    recordStep('pull_request', 'failed', targetBlockers.join('; '));
                    // Push succeeded; mark as partial so a retry only does PR.
                    await persistRecord('partial');
                    targets.push({ taskId: targetTask.id, branch, headSha, baseSha, commitCount, changedPaths, status: 'blocked', pushed: true, prUrl: undefined, blockers: targetBlockers });
                    anyDelivered = true;
                    anyFailed = true;
                    continue;
                }
            }
        }
        // ── Finalize target ---------------------------------------------------
        if (targetBlockers.length > 0) {
            status = 'blocked';
            anyFailed = true;
        }
        else if (options.dryRun === true) {
            status = 'ready';
            anyDelivered = true;
        }
        else if (pushed === true && (options.createPr !== true || prUrl !== undefined)) {
            status = 'delivered';
            anyDelivered = true;
        }
        else if (pushed === true && options.createPr === true && prUrl === undefined) {
            status = 'blocked';
            targetBlockers.push('push succeeded but PR creation did not complete');
            anyFailed = true;
        }
        await persistRecord(status);
        targets.push({
            taskId: targetTask.id,
            branch,
            headSha,
            baseSha,
            commitCount,
            changedPaths,
            status,
            pushed,
            prUrl,
            blockers: targetBlockers,
        });
    }
    // ── Aggregate result ----------------------------------------------------
    const allBlockers = targets.flatMap((t) => t.blockers);
    let finalStatus;
    if (options.dryRun === true) {
        finalStatus = allBlockers.length > 0 ? 'blocked' : 'ready';
    }
    else if (anyDelivered && !anyFailed) {
        finalStatus = 'delivered';
    }
    else if (anyDelivered && anyFailed) {
        finalStatus = 'partial';
    }
    else {
        finalStatus = 'blocked';
    }
    const ok = finalStatus !== 'blocked';
    const first = targets[0];
    const entry = {
        ok,
        status: finalStatus,
        blockers: sortedUnique([...blockers, ...allBlockers]),
        warnings,
        commitCount: first?.commitCount ?? 0,
        changedPaths: first?.changedPaths ?? [],
        targets,
    };
    if (first !== undefined && team.repository !== undefined) {
        entry.baseRef = first.baseSha !== undefined ? team.repository.baseRef : undefined;
        entry.baseSha = first.baseSha;
        entry.branch = first.branch;
        entry.headSha = first.headSha;
        entry.worktreeRoot = team.repository.root;
        entry.changedPaths = first.changedPaths;
        entry.pushed = first.pushed;
        entry.prUrl = first.prUrl;
    }
    return entry;
}
