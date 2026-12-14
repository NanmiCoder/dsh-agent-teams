/**
 * Preflight validation for delivery.
 *
 * Reports repository, worktree writability, remote access, GitHub auth and
 * model routes before a team starts or before delivery. Never throws: a failed
 * check becomes a blocker and `ok` is false only when a required check failed.
 * @module dsh-agent-teams/delivery-preflight
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
function errorMessage(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
function git(root, args, timeoutMs = 20_000) {
    return new Promise((done, reject) => {
        const proc = execFile('git', ['-C', root, ...args], {
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
            timeout: timeoutMs,
        }, (error, stdout, stderr) => {
            if (error !== null) {
                reject(new Error(`git ${args.join(' ')} failed in ${root}: ${String(stderr || stdout || error.message).trim()}`));
                return;
            }
            done(stdout.trim());
        });
        proc.unref?.();
    });
}
function gh(args, timeoutMs = 20_000) {
    return new Promise((done, reject) => {
        const proc = execFile('gh', [...args], {
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            timeout: timeoutMs,
        }, (error, stdout, stderr) => {
            if (error !== null) {
                reject(new Error(`gh ${args.join(' ')} failed: ${String(stderr || stdout || error.message).trim()}`));
                return;
            }
            done(stdout.trim());
        });
        proc.unref?.();
    });
}
/** Owner/repo parsed from a GitHub remote URL. */
function parseGitHubRepo(remoteUrl) {
    const m = remoteUrl.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
    if (m === null)
        return undefined;
    return { owner: m[1].trim(), repo: m[2].replace(/\.git$/i, '').trim() };
}
async function hasCommand(command) {
    try {
        await execFile(command, [], { encoding: 'utf8', windowsHide: true });
        return true;
    }
    catch {
        return false;
    }
}
async function realRepoRoot(repository) {
    return realpath(repository.root);
}
/**
 * Run preflight checks. Without git remotes / network the checks report the
 * state they can observe; missing remotes are skipped rather than failed so a
 * local worktree can still be committed and delivered offline.
 */
