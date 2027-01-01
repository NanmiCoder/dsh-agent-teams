import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
/**
 * Remote Git boundary for v0.5.0. It only pushes a named, isolated branch after
 * a recorded approval bound to the exact commit and resolved remote URL.
 * It never force-pushes, pushes tags, changes a default branch, or merges.
 */
export const REMOTE_GIT_VERSION = 1;
export class RemoteGitError extends Error {
    code;
    constructor(code, message, options) { super(message, options); this.name = 'RemoteGitError'; this.code = code; }
}
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
function fail(code, message, cause) { throw new RemoteGitError(code, message, cause === undefined ? undefined : { cause }); }
function text(value, field, max) { if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    fail('REMOTE_GIT_INVALID_REQUEST', field + ' must be a non-empty single-line string of at most ' + max + ' characters'); return value; }
function branchName(value, field, allowTrailingSlash = false) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes('..') || value.includes('//') || value.includes('@{') || (!allowTrailingSlash && value.endsWith('/')) || value.endsWith('.') || value.endsWith('.lock') || (allowTrailingSlash && value.endsWith('/') ? value.slice(0, -1) : value).split('/').some((part) => part.length === 0 || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock')))
        fail('REMOTE_GIT_INVALID_REQUEST', field + ' is not a safe branch name');
    return value;
}
function iso(value, field) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    fail('REMOTE_GIT_INVALID_REQUEST', field + ' must be an ISO date'); return new Date(Date.parse(value)).toISOString(); }
function normalizeRemoteUrl(raw) {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
        let parsed;
        try {
            parsed = new URL(raw);
        }
        catch {
            fail('REMOTE_GIT_APPROVAL_INVALID', 'remoteUrl is not a valid URL');
        }
        if (parsed.username !== '' || parsed.password !== '')
            fail('REMOTE_GIT_APPROVAL_INVALID', 'remoteUrl must not embed credentials');
        if (parsed.protocol === 'file:')
            return 'file:///' + decodeURIComponent(parsed.pathname).replace(/^\/+/, '').replace(/\\/g, '/').replace(/\/+$/, '');
        parsed.hash = '';
        parsed.search = '';
        return parsed.toString().replace(/\/+$/, '');
    }
    if (/^[^\s/@:]+@[^\s/:]+:/.test(raw))
        return raw.replace(/\/+$/, '');
    return resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
}
function safeWrite(file, value) { mkdirSync(dirname(file), { recursive: true }); const tmp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'; writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); renameSync(tmp, file); }
function approvalFingerprint(a) { return JSON.stringify([a.scope, a.repository, a.remoteUrl, a.remoteName, a.branch, a.commit, a.approvedBy, a.approvedAt, a.expiresAt ?? null, a.requestId ?? null]); }
export class RemoteGitAdapter {
    stateRoot;
    stateFile;
    repositoryRoot;
    gitCommand;
    timeoutMs;
    protectedBranches;
    isolatedPrefix;
    clock;
    constructor(options) {
        if (typeof options !== 'object' || options === null)
            fail('REMOTE_GIT_INVALID_REQUEST', 'adapter options are required');
        if (typeof options.stateRoot !== 'string' || !isAbsolute(options.stateRoot))
            fail('REMOTE_GIT_INVALID_REQUEST', 'stateRoot must be absolute');
        if (options.repositoryRoot !== undefined && !isAbsolute(options.repositoryRoot))
            fail('REMOTE_GIT_INVALID_REQUEST', 'repositoryRoot must be absolute');
        this.stateRoot = resolve(options.stateRoot);
        this.repositoryRoot = options.repositoryRoot === undefined ? undefined : resolve(options.repositoryRoot);
        this.stateFile = join(this.stateRoot, 'remote-git', 'state.json');
        this.gitCommand = options.gitCommand ?? 'git';
        this.timeoutMs = options.timeoutMs ?? 30000;
        this.protectedBranches = Object.freeze([...(options.protectedBranches ?? ['main', 'master'])].map((b) => branchName(b, 'protectedBranches')));
        this.isolatedPrefix = branchName(options.isolatedBranchPrefix ?? 'agent-teams/', 'isolatedBranchPrefix', true);
        this.clock = options.now ?? (() => Date.now());
    }
    read() {
        let raw;
        try {
            raw = readFileSync(this.stateFile, 'utf8');
        }
        catch (e) {
            if (e.code === 'ENOENT')
                return { version: 1, approvals: [] };
            fail('REMOTE_GIT_STATE_CORRUPT', 'remote-git state is unreadable', e);
        }
        try {
            const parsed = JSON.parse(raw);
            if (parsed?.version !== 1 || !Array.isArray(parsed.approvals))
                fail('REMOTE_GIT_STATE_CORRUPT', 'remote-git state has an unsupported shape');
            return parsed;
        }
        catch (e) {
            if (e instanceof RemoteGitError)
                throw e;
            fail('REMOTE_GIT_STATE_CORRUPT', 'remote-git state is not valid JSON', e);
        }
    }
    getApproval(approvalId) { const found = this.read().approvals.find((a) => a.approvalId === approvalId); return found === undefined ? undefined : Object.freeze({ ...found }); }
    listApprovals() { return Object.freeze(this.read().approvals.map((a) => Object.freeze({ ...a }))); }
    /** Host-only API. Recording an approval never talks to a remote. */
    recordApproval(input) {
        if (typeof input !== 'object' || input === null)
            fail('REMOTE_GIT_INVALID_REQUEST', 'approval input is required');
        const approvalId = text(input.approvalId, 'approvalId', 160);
        if (!ID.test(approvalId))
            fail('REMOTE_GIT_INVALID_REQUEST', 'approvalId has invalid characters');
        const branch = branchName(input.branch, 'branch');
        const commit = typeof input.commit === 'string' && COMMIT.test(input.commit) ? input.commit : fail('REMOTE_GIT_INVALID_REQUEST', 'commit must be a full lowercase object id');
        const remoteName = text(input.remoteName ?? 'origin', 'remoteName', 100);
        if (/[^A-Za-z0-9._/-]/.test(remoteName))
            fail('REMOTE_GIT_INVALID_REQUEST', 'remoteName has invalid characters');
        const rawUrl = text(input.remoteUrl, 'remoteUrl', 2048);
        const normalized = normalizeRemoteUrl(rawUrl);
        const approvedAt = iso(input.approvedAt, 'approvedAt');
        const expiresAt = input.expiresAt === undefined ? undefined : iso(input.expiresAt, 'expiresAt');
        const base = { approvalId, scope: 'push_isolated_branch', repository: text(input.repository, 'repository', 300), remoteUrl: normalized, remoteName, branch, commit, approvedBy: text(input.approvedBy, 'approvedBy', 160), approvedAt, ...(expiresAt === undefined ? {} : { expiresAt }), ...(input.requestId === undefined ? {} : { requestId: text(input.requestId, 'requestId', 160) }) };
        const approval = Object.freeze({ ...base, fingerprint: approvalFingerprint(base) });
        const state = this.read();
        const existing = state.approvals.find((a) => a.approvalId === approvalId);
        if (existing !== undefined) {
            if (existing.fingerprint !== approval.fingerprint)
                fail('REMOTE_GIT_APPROVAL_MISMATCH', 'approval id is already bound to different push facts');
            return Object.freeze({ ...existing });
        }
        const stored = { ...approval, recordedAt: this.clockIso() };
        state.approvals.push(stored);
        safeWrite(this.stateFile, state);
        return Object.freeze({ ...approval });
    }
    clockIso() { const value = this.clock(); if (!Number.isFinite(value))
        fail('REMOTE_GIT_INVALID_REQUEST', 'clock returned an invalid timestamp'); return new Date(value).toISOString(); }
    async git(cwd, args, env) {
        return await new Promise((resolvePromise, reject) => {
            const clean = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', GIT_PAGER: 'cat', ...env };
            execFile(this.gitCommand, [...args], { cwd, env: clean, timeout: this.timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
                if (error === null || error === undefined)
                    resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
                else
                    reject(new RemoteGitError('REMOTE_GIT_GIT_FAILED', 'git ' + args[0] + ' failed: ' + String(stderr || error.message).trim().slice(0, 800), { cause: error }));
            });
        });
    }
    async resolveRemoteUrl(repositoryRoot, remoteName = 'origin') { const root = isAbsolute(repositoryRoot) ? repositoryRoot : fail('REMOTE_GIT_INVALID_REQUEST', 'repositoryRoot must be absolute'); const { stdout } = await this.git(root, ['remote', 'get-url', remoteName]); return normalizeRemoteUrl(stdout.trim()); }
    /** Push exactly one approved isolated branch; verify the remote ref afterwards. No ref is updated without a matching durable approval. */
    async pushIsolatedBranch(input) {
        if (typeof input !== 'object' || input === null)
            fail('REMOTE_GIT_INVALID_REQUEST', 'push input is required');
        const approvalId = text(input.approvalId, 'approvalId', 160);
        const state = this.read();
        const approval = state.approvals.find((a) => a.approvalId === approvalId);
        if (approval === undefined)
            fail('REMOTE_GIT_APPROVAL_REQUIRED', 'no recorded approval exists for ' + approvalId);
        if (approval.scope !== 'push_isolated_branch' || approval.fingerprint !== approvalFingerprint({ ...approval, scope: 'push_isolated_branch' }))
            fail('REMOTE_GIT_APPROVAL_INVALID', 'recorded approval failed its integrity check');
        const nowMs = input.now ?? this.clock();
        if (!Number.isFinite(nowMs))
            fail('REMOTE_GIT_INVALID_REQUEST', 'clock returned an invalid timestamp');
        if (this.protectedBranches.includes(approval.branch) || approval.branch === 'HEAD' || approval.branch.startsWith('refs/'))
            fail('REMOTE_GIT_BRANCH_PROTECTED', 'refusing to push a protected or symbolic branch');
        if (!approval.branch.startsWith(this.isolatedPrefix) || approval.branch === this.isolatedPrefix || approval.branch.includes('..'))
            fail('REMOTE_GIT_BRANCH_NOT_ISOLATED', 'only branches under ' + this.isolatedPrefix + ' may be pushed');
        const root = input.repositoryRoot === undefined ? this.repositoryRoot : resolve(input.repositoryRoot);
        if (root === undefined)
            fail('REMOTE_GIT_INVALID_REQUEST', 'repositoryRoot is required');
        const resolvedUrl = await this.resolveRemoteUrl(root, approval.remoteName);
        if (resolvedUrl !== approval.remoteUrl)
            fail('REMOTE_GIT_REMOTE_MISMATCH', 'resolved remote URL differs from the approved URL');
        const current = state.approvals.find((a) => a.approvalId === approvalId);
        if (current.consumedAt !== undefined) {
            if (current.push?.branch === approval.branch && current.push.commit === approval.commit && current.push.remoteUrl === approval.remoteUrl) {
                await this.verifyRemote(root, approval);
                return { approvalId, branch: approval.branch, commit: approval.commit, remoteName: approval.remoteName, remoteUrl: approval.remoteUrl, alreadyPushed: true, verified: true, pushedAt: current.push.verifiedAt, primaryTouched: false };
            }
            fail('REMOTE_GIT_APPROVAL_MISMATCH', 'approval was already consumed for different push facts');
        }
        if (approval.expiresAt !== undefined && nowMs >= Date.parse(approval.expiresAt))
            fail('REMOTE_GIT_APPROVAL_EXPIRED', 'push approval has expired');
        try {
            await this.git(root, ['cat-file', '-e', approval.commit + '^{commit}']);
        }
        catch {
            fail('REMOTE_GIT_APPROVAL_INVALID', 'approved commit does not exist in the repository');
        }
        await this.git(root, ['push', '--porcelain', '--no-verify', approval.remoteName, approval.commit + ':refs/heads/' + approval.branch]);
        const verifiedAt = await this.verifyRemote(root, approval);
        const after = this.read();
        const target = after.approvals.find((a) => a.approvalId === approvalId);
        target.consumedAt = verifiedAt;
        target.push = { branch: approval.branch, commit: approval.commit, remoteUrl: approval.remoteUrl, verifiedAt };
        safeWrite(this.stateFile, after);
        return { approvalId, branch: approval.branch, commit: approval.commit, remoteName: approval.remoteName, remoteUrl: approval.remoteUrl, alreadyPushed: false, verified: true, pushedAt: verifiedAt, primaryTouched: false };
    }
    async verifyRemote(root, approval) {
        const { stdout } = await this.git(root, ['ls-remote', '--heads', approval.remoteName, 'refs/heads/' + approval.branch]);
        const lines = stdout.trim().split(/\r?\n/).filter((l) => l.length > 0);
        if (lines.length !== 1 || lines[0] !== approval.commit + '\trefs/heads/' + approval.branch)
            fail('REMOTE_GIT_REMOTE_VERIFY_FAILED', 'remote branch does not resolve to the approved commit');
        const now = this.clock();
        return new Date(now).toISOString();
    }
    /** Read-only remote branch lookup for diagnostics and PR preconditions. */
    async remoteBranchHead(branch, options = {}) {
        const b = branchName(branch, 'branch');
        const root = options.repositoryRoot === undefined ? this.repositoryRoot : resolve(options.repositoryRoot);
        if (root === undefined)
            fail('REMOTE_GIT_INVALID_REQUEST', 'repositoryRoot is required');
        const { stdout } = await this.git(root, ['ls-remote', '--heads', options.remoteName ?? 'origin', 'refs/heads/' + b]);
        const line = stdout.trim();
        return line.length === 0 ? undefined : line.split('\t')[0];
    }
}
export const REMOTE_GIT_LIMITATIONS = Object.freeze([
    'Push authorization covers one recorded approval, branch, commit and resolved remote URL. It is host state, not a signature from a remote identity provider.',
    'The remote is contacted only after approval. Network failures can leave the remote updated while local approval state is not consumed; retrying the same push is safe only because the refspec is non-force and the commit is unchanged.',
    'No force-push, tag push, branch deletion, default-branch update, merge or pull-request merge exists in this adapter.',
    'Remote credentials are delegated to the installed Git credential helper/environment; the adapter never stores or reports them.',
    'Verification checks the remote branch at push time. A later remote change or server-side hook is outside this adapter.'
]);
