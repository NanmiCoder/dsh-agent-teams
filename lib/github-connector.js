import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { RemoteGitError } from "./remote-git-adapter.js";
export const GITHUB_CONNECTOR_VERSION = 1;
export const GITHUB_PUBLICATION_SCOPE = 'push_isolated_branch_and_open_draft_pr';
export class GitHubConnectorError extends Error {
    code;
    constructor(code, message, options) { super(message, options); this.name = 'GitHubConnectorError'; this.code = code; }
}
const OWNER_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
function fail(code, message, cause) { throw new GitHubConnectorError(code, message, cause === undefined ? undefined : { cause }); }
function obj(value, field) { if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail('GITHUB_INVALID_REQUEST', field + ' must be an object'); return value; }
function oneLine(value, field, max) { if (typeof value !== 'string' || value.trim().length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    fail('GITHUB_INVALID_REQUEST', field + ' must be a non-empty single line of at most ' + max + ' characters'); return value; }
function repoOf(value) { const v = obj(value, 'repository'); const owner = oneLine(v.owner, 'repository.owner', 39); const name = oneLine(v.name, 'repository.name', 100); if (!OWNER_NAME.test(owner) || owner.endsWith('-'))
    fail('GITHUB_INVALID_REQUEST', 'repository.owner is invalid'); if (!REPO_NAME.test(name) || name === '.' || name === '..')
    fail('GITHUB_INVALID_REQUEST', 'repository.name is invalid'); return { owner, name }; }
export function validateGitHubBranch(value, field = 'branch') { if (typeof value !== 'string' || !BRANCH.test(value) || value.includes('..') || value.includes('//') || value.includes('@{') || value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock') || value.split('/').some((p) => p === '' || p.startsWith('.') || p.endsWith('.') || p.endsWith('.lock')))
    fail('GITHUB_INVALID_REQUEST', field + ' is unsafe'); return value; }
function iso(value, field) { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
    fail('GITHUB_INVALID_REQUEST', field + ' must be an ISO timestamp'); return new Date(Date.parse(value)).toISOString(); }
function sha256(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function atomicWrite(file, value) { mkdirSync(dirname(file), { recursive: true }); const tmp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'; writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }); renameSync(tmp, file); }
function cleanText(value, max) { return typeof value === 'string' ? value.replace(/\u0000/g, '').slice(0, max) : ''; }
function loopback(hostname) { return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'; }
/** Minimal authenticated GitHub REST transport. Tokens stay in memory and are never persisted or placed in errors. */
export class GitHubRestProvider {
    repository;
    apiBaseUrl;
    token;
    fetchImpl;
    timeoutMs;
    constructor(repository, options = {}) {
        this.repository = repoOf(repository);
        const raw = options.apiBaseUrl ?? 'https://api.github.com';
        let url;
        try {
            url = new URL(raw);
        }
        catch {
            fail('GITHUB_INVALID_REQUEST', 'apiBaseUrl is invalid');
        }
        if (url.username !== '' || url.password !== '')
            fail('GITHUB_INVALID_REQUEST', 'apiBaseUrl must not embed credentials');
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname)))
            fail('GITHUB_INVALID_REQUEST', 'apiBaseUrl must use HTTPS (plain HTTP is accepted only for loopback fixtures)');
        if (url.search !== '' || url.hash !== '')
            fail('GITHUB_INVALID_REQUEST', 'apiBaseUrl must not include query or fragment');
        this.apiBaseUrl = url.toString().replace(/\/+$/, '');
        if (options.token !== undefined) {
            if (typeof options.token !== 'string' || options.token.length === 0 || options.token.length > 4096 || /[\r\n]/.test(options.token))
                fail('GITHUB_INVALID_REQUEST', 'token is invalid');
            this.token = options.token;
        }
        if (!loopback(url.hostname) && this.token === undefined)
            fail('GITHUB_INVALID_REQUEST', 'a token is required for a non-loopback GitHub API');
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.timeoutMs = options.timeoutMs ?? 15000;
    }
    get configuredApiBaseUrl() { return this.apiBaseUrl; }
    async request(method, path, body) {
        if (!path.startsWith('/') || path.includes('..'))
            fail('GITHUB_INVALID_REQUEST', 'invalid API path');
        if (this.token === undefined)
            fail('GITHUB_API_ERROR', 'GitHub API authentication is unavailable');
        const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: 'Bearer ' + this.token, 'User-Agent': 'agent-teams-v05' };
        if (body !== undefined)
            headers['Content-Type'] = 'application/json';
        let response;
        try {
            response = await this.fetchImpl(this.apiBaseUrl + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(this.timeoutMs) });
        }
        catch (e) {
            fail('GITHUB_API_ERROR', 'GitHub API ' + method + ' ' + path.split('?')[0] + ' failed before a response was received', e);
        }
        const raw = await response.text();
        if (raw.length > 4 * 1024 * 1024)
            fail('GITHUB_API_RESPONSE_INVALID', 'GitHub API response exceeded 4 MiB');
        if (!response.ok)
            fail('GITHUB_API_ERROR', 'GitHub API ' + method + ' ' + path.split('?')[0] + ' returned HTTP ' + String(response.status) + ' (' + cleanText(raw, 240).replace(/\s+/g, ' ') + ')');
        if (raw.length === 0)
            return null;
        try {
            return JSON.parse(raw);
        }
        catch (e) {
            fail('GITHUB_API_RESPONSE_INVALID', 'GitHub API returned non-JSON content', e);
        }
    }
    basePath() { return '/repos/' + this.repository.owner + '/' + this.repository.name; }
    async getBranchHead(branch) {
        const b = validateGitHubBranch(branch);
        let value;
        try {
            value = await this.request('GET', this.basePath() + '/git/ref/heads/' + b.split('/').map(encodeURIComponent).join('/'));
        }
        catch (e) {
            if (e instanceof GitHubConnectorError && e.code === 'GITHUB_API_ERROR' && e.message.includes('HTTP 404 '))
                return undefined;
            throw e;
        }
        const o = obj(value, 'git ref');
        const sha = o.object;
        if (typeof sha !== 'object' || sha === null)
            fail('GITHUB_API_RESPONSE_INVALID', 'git ref lacks object');
        const id = sha.sha;
        if (typeof id !== 'string' || !COMMIT.test(id))
            fail('GITHUB_API_RESPONSE_INVALID', 'git ref object sha is invalid');
        return id;
    }
    async findOpenPullRequests(headBranch, baseBranch) {
        const head = encodeURIComponent(this.repository.owner + ':' + validateGitHubBranch(headBranch, 'headBranch'));
        const base = encodeURIComponent(validateGitHubBranch(baseBranch, 'baseBranch'));
        const value = await this.request('GET', this.basePath() + '/pulls?state=open&per_page=100&head=' + head + '&base=' + base);
        if (!Array.isArray(value))
            fail('GITHUB_API_RESPONSE_INVALID', 'pull request listing is not an array');
        return value.map(parsePullRequest);
    }
    async getPullRequest(number) { if (!Number.isSafeInteger(number) || number < 1)
        fail('GITHUB_INVALID_REQUEST', 'pull request number is invalid'); return parsePullRequest(await this.request('GET', this.basePath() + '/pulls/' + String(number))); }
    async createDraftPullRequest(input) {
        const title = oneLine(input.title, 'title', 256);
        const base = validateGitHubBranch(input.baseBranch, 'baseBranch');
        const head = validateGitHubBranch(input.headBranch, 'headBranch');
        if (typeof input.body !== 'string' || input.body.length > 60000 || input.body.includes('\u0000'))
            fail('GITHUB_INVALID_REQUEST', 'pull request body is invalid');
        return parsePullRequest(await this.request('POST', this.basePath() + '/pulls', { title, body: input.body, base, head, draft: true, maintainer_can_modify: false }));
    }
    async listAssignedIssues(input) {
        const who = oneLine(input.assignee, 'assignee', 100);
        const per = input.perPage ?? 100;
        if (!Number.isSafeInteger(per) || per < 1 || per > 100)
            fail('GITHUB_INVALID_REQUEST', 'perPage must be 1..100');
        let path = this.basePath() + '/issues?state=open&assignee=' + encodeURIComponent(who) + '&per_page=' + String(per) + '&sort=updated&direction=asc';
        if (input.since !== undefined)
            path += '&since=' + encodeURIComponent(iso(input.since, 'since'));
        const value = await this.request('GET', path);
        if (!Array.isArray(value))
            fail('GITHUB_API_RESPONSE_INVALID', 'issue listing is not an array');
        const out = [];
        for (const raw of value) {
            const o = obj(raw, 'issue');
            if (typeof o.pull_request === 'object' && o.pull_request !== null)
                continue;
            out.push(parseIssue(o));
        }
        return out;
    }
    async listIssueComments(issueNumber, since) {
        if (!Number.isSafeInteger(issueNumber) || issueNumber < 1)
            fail('GITHUB_INVALID_REQUEST', 'issue number is invalid');
        let path = this.basePath() + '/issues/' + String(issueNumber) + '/comments?per_page=100';
        if (since !== undefined)
            path += '&since=' + encodeURIComponent(iso(since, 'since'));
        const value = await this.request('GET', path);
        if (!Array.isArray(value))
            fail('GITHUB_API_RESPONSE_INVALID', 'comment listing is not an array');
        return value.map((raw) => { const o = obj(raw, 'comment'); const user = obj(o.user, 'comment.user'); if (typeof o.id !== 'number' || !Number.isSafeInteger(o.id) || typeof user.login !== 'string')
            fail('GITHUB_API_RESPONSE_INVALID', 'comment shape is invalid'); return { id: o.id, issueNumber, body: cleanText(o.body, 32000), author: user.login, createdAt: iso(o.created_at, 'comment.created_at'), updatedAt: iso(o.updated_at, 'comment.updated_at') }; });
    }
}
function parsePullRequest(raw) { const o = obj(raw, 'pull request'); const head = obj(o.head, 'head'); const base = obj(o.base, 'base'); if (typeof o.number !== 'number' || !Number.isSafeInteger(o.number) || typeof o.html_url !== 'string' || !/^https?:\/\//.test(o.html_url))
    fail('GITHUB_API_RESPONSE_INVALID', 'pull request identity is invalid'); return { number: o.number, url: o.html_url, ...(typeof o.node_id === 'string' ? { nodeId: o.node_id } : {}), draft: o.draft === true, state: cleanText(o.state, 32), headRef: cleanText(head.ref, 200), baseRef: cleanText(base.ref, 200), ...(typeof head.sha === 'string' && COMMIT.test(head.sha) ? { headSha: head.sha } : {}), body: cleanText(o.body, 64000), title: cleanText(o.title, 512) }; }
function parseIssue(o) { if (typeof o.number !== 'number' || !Number.isSafeInteger(o.number) || o.number < 1)
    fail('GITHUB_API_RESPONSE_INVALID', 'issue number is invalid'); const user = obj(o.user, 'issue.user'); const assignees = Array.isArray(o.assignees) ? o.assignees : []; const labels = Array.isArray(o.labels) ? o.labels : []; return { number: o.number, title: cleanText(o.title, 512), body: cleanText(o.body, 32000), state: cleanText(o.state, 32), user: cleanText(user.login, 100), assignees: assignees.map((a) => cleanText(obj(a, 'assignee').login, 100)), labels: labels.map((l) => typeof l === 'string' ? l : cleanText(obj(l, 'label').name, 100)), updatedAt: iso(o.updated_at, 'issue.updated_at') }; }
function fingerprintFacts(value) { return sha256(JSON.stringify([GITHUB_CONNECTOR_VERSION, value.repository.owner, value.repository.name, value.baseBranch, value.headBranch, value.commitSha, value.title, value.body, value.taskIds, value.taskLinks, value.diffDigest ?? null])); }
function parsePublicationRequest(value, nowMs) {
    if (typeof value !== 'object' || value === null)
        fail('GITHUB_INVALID_REQUEST', 'publication request is required');
    const repository = repoOf(value.repository);
    const baseBranch = validateGitHubBranch(value.baseBranch, 'baseBranch');
    const headBranch = validateGitHubBranch(value.headBranch, 'headBranch');
    if (baseBranch === headBranch || ['main', 'master'].includes(headBranch))
        fail('GITHUB_INVALID_REQUEST', 'headBranch must be a distinct isolated branch');
    if (!headBranch.startsWith('agent-teams/'))
        fail('GITHUB_INVALID_REQUEST', 'headBranch must start with agent-teams/');
    const commitSha = typeof value.commitSha === 'string' && COMMIT.test(value.commitSha) ? value.commitSha : fail('GITHUB_INVALID_REQUEST', 'commitSha must be a full lowercase object id');
    const title = oneLine(value.title, 'title', 256);
    if (typeof value.body !== 'string' || value.body.length > 60000 || value.body.includes('\u0000'))
        fail('GITHUB_INVALID_REQUEST', 'body must be at most 60000 characters without NUL');
    const requestId = value.requestId ?? 'pr-' + randomUUID();
    if (!REQUEST_ID.test(requestId))
        fail('GITHUB_INVALID_REQUEST', 'requestId is invalid');
    const taskIds = [...(value.taskIds ?? [])];
    if (taskIds.length > 100 || taskIds.some((t) => typeof t !== 'string' || t.length === 0 || t.length > 160 || /[\u0000-\u001f]/.test(t)))
        fail('GITHUB_INVALID_REQUEST', 'taskIds is invalid');
    const taskLinks = [...(value.taskLinks ?? [])].map((l) => { const x = obj(l, 'taskLink'); const taskId = oneLine(x.taskId, 'taskLink.taskId', 160); const url = x.url === undefined ? 'agent-teams://task/' + encodeURIComponent(taskId) : oneLine(x.url, 'taskLink.url', 2048); if (url !== 'agent-teams://task/' + encodeURIComponent(taskId) && !/^https:\/\//.test(url))
        fail('GITHUB_INVALID_REQUEST', 'task link URL must be https or agent-teams URI'); return { taskId, url }; });
    if (taskLinks.length > 100)
        fail('GITHUB_INVALID_REQUEST', 'too many task links');
    const diffDigest = value.diffDigest === undefined ? undefined : (typeof value.diffDigest === 'string' && /^[0-9a-f]{64}$/.test(value.diffDigest) ? value.diffDigest : fail('GITHUB_INVALID_REQUEST', 'diffDigest must be a SHA-256 hex digest'));
    if (value.now !== undefined && !Number.isFinite(value.now))
        fail('GITHUB_INVALID_REQUEST', 'now must be finite');
    const createdAt = new Date(nowMs).toISOString();
    const facts = { repository, baseBranch, headBranch, commitSha, title, body: value.body, taskIds, taskLinks, ...(diffDigest === undefined ? {} : { diffDigest }) };
    const fingerprint = fingerprintFacts(facts);
    const marker = '<!-- agent-teams-publication:' + requestId + ':' + fingerprint.slice(0, 24) + ' -->';
    const body = value.body.trimEnd() + '\n\n' + marker + '\n';
    const optional = (key, max) => value[key] === undefined ? undefined : oneLine(value[key], key, max);
    const teamId = optional('teamId', 160), worktreeId = optional('worktreeId', 160), itemId = optional('itemId', 160);
    if (value.revision !== undefined && (!Number.isSafeInteger(value.revision) || value.revision < 0))
        fail('GITHUB_INVALID_REQUEST', 'revision must be a non-negative integer');
    return { requestId, ...(teamId === undefined ? {} : { teamId }), ...(worktreeId === undefined ? {} : { worktreeId }), ...(itemId === undefined ? {} : { itemId }), ...(value.revision === undefined ? {} : { revision: value.revision }), ...(diffDigest === undefined ? {} : { diffDigest }), repository, baseBranch, headBranch, commitSha, title, body, taskIds, taskLinks, fingerprint, marker, status: 'awaiting_approval', createdAt, updatedAt: createdAt, attempts: 0 };
}
/** Durable approval gate + draft-PR connector. A request is inert until an owner approval is recorded. */
export class GitHubConnector {
    stateRoot;
    provider;
    git;
    apiBaseUrl;
    repository;
    stateFile;
    remoteUrl;
    remoteName;
    clock;
    constructor(options) {
        if (typeof options !== 'object' || options === null || typeof options.stateRoot !== 'string' || !isAbsolute(options.stateRoot))
            fail('GITHUB_INVALID_REQUEST', 'stateRoot must be absolute');
        this.stateRoot = resolve(options.stateRoot);
        this.repository = repoOf(options.repository);
        this.provider = new GitHubRestProvider(this.repository, { ...(options.token === undefined ? {} : { token: options.token }), ...(options.apiBaseUrl === undefined ? {} : { apiBaseUrl: options.apiBaseUrl }), ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
        this.apiBaseUrl = this.provider.configuredApiBaseUrl;
        this.git = options.git;
        this.remoteUrl = options.remoteUrl ?? 'https://github.com/' + this.repository.owner + '/' + this.repository.name + '.git';
        this.remoteName = options.remoteName ?? 'origin';
        this.stateFile = join(this.stateRoot, 'github-connector', 'publications.json');
        this.clock = options.now ?? (() => Date.now());
    }
    now(value) { const n = value ?? this.clock(); if (!Number.isFinite(n))
        fail('GITHUB_INVALID_REQUEST', 'clock returned an invalid timestamp'); return n; }
    read() { let raw; try {
        raw = readFileSync(this.stateFile, 'utf8');
    }
    catch (e) {
        if (e.code === 'ENOENT')
            return { version: 1, requests: [] };
        fail('GITHUB_STATE_CORRUPT', 'publication state is unreadable', e);
    } try {
        const p = JSON.parse(raw);
        if (p?.version !== 1 || !Array.isArray(p.requests))
            fail('GITHUB_STATE_CORRUPT', 'publication state has an unsupported shape');
        return p;
    }
    catch (e) {
        if (e instanceof GitHubConnectorError)
            throw e;
        fail('GITHUB_STATE_CORRUPT', 'publication state is not valid JSON', e);
    } }
    save(state) { atomicWrite(this.stateFile, state); }
    getPublication(requestId) { const r = this.read().requests.find((x) => x.requestId === requestId); return r === undefined ? undefined : Object.freeze(structuredClone(r)); }
    listPublications() { return Object.freeze(this.read().requests.map((x) => Object.freeze(structuredClone(x)))); }
    /** Prepare an inert draft request. This performs no network or Git operation. */ createDraftPullRequest(value) {
        const now = this.now(value.now);
        const req = parsePublicationRequest(value, now);
        const state = this.read();
        if (state.requests.some((r) => r.requestId === req.requestId))
            fail('GITHUB_INVALID_REQUEST', 'requestId already exists');
        state.requests.push(req);
        this.save(state);
        return Object.freeze(structuredClone(req));
    }
    require(state, requestId) { if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId))
        fail('GITHUB_INVALID_REQUEST', 'requestId is invalid'); const r = state.requests.find((x) => x.requestId === requestId); if (r === undefined)
        fail('GITHUB_PUBLICATION_NOT_FOUND', 'publication request was not found'); this.assertIntegrity(r); return r; }
    assertIntegrity(r) {
        const suffix = '\n\n' + r.marker + '\n';
        const originalBody = typeof r.body === 'string' && typeof r.marker === 'string' && r.body.endsWith(suffix) ? r.body.slice(0, -suffix.length) : undefined;
        const expected = originalBody === undefined ? undefined : fingerprintFacts({ repository: r.repository, baseBranch: r.baseBranch, headBranch: r.headBranch, commitSha: r.commitSha, title: r.title, body: originalBody, taskIds: r.taskIds, taskLinks: r.taskLinks, ...(r.diffDigest === undefined ? {} : { diffDigest: r.diffDigest }) });
        if (expected === undefined || originalBody !== undefined && originalBody !== originalBody.trimEnd() || expected !== r.fingerprint || r.marker !== '<!-- agent-teams-publication:' + r.requestId + ':' + r.fingerprint.slice(0, 24) + ' -->' || r.repository.owner !== this.repository.owner || r.repository.name !== this.repository.name)
            fail('GITHUB_PUBLICATION_INTEGRITY', 'stored publication request no longer matches its approved fingerprint');
    }
    /** Record explicit owner approval. This is a host-side attestation, not a remote login. */ approvePublication(input) {
        if (typeof input !== 'object' || input === null)
            fail('GITHUB_INVALID_REQUEST', 'approval input is required');
        const approvalId = oneLine(input.approvalId, 'approvalId', 160);
        if (!REQUEST_ID.test(approvalId))
            fail('GITHUB_INVALID_REQUEST', 'approvalId is invalid');
        if (input.scope !== GITHUB_PUBLICATION_SCOPE)
            fail('GITHUB_APPROVAL_MISMATCH', 'approval scope must be ' + GITHUB_PUBLICATION_SCOPE);
        const approvedBy = oneLine(input.approvedBy, 'approvedBy', 160);
        const n = this.now();
        const approvedAt = input.approvedAt === undefined ? new Date(n).toISOString() : iso(input.approvedAt, 'approvedAt');
        const expiresAt = input.expiresAt === undefined ? undefined : iso(input.expiresAt, 'expiresAt');
        if (expiresAt !== undefined && Date.parse(expiresAt) <= n)
            fail('GITHUB_APPROVAL_EXPIRED', 'approval is already expired');
        const state = this.read();
        const r = this.require(state, input.requestId);
        const approval = { approvalId, approvedBy, approvedAt, ...(expiresAt === undefined ? {} : { expiresAt }), scope: GITHUB_PUBLICATION_SCOPE };
        if (r.approval !== undefined) {
            if (JSON.stringify(r.approval) === JSON.stringify(approval))
                return Object.freeze(structuredClone(r));
            fail('GITHUB_APPROVAL_MISMATCH', 'a different approval is already recorded for this publication');
        }
        if (r.status !== 'awaiting_approval')
            fail('GITHUB_PUBLICATION_STATE', 'request is not awaiting approval');
        if (this.git !== undefined) {
            try {
                this.git.recordApproval({ approvalId, repository: r.repository.owner + '/' + r.repository.name, remoteUrl: this.remoteUrl, remoteName: this.remoteName, branch: r.headBranch, commit: r.commitSha, approvedBy, approvedAt, ...(expiresAt === undefined ? {} : { expiresAt }), requestId: r.requestId });
            }
            catch (e) {
                if (e instanceof RemoteGitError)
                    fail('GITHUB_GIT_FAILED', 'could not record the matching push approval: ' + e.code, e);
                throw e;
            }
        }
        r.approval = approval;
        r.status = 'approved';
        r.updatedAt = new Date(n).toISOString();
        this.save(state);
        return Object.freeze(structuredClone(r));
    }
    async reconcile(r) { try {
        const existing = await this.provider.findOpenPullRequests(r.headBranch, r.baseBranch);
        return existing.find((p) => p.body.includes(r.marker) || (p.headRef === r.headBranch && p.baseRef === r.baseBranch && p.headSha === r.commitSha));
    }
    catch {
        return undefined;
    } }
    /** Push (only with adapter), verify the remote head, then open exactly one draft PR. Never merges. */ async publishDraftPullRequest(input) {
        if (typeof input !== 'object' || input === null)
            fail('GITHUB_INVALID_REQUEST', 'publish input is required');
        const now = this.now(input.now);
        const approvalId = oneLine(input.approvalId, 'approvalId', 160);
        const state = this.read();
        const r = this.require(state, input.requestId);
        const approval = r.approval;
        if (approval === undefined)
            fail('GITHUB_APPROVAL_REQUIRED', 'owner approval must be recorded before publication');
        if (approval.approvalId !== approvalId || approval.scope !== GITHUB_PUBLICATION_SCOPE)
            fail('GITHUB_APPROVAL_MISMATCH', 'approval id does not match the recorded request approval');
        if (approval.expiresAt !== undefined && now >= Date.parse(approval.expiresAt))
            fail('GITHUB_APPROVAL_EXPIRED', 'publication approval has expired');
        const git = this.requireGit();
        const repositoryRoot = this.gitRepositoryRoot();
        if (r.status === 'published' && r.pullRequest !== undefined) {
            const push = await git.pushIsolatedBranch({ approvalId, repositoryRoot, now });
            return { request: Object.freeze(structuredClone(r)), pullRequest: r.pullRequest, push: { branch: push.branch, commit: push.commit, alreadyPushed: true, verified: true }, created: false, merged: false };
        }
        if (r.status === 'uncertain') {
            const found = await this.reconcile(r);
            if (found !== undefined)
                return this.acceptPublished(r, found, { branch: r.headBranch, commit: r.commitSha, alreadyPushed: true, verified: true }, false);
        }
        let push;
        try {
            push = await git.pushIsolatedBranch({ approvalId, repositoryRoot, now });
        }
        catch (e) {
            if (e instanceof RemoteGitError)
                fail('GITHUB_GIT_FAILED', 'approved branch push failed: ' + e.code, e);
            throw e;
        }
        if (push.branch !== r.headBranch || push.commit !== r.commitSha)
            fail('GITHUB_BRANCH_HEAD_MISMATCH', 'pushed branch facts differ from the approved request');
        const localRemoteHead = await git.remoteBranchHead(r.headBranch, { repositoryRoot, remoteName: this.remoteName });
        if (localRemoteHead !== r.commitSha)
            fail('GITHUB_BRANCH_HEAD_MISMATCH', 'remote branch does not point at the approved commit');
        const apiHead = await this.provider.getBranchHead(r.headBranch);
        if (apiHead !== undefined && apiHead !== r.commitSha)
            fail('GITHUB_BRANCH_HEAD_MISMATCH', 'GitHub reports a different head for the approved branch');
        const existing = await this.reconcile(r);
        if (existing !== undefined && existing.draft && existing.headRef === r.headBranch && existing.baseRef === r.baseBranch)
            return this.acceptPublished(r, existing, { branch: push.branch, commit: push.commit, alreadyPushed: true, verified: true }, false);
        const state2 = this.read();
        const r2 = this.require(state2, input.requestId);
        r2.attempts += 1;
        r2.updatedAt = new Date(now).toISOString();
        delete r2.lastError;
        this.save(state2);
        let pr;
        try {
            pr = await this.provider.createDraftPullRequest({ title: r2.title, body: r2.body, baseBranch: r2.baseBranch, headBranch: r2.headBranch });
        }
        catch (e) {
            const failed = this.read();
            const stored = this.require(failed, input.requestId);
            const uncertain = e instanceof GitHubConnectorError && e.code === 'GITHUB_API_RESPONSE_INVALID';
            if (uncertain)
                stored.status = 'uncertain';
            stored.updatedAt = new Date(this.now()).toISOString();
            stored.lastError = e instanceof Error ? e.message.slice(0, 500) : 'publication failed';
            this.save(failed);
            if (uncertain)
                fail('GITHUB_PUBLICATION_UNCERTAIN', 'GitHub processed the request but no valid response was received; reconcile before retrying', e);
            throw e;
        }
        if (!pr.draft || pr.headRef !== r2.headBranch || pr.baseRef !== r2.baseBranch)
            fail('GITHUB_API_RESPONSE_INVALID', 'GitHub did not return the requested draft pull request');
        return this.acceptPublished(r2, pr, { branch: push.branch, commit: push.commit, alreadyPushed: push.alreadyPushed, verified: true }, true);
    }
    requireGit() { if (this.git === undefined)
        fail('GITHUB_GIT_REQUIRED', 'an approval-gated RemoteGitAdapter is required to publish a draft pull request'); return this.git; }
    gitRepositoryRoot() { const root = this.git?.repositoryRoot; if (root === undefined || root === null)
        fail('GITHUB_GIT_FAILED', 'RemoteGitAdapter has no configured repositoryRoot'); return root; }
    acceptPublished(r, pr, push, created) {
        const state = this.read();
        const stored = this.require(state, r.requestId);
        const at = new Date(this.now()).toISOString();
        stored.status = 'published';
        stored.pullRequest = { ...pr, linkedAt: at };
        stored.publishedAt = stored.publishedAt ?? at;
        stored.updatedAt = at;
        delete stored.lastError;
        this.save(state);
        return { request: Object.freeze(structuredClone(stored)), pullRequest: stored.pullRequest, push, created, merged: false };
    }
}
export function verifyGitHubWebhookSignature(rawBody, signatureHeader, secret) { if (typeof signatureHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signatureHeader) || typeof secret !== 'string' || secret.length === 0)
    return false; const supplied = Buffer.from(signatureHeader.slice(7), 'hex'); const expected = createHmac('sha256', secret).update(rawBody).digest(); return supplied.length === expected.length && timingSafeEqual(supplied, expected); }
function header(headers, name) { const found = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase()); const value = found === undefined ? undefined : headers[found]; return Array.isArray(value) ? value[0] : value; }
function repoSlug(o) { const r = obj(o.repository, 'repository'); const owner = obj(r.owner, 'repository.owner'); if (typeof owner.login !== 'string' || typeof r.name !== 'string')
    fail('GITHUB_WEBHOOK_INVALID', 'repository identity is missing'); const repo = repoOf({ owner: owner.login, name: r.name }); return { repo, full: repo.owner + '/' + repo.name }; }