export async function runTeamPreflight(ctx, team, options) {
    const { workspace, remote: optionRemote, createPr = false, checkRemote = true, checkModels = true } = options;
    const checks = [];
    const blockers = [];
    const remote = optionRemote ?? 'origin';
    // ── 1. repository.bound ──────────────────────────────────────────────
    const requiresRepository = team.tasks.some((task) => (task.kind === 'implementation' || task.kind === 'repair' || task.kind === 'integration'))
        || team.requiresRepository === true;
    const repository = team.repository;
    const bound = repository !== undefined;
    checks.push({
        id: 'repository.bound',
        ok: !requiresRepository || bound,
        required: true,
        detail: requiresRepository
            ? bound && repository !== undefined ? `repository bound (${repository.baseRef} -> ${repository.baseSha})`
                : 'team has implementation/repair tasks but no repository binding'
            : 'no implementation/repair task; repository binding optional',
    });
    if (requiresRepository && !bound) {
        blockers.push('repository.bound: team needs a repository binding (base_ref / repository_path)');
    }
    // ── 2. repository.root ───────────────────────────────────────────────
    if (bound) {
        try {
            const realRoot = await realRepoRoot(repository);
            const toplevel = await git(realRoot, ['rev-parse', '--show-toplevel']);
            if (toplevel !== realRoot) {
                checks.push({ id: 'repository.root', ok: false, required: true, detail: `git toplevel ${toplevel} != ${realRoot}` });
                blockers.push('repository.root: git toplevel does not match the bound root');
            }
            else {
                try {
                    await git(realRoot, ['cat-file', '-e', `${repository.baseSha}^{commit}`]);
                }
                catch {
                    checks.push({ id: 'repository.root', ok: false, required: true, detail: `baseSha ${repository.baseSha} is not a commit` });
                    blockers.push(`repository.root: baseSha ${repository.baseSha} is not a commit`);
                    throw new Error('baseSha not a commit'); // skip ancestry
                }
                try {
                    await git(realRoot, ['merge-base', '--is-ancestor', repository.baseSha, 'HEAD']);
                    checks.push({ id: 'repository.root', ok: true, required: true, detail: `root ${realRoot}; base ${repository.baseRef} -> ${repository.baseSha} is ancestor of HEAD` });
                }
                catch {
                    checks.push({ id: 'repository.root', ok: false, required: true, detail: `base ${repository.baseSha} is not an ancestor of HEAD` });
                    blockers.push('repository.root: base SHA is not an ancestor of HEAD');
                }
            }
        }
        catch (error) {
            const message = errorMessage(error);
            if (!message.includes('baseSha not a commit')) {
                checks.push({ id: 'repository.root', ok: false, required: true, detail: message });
                blockers.push(`repository.root: ${message}`);
            }
        }
    }
    else {
        checks.push({ id: 'repository.root', ok: true, required: false, detail: 'no repository bound; skipped' });
    }
    // ── 3. repository.worktree-root ──────────────────────────────────────
    const worktreeRoot = bound ? repositoryWorktreeRoot(repository, team) : join(tmpdir(), `dsh-agent-teams-preflight-${Date.now()}`);
    try {
        await mkdir(worktreeRoot, { recursive: true });
        const probe = await mkdtemp(join(worktreeRoot, 'probe-'));
        await rm(probe, { recursive: true, force: true });
        checks.push({ id: 'repository.worktree-root', ok: true, required: true, detail: `worktree root ${worktreeRoot} is writable` });
    }
    catch (error) {
        const message = errorMessage(error);
        checks.push({ id: 'repository.worktree-root', ok: false, required: true, detail: message });
        blockers.push(`repository.worktree-root: ${message}`);
    }
    // ── 4. repository.remote ─────────────────────────────────────────────
    if (checkRemote !== false) {
        try {
            const root = bound ? await realRepoRoot(repository) : workspace;
            const url = await git(root, ['remote', 'get-url', remote]);
            if (url === '') {
                checks.push({ id: 'repository.remote', ok: false, required: true, detail: `remote ${remote} has no URL` });
                blockers.push(`repository.remote: remote ${remote} has no URL`);
            }
            else {
                try {
                    await git(root, ['ls-remote', url, 'HEAD']);
                    checks.push({ id: 'repository.remote', ok: true, required: true, detail: `remote ${remote} reachable` });
                }
                catch (error) {
                    checks.push({ id: 'repository.remote', ok: false, required: true, detail: `remote ${remote} unreachable: ${errorMessage(error)}` });
                    blockers.push(`repository.remote: remote ${remote} unreachable`);
                }
            }
        }
        catch (error) {
            const message = errorMessage(error);
            checks.push({ id: 'repository.remote', ok: false, required: true, detail: `remote ${remote}: ${message}` });
            blockers.push(`repository.remote: remote ${remote}: ${message}`);
        }
    }
    else {
        checks.push({ id: 'repository.remote', ok: true, required: false, detail: 'remote check disabled' });
    }
    // ── 5. github.auth ───────────────────────────────────────────────────
    const needGitHub = createPr === true;
    let githubUrl;
    if (bound) {
        try {
            const root = await realRepoRoot(repository);
            githubUrl = await git(root, ['remote', 'get-url', remote]);
        }
        catch { /* no remote url */ }
    }
    if (needGitHub || (githubUrl !== undefined && /github\.com/i.test(githubUrl))) {
        if (!(await hasCommand('gh'))) {
            checks.push({ id: 'github.auth', ok: false, required: true, detail: 'gh CLI not installed' });
            blockers.push('github.auth: gh CLI not installed');
        }
        else {
            try {
                await gh(['auth', 'status']);
                const repo = githubUrl === undefined ? undefined : parseGitHubRepo(githubUrl);
                if (repo === undefined) {
                    checks.push({ id: 'github.auth', ok: false, required: true, detail: 'cannot parse owner/repo from remote URL' });
                    blockers.push('github.auth: cannot parse owner/repo from remote URL');
                }
                else {
                    const view = await gh(['repo', 'view', `${repo.owner}/${repo.repo}`, '--json', 'viewerPermission']);
                    let permission = '';
                    try {
                        permission = JSON.parse(view).viewerPermission;
                    }
                    catch { /* ignore parse errors */ }
                    const ok = /^(?:ADMIN|MAINTAIN|WRITE)$/i.test(permission);
                    checks.push({ id: 'github.auth', ok, required: true, detail: `gh viewerPermission=${permission ?? '(unknown)'} for ${repo.owner}/${repo.repo}` });
                    if (!ok)
                        blockers.push(`github.auth: insufficient permission (${permission ?? '(unknown)'})`);
                }
            }
            catch (error) {
                checks.push({ id: 'github.auth', ok: false, required: true, detail: `gh auth failed: ${errorMessage(error)}` });
                blockers.push(`github.auth: ${errorMessage(error)}`);
            }
        }
    }
    else {
        checks.push({ id: 'github.auth', ok: true, required: false, detail: 'no GitHub remote and createPr not set; skipped' });
    }
    // ── 6. members.models ────────────────────────────────────────────────
    if (checkModels !== false && ctx?.llm?.listModels !== undefined) {
        const members = team.members.filter((member) => member.status !== 'removed');
        let modelsOk = true;
        for (const member of members) {
            if (!member.provider || !member.model)
                continue;
            try {
                const catalog = await ctx.llm.listModels(member.provider);
                const ids = Array.isArray(catalog) ? catalog : catalog.models?.map((m) => m.id).filter(Boolean) ?? [];
                if (ids.length > 0 && !ids.includes(member.model)) {
                    modelsOk = false;
                    checks.push({ id: 'members.models', ok: false, required: true, detail: `member ${member.name}: model ${member.model} not in ${member.provider} catalog` });
                    blockers.push(`members.models: ${member.name} model ${member.model} not available on ${member.provider}`);
                }
                else {
                    checks.push({ id: 'members.models', ok: true, required: true, detail: `member ${member.name}: ${member.provider}/${member.model} available` });
                }
            }
            catch (error) {
                checks.push({ id: 'members.models', ok: false, required: true, detail: `member ${member.name}: catalog unavailable (${errorMessage(error)})` });
                blockers.push(`members.models: ${member.name} catalog unavailable`);
            }
        }
        if (modelsOk && members.length > 0) {
            checks.push({ id: 'members.models', ok: true, required: true, detail: `all ${members.length} member model routes available` });
        }
        else if (members.length === 0) {
            checks.push({ id: 'members.models', ok: true, required: false, detail: 'no members; skipped' });
        }
    }
    else {
        checks.push({ id: 'members.models', ok: true, required: false, detail: 'llm.listModels unavailable or check disabled; skipped' });
    }
    // ── 7. delivery.state ────────────────────────────────────────────────
    const stateBlockers = [];
    if (team.phase === 'staged')
        stateBlockers.push('team plan is awaiting approval');
    if (team.halted === true)
        stateBlockers.push('team is halted');
    if (team.escalated === true)
        stateBlockers.push('team requires escalation resolution');
    checks.push({
        id: 'delivery.state',
        ok: stateBlockers.length === 0,
        required: true,
        detail: stateBlockers.length === 0 ? `team ${team.id} is ${team.phase}` : stateBlockers.join('; '),
    });
    blockers.push(...stateBlockers);
    return {
        ok: blockers.length === 0,
        checks,
        blockers,
    };
}
function repositoryWorktreeRoot(repository, team) {
    const bound = team.tasks.find((task) => task.repository?.worktreeRoot !== undefined);
    if (bound !== undefined && bound.repository !== undefined)
        return bound.repository.worktreeRoot;
    return join(tmpdir(), `dsh-agent-teams-preflight-${team.id}-${Date.now()}`);
}