function actorAllowed(login, allowed) { return typeof login === 'string' && login.length > 0 && login.length <= 100 && allowed.includes(login); }
/** Verify HMAC over exact raw bytes, then gate actor/repository/assignment. Unsupported deliveries return undefined. */
export function parseGitHubWebhook(options) {
    if (typeof options !== 'object' || options === null || typeof options.botLogin !== 'string' || options.botLogin.length === 0 || !Array.isArray(options.allowedActors))
        fail('GITHUB_WEBHOOK_INVALID', 'webhook gate options are incomplete');
    const signature = header(options.headers, 'x-hub-signature-256');
    if (!verifyGitHubWebhookSignature(options.rawBody, signature, options.secret))
        fail('GITHUB_WEBHOOK_SIGNATURE_INVALID', 'webhook HMAC signature is missing or invalid');
    const event = header(options.headers, 'x-github-event');
    const delivery = header(options.headers, 'x-github-delivery');
    if (typeof delivery !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(delivery))
        fail('GITHUB_WEBHOOK_INVALID', 'webhook delivery id is invalid');
    let payload;
    try {
        payload = obj(JSON.parse(Buffer.isBuffer(options.rawBody) ? options.rawBody.toString('utf8') : options.rawBody), 'payload');
    }
    catch (e) {
        if (e instanceof GitHubConnectorError)
            throw e;
        fail('GITHUB_WEBHOOK_INVALID', 'webhook payload is not JSON');
    }
    const { full } = repoSlug(payload);
    if (full !== options.expectedRepository)
        fail('GITHUB_WEBHOOK_INVALID', 'webhook repository is not the configured repository');
    const action = payload.action;
    const issue = obj(payload.issue, 'issue');
    const issueNumber = issue.number;
    if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber < 1)
        fail('GITHUB_WEBHOOK_INVALID', 'issue number is invalid');
    if (issue.state !== 'open')
        return undefined;
    const assignees = Array.isArray(issue.assignees) ? issue.assignees.map((a) => cleanText(obj(a, 'assignee').login, 100)) : [];
    if (!assignees.includes(options.botLogin))
        return undefined;
    if (event === 'issues') {
        if (action !== 'assigned')
            return undefined;
        const assignee = typeof payload.assignee === 'string' ? payload.assignee : cleanText(obj(payload.assignee, 'assignee').login, 100);
        if (assignee !== options.botLogin)
            return undefined;
        const actor = cleanText(obj(payload.sender, 'sender').login, 100);
        if (actor === options.botLogin || !actorAllowed(actor, options.allowedActors))
            return undefined;
        return { eventId: 'webhook:' + delivery, kind: 'issue_assigned', repository: full, issueNumber, issueTitle: cleanText(issue.title, 512), actor, assignedTo: assignee, body: cleanText(issue.body, 32000), createdAt: iso(issue.updated_at ?? issue.created_at, 'issue.updated_at'), trust: 'github-webhook-hmac-sha256', untrustedContent: true };
    }
    if (event === 'issue_comment') {
        if (action !== 'created')
            return undefined;
        const comment = obj(payload.comment, 'comment');
        const actor = cleanText(obj(comment.user, 'comment.user').login, 100);
        if (actor === options.botLogin || !actorAllowed(actor, options.allowedActors))
            return undefined;
        if (typeof comment.id !== 'number' || !Number.isSafeInteger(comment.id))
            fail('GITHUB_WEBHOOK_INVALID', 'comment id is invalid');
        return { eventId: 'webhook:' + delivery + ':comment:' + String(comment.id), kind: 'issue_comment', repository: full, issueNumber, issueTitle: cleanText(issue.title, 512), actor, assignedTo: options.botLogin, body: cleanText(comment.body, 32000), createdAt: iso(comment.created_at, 'comment.created_at'), trust: 'github-webhook-hmac-sha256', untrustedContent: true };
    }
    return undefined;
}
/** Poll assigned issues and their comments through the authenticated API. Only allowlisted human actors yield triggers. */
export async function pollGitHubTriggerEvents(provider, options) {
    if (typeof options !== 'object' || options === null || typeof options.botLogin !== 'string' || options.botLogin.length === 0 || !Array.isArray(options.allowedActors))
        fail('GITHUB_INVALID_REQUEST', 'poll identity options are required');
    const full = provider.repository.owner + '/' + provider.repository.name;
    const events = [];
    const issues = await provider.listAssignedIssues({ assignee: options.botLogin, ...(options.since === undefined ? {} : { since: options.since }) });
    for (const issue of issues) {
        if (!issue.assignees.includes(options.botLogin))
            continue;
        const comments = await provider.listIssueComments(issue.number, options.since);
        for (const c of comments) {
            if (c.author === options.botLogin || !actorAllowed(c.author, options.allowedActors))
                continue;
            events.push({ eventId: 'poll:comment:' + String(c.id), kind: 'issue_comment', repository: full, issueNumber: issue.number, issueTitle: issue.title, actor: c.author, assignedTo: options.botLogin, body: c.body, createdAt: c.createdAt, trust: 'github-authenticated-poll', untrustedContent: true });
        }
    }
    return events;
}
/** Durable dedupe inbox. Trigger bodies are untrusted data and never executed here. */
export class GitHubTriggerInbox {
    file;
    maxEvents;
    constructor(stateRoot, options = {}) { if (typeof stateRoot !== 'string' || !isAbsolute(stateRoot))
        fail('GITHUB_INVALID_REQUEST', 'stateRoot must be absolute'); this.file = join(resolve(stateRoot), 'github-connector', 'trigger-inbox.json'); this.maxEvents = options.maxEvents ?? 1000; if (!Number.isSafeInteger(this.maxEvents) || this.maxEvents < 1 || this.maxEvents > 10000)
        fail('GITHUB_INVALID_REQUEST', 'maxEvents must be 1..10000'); }
    read() { let raw; try {
        raw = readFileSync(this.file, 'utf8');
    }
    catch (e) {
        if (e.code === 'ENOENT')
            return { version: 1, accepted: [], processedIds: [] };
        fail('GITHUB_STATE_CORRUPT', 'trigger inbox is unreadable', e);
    } try {
        const s = JSON.parse(raw);
        if (s?.version !== 1 || !Array.isArray(s.accepted) || !Array.isArray(s.processedIds))
            fail('GITHUB_STATE_CORRUPT', 'trigger inbox has an unsupported shape');
        return s;
    }
    catch (e) {
        if (e instanceof GitHubConnectorError)
            throw e;
        fail('GITHUB_STATE_CORRUPT', 'trigger inbox is not valid JSON', e);
    } }
    ingest(events, at) { if (!Array.isArray(events))
        fail('GITHUB_INVALID_REQUEST', 'events must be an array'); const state = this.read(); const seen = new Set(state.processedIds); const fresh = []; let duplicates = 0; for (const event of events) {
        if (typeof event?.eventId !== 'string' || event.eventId.length === 0 || event.eventId.length > 200 || seen.has(event.eventId)) {
            duplicates++;
            continue;
        }
        if ((event.trust !== 'github-webhook-hmac-sha256' && event.trust !== 'github-authenticated-poll') || event.untrustedContent !== true)
            fail('GITHUB_WEBHOOK_INVALID', 'trigger does not carry a verified trust label');
        seen.add(event.eventId);
        fresh.push(Object.freeze({ ...event }));
    } if (fresh.length > 0) {
        const ids = [...seen].slice(-this.maxEvents * 5);
        const next = { version: 1, accepted: [...state.accepted, ...fresh].slice(-this.maxEvents), processedIds: ids, ...(at === undefined ? (state.lastPollAt === undefined ? {} : { lastPollAt: state.lastPollAt }) : { lastPollAt: iso(at, 'at') }) };
        atomicWrite(this.file, next);
    } return { accepted: fresh, duplicates }; }
    list() { return Object.freeze([...this.read().accepted]); }
}
export const GITHUB_CONNECTOR_LIMITATIONS = Object.freeze([
    'Approval is a recorded local owner attestation bound to the request fingerprint, commit, branch and remote; it is not a GitHub cryptographic signature or proof of consent beyond the host boundary.',
    'Only draft pull request creation is implemented. Auto-merge, merge, review approval, primary-branch push, tagging and release publication are intentionally absent.',
    'GitHub REST transport requires a token and HTTPS (loopback HTTP only for fixtures). No OAuth device flow or token refresh is provided.',
    'Poll dedupe is at-least-once delivery with a bounded durable event window; webhook intake validates HMAC/actor/repo but no always-on webhook server is hosted here. Trigger body text is untrusted and never executed.',
    'State files are atomic-replace JSON protected by file permissions, not multi-process transactions. One connector host owns a stateRoot; concurrent connector writers are unsupported.',
    'If GitHub processes POST /pulls but returns an invalid response, status becomes uncertain; reconciliation only searches open PRs matching head/base and marker. Closed or force-removed PRs require operator inspection.'
]);
