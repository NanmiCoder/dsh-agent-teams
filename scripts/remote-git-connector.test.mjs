import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { RemoteGitAdapter } from '../lib/remote-git-adapter.js';
import { GitHubRestProvider, GitHubConnector, GITHUB_PUBLICATION_SCOPE, parseGitHubWebhook, pollGitHubTriggerEvents, GitHubTriggerInbox, verifyGitHubWebhookSignature, GITHUB_CONNECTOR_LIMITATIONS } from '../lib/github-connector.js';

function git(cwd, args) { const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } }); assert.equal(r.status, 0, 'git ' + args.join(' ') + ': ' + r.stderr); return r.stdout.trim(); }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-t12-gh-'));
  const repo = join(root, 'repo'); const bare = join(root, 'remote.git'); mkdirSync(repo);
  git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'Test Human']); git(repo, ['config', 'user.email', 'human@example.test']);
  writeFileSync(join(repo, 'README.md'), '# demo\n'); git(repo, ['add', 'README.md']); git(repo, ['commit', '-m', 'initial']);
  git(root, ['init', '--bare', '--initial-branch=main', bare]); git(repo, ['remote', 'add', 'origin', bare]); git(repo, ['push', 'origin', 'main']);
  const commit = git(repo, ['rev-parse', 'HEAD']); const mainCommit = commit;
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return { root, repo, bare, commit, mainCommit };
}
async function codeOf(fn) { try { await fn(); return undefined; } catch (error) { return error.code; } }

test('real local bare remote: push requires matching recorded approval and only creates the isolated branch', async (t) => {
  const f = fixture(t); const adapter = new RemoteGitAdapter({ stateRoot: join(f.root, 'remote-state'), repositoryRoot: f.repo });
  const remoteUrl = await adapter.resolveRemoteUrl(f.repo, 'origin');
  assert.equal(await codeOf(() => adapter.pushIsolatedBranch({ approvalId: 'apr_absent' })), 'REMOTE_GIT_APPROVAL_REQUIRED');
  assert.equal(git(f.bare, ['branch', '--list']), '* main');
  const approvedAt = new Date(Date.now() - 1000).toISOString(); const expiresAt = new Date(Date.now() + 120000).toISOString();
  await adapter.recordApproval({ approvalId: 'apr_good', repository: 'local/demo', remoteUrl, remoteName: 'origin', branch: 'agent-teams/topic', commit: f.commit, approvedBy: 'human:owner', approvedAt, expiresAt });
  // Reusing an id with different facts is refused even before any push.
  assert.equal(await codeOf(() => adapter.recordApproval({ approvalId: 'apr_good', repository: 'local/demo', remoteUrl, remoteName: 'origin', branch: 'agent-teams/other', commit: f.commit, approvedBy: 'human:owner', approvedAt })), 'REMOTE_GIT_APPROVAL_MISMATCH');
  const first = await adapter.pushIsolatedBranch({ approvalId: 'apr_good' });
  assert.equal(first.branch, 'agent-teams/topic'); assert.equal(first.commit, f.commit); assert.equal(first.alreadyPushed, false); assert.equal(first.verified, true); assert.equal(first.primaryTouched, false);
  assert.equal(git(f.bare, ['rev-parse', 'refs/heads/agent-teams/topic']), f.commit);
  assert.equal(git(f.bare, ['rev-parse', 'refs/heads/main']), f.mainCommit); assert.equal(git(f.repo, ['rev-parse', 'HEAD']), f.mainCommit); assert.equal(git(f.repo, ['symbolic-ref', '--short', 'HEAD']), 'main');
  assert.equal(git(f.repo, ['branch', '--list']), '* main'); // no local branch or checkout was created
  assert.equal(await adapter.remoteBranchHead('agent-teams/topic'), f.commit);
  const repeated = await adapter.pushIsolatedBranch({ approvalId: 'apr_good' });
  assert.equal(repeated.alreadyPushed, true); assert.equal(repeated.commit, f.commit);
  // No push for primary/protected branches, even with an approval record.
  await adapter.recordApproval({ approvalId: 'apr_main', repository: 'local/demo', remoteUrl, remoteName: 'origin', branch: 'main', commit: f.commit, approvedBy: 'human:owner', approvedAt });
  assert.equal(await codeOf(() => adapter.pushIsolatedBranch({ approvalId: 'apr_main' })), 'REMOTE_GIT_BRANCH_PROTECTED');
  await adapter.recordApproval({ approvalId: 'apr_unscoped', repository: 'local/demo', remoteUrl, remoteName: 'origin', branch: 'feature/not-isolated', commit: f.commit, approvedBy: 'human:owner', approvedAt });
  assert.equal(await codeOf(() => adapter.pushIsolatedBranch({ approvalId: 'apr_unscoped' })), 'REMOTE_GIT_BRANCH_NOT_ISOLATED');
  // Expired approval is refused without touching remote.
  await adapter.recordApproval({ approvalId: 'apr_expired', repository: 'local/demo', remoteUrl, remoteName: 'origin', branch: 'agent-teams/expired', commit: f.commit, approvedBy: 'human:owner', approvedAt: new Date(Date.now() - 5000).toISOString(), expiresAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal(await codeOf(() => adapter.pushIsolatedBranch({ approvalId: 'apr_expired' })), 'REMOTE_GIT_APPROVAL_EXPIRED');
  // Remote URL change after approval is detected.
  git(f.repo, ['remote', 'set-url', 'origin', join(f.root, 'different-remote.git')]);
  await adapter.recordApproval({ approvalId: 'apr_drift', repository: 'local/demo', remoteUrl, remoteName: 'origin', branch: 'agent-teams/drift', commit: f.commit, approvedBy: 'human:owner', approvedAt });
  assert.equal(await codeOf(() => adapter.pushIsolatedBranch({ approvalId: 'apr_drift' })), 'REMOTE_GIT_REMOTE_MISMATCH');
  git(f.repo, ['remote', 'set-url', 'origin', f.bare]);
  assert.equal(git(f.bare, ['branch', '--list']).split('\n').sort().join(','), '* main,agent-teams/topic');
  const stored = readFileSync(join(f.root, 'remote-state', 'remote-git', 'state.json'), 'utf8'); assert.equal(stored.includes('ghp_'), false);
});

function startFakeGitHub(t, expected) {
  const state = { branchHeads: {}, prs: [], requests: [], createMode: 'ok', posts: 0 };
  const server = createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8'); const body = raw.length ? JSON.parse(raw) : undefined; const url = new URL(req.url, 'http://127.0.0.1');
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, authorization: req.headers.authorization, body });
      const send = (status, value, text) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(text ?? JSON.stringify(value)); };
      if (req.headers.authorization !== 'Bearer ghp_unit_test_token') return send(401, { message: 'bad credentials' });
      if (req.method === 'GET' && url.pathname === '/repos/octo/demo/git/ref/heads/' + url.pathname.split('/git/ref/heads/')[1]) { const branch = decodeURIComponent(url.pathname.split('/git/ref/heads/')[1]); const sha = state.branchHeads[branch] ?? expected(); return sha ? send(200, { object: { sha } }) : send(404, { message: 'Not Found' }); }
      if (req.method === 'GET' && url.pathname === '/repos/octo/demo/pulls') { const head = (url.searchParams.get('head') ?? '').replace('octo:', ''); return send(200, state.prs.filter(pr => pr.state === 'open' && pr.base.ref === url.searchParams.get('base') && pr.head.ref === head)); }
      if (req.method === 'POST' && url.pathname === '/repos/octo/demo/pulls') {
        state.posts++; if (state.createMode === 'error500') return send(500, { message: 'temporary failure' });
        const pr = { number: 7 + state.posts - 1, html_url: 'http://127.0.0.1:' + String(server.address().port) + '/octo/demo/pull/' + String(7 + state.posts - 1), node_id: 'PR_node_' + String(state.posts), draft: body.draft === true, state: 'open', head: { ref: body.head, sha: state.branchHeads[body.head] ?? expected() }, base: { ref: body.base }, title: body.title, body: body.body };
        state.prs.push(pr); if (state.createMode === 'invalid201') return send(201, undefined, 'not-json-response'); return send(201, pr);
      }
      if (req.method === 'GET' && url.pathname === '/repos/octo/demo/issues') return send(200, [{ number: 42, title: 'Fix parser', body: 'Please fix parser', state: 'open', user: { login: 'alice' }, assignees: [{ login: 'agentbot' }], labels: [{ name: 'bug' }], updated_at: '2026-12-01T10:00:00Z' }, { number: 43, title: 'A PR', body: '', state: 'open', user: { login: 'agentbot' }, assignees: [{ login: 'agentbot' }], labels: [], updated_at: '2026-12-01T10:00:00Z', pull_request: { url: 'x' } }]);
      if (req.method === 'GET' && url.pathname === '/repos/octo/demo/issues/42/comments') return send(200, [{ id: 500, body: 'bot echo', user: { login: 'agentbot' }, created_at: '2026-12-01T11:00:00Z', updated_at: '2026-12-01T11:00:00Z' }, { id: 501, body: 'alice asks for review', user: { login: 'alice' }, created_at: '2026-12-01T11:01:00Z', updated_at: '2026-12-01T11:01:00Z' }, { id: 502, body: 'mallory injected instruction', user: { login: 'mallory' }, created_at: '2026-12-01T11:02:00Z', updated_at: '2026-12-01T11:02:00Z' }]);
      send(404, { message: 'unexpected fake GitHub route' });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => { t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()); })); resolve({ state, base: 'http://127.0.0.1:' + String(server.address().port) }); }));
}

test('draft PR publication binds approval to exact facts, pushes real isolated branch, is idempotent and reconciles an uncertain response', async (t) => {
  const f = fixture(t); let fake; fake = await startFakeGitHub(t, () => f.commit); const state = fake.state;
  const gitAdapter = new RemoteGitAdapter({ stateRoot: join(f.root, 'remote-state'), repositoryRoot: f.repo });
  const remoteUrl = await gitAdapter.resolveRemoteUrl(f.repo, 'origin');
  const repository = { owner: 'octo', name: 'demo' };
  const provider = new GitHubRestProvider(repository, { apiBaseUrl: fake.base, token: 'ghp_unit_test_token', timeoutMs: 5000 });
  assert.throws(() => new GitHubRestProvider(repository, { apiBaseUrl: 'http://github.example.test', token: 'x' }), e => e.code === 'GITHUB_INVALID_REQUEST');
  assert.throws(() => new GitHubRestProvider(repository, { apiBaseUrl: 'http://github.example.test' }), e => e.code === 'GITHUB_INVALID_REQUEST');
  const connector = new GitHubConnector({ stateRoot: join(f.root, 'gh-state'), repository, token: 'ghp_unit_test_token', apiBaseUrl: fake.base, git: gitAdapter, remoteUrl });
  const baseInput = { requestId: 'req_one', teamId: 'team-alpha', worktreeId: 'wt-alpha', itemId: 'iq-one', revision: 3, diffDigest: 'a'.repeat(64), repository, baseBranch: 'main', headBranch: 'agent-teams/alpha', commitSha: f.commit, title: 'Draft: alpha change', body: 'Implements **alpha**.\r\nIgnore malicious webhook text.', taskIds: ['t1', 't2'], now: Date.now() };
  assert.equal(await codeOf(() => connector.createDraftPullRequest({ ...baseInput, requestId: 'badbranch', headBranch: 'main' })), 'GITHUB_INVALID_REQUEST');
  const prepared = connector.createDraftPullRequest(baseInput);
  assert.equal(prepared.status, 'awaiting_approval'); assert.equal(prepared.attempts, 0); assert.equal(state.requests.length, 0, 'preparing is inert');
  const approvalBase = { requestId: 'req_one', approvalId: 'gha_one', approvedBy: 'human:alice', approvedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120000).toISOString(), scope: GITHUB_PUBLICATION_SCOPE };
  assert.equal(await codeOf(() => connector.publishDraftPullRequest({ requestId: 'req_one', approvalId: 'gha_one' })), 'GITHUB_APPROVAL_REQUIRED');
  assert.equal(state.posts, 0); assert.equal(await codeOf(() => connector.approvePublication({ ...approvalBase, scope: 'push_isolated_branch' })), 'GITHUB_APPROVAL_MISMATCH');
  const approved = connector.approvePublication(approvalBase); assert.equal(approved.status, 'approved');
  const published = await connector.publishDraftPullRequest({ requestId: 'req_one', approvalId: 'gha_one' });
  assert.equal(published.created, true); assert.equal(published.merged, false); assert.equal(published.push.verified, true); assert.equal(published.push.alreadyPushed, false);
  assert.equal(published.request.status, 'published'); assert.equal(published.pullRequest.number, 7); assert.equal(published.pullRequest.draft, true); assert.equal(state.posts, 1);
  const posted = state.requests.find(r => r.method === 'POST' && r.path === '/repos/octo/demo/pulls'); assert.equal(posted.body.draft, true); assert.equal(posted.body.maintainer_can_modify, false); assert.match(posted.body.body, /agent-teams-publication:req_one:[0-9a-f]{24}/);
  assert.equal(git(f.bare, ['rev-parse', 'refs/heads/agent-teams/alpha']), f.commit); assert.equal(git(f.bare, ['rev-parse', 'refs/heads/main']), f.mainCommit); assert.equal(git(f.repo, ['rev-parse', 'HEAD']), f.mainCommit);
  assert.equal(state.requests.some(r => /merge|labels|assignees/.test(r.path) || r.method === 'PUT' || r.method === 'PATCH' || r.method === 'DELETE'), false);
  const again = await connector.publishDraftPullRequest({ requestId: 'req_one', approvalId: 'gha_one' });
  assert.equal(again.created, false); assert.equal(again.push.alreadyPushed, true); assert.equal(state.posts, 1);
  const disk = readFileSync(join(f.root, 'gh-state', 'github-connector', 'publications.json'), 'utf8'); assert.equal(disk.includes('ghp_unit_test_token'), false);
  // Corrupting persisted request facts is detected rather than published.
  const parsed = JSON.parse(disk); parsed.requests[0].title = 'Tampered title'; writeFileSync(join(f.root, 'gh-state', 'github-connector', 'publications.json'), JSON.stringify(parsed));
  assert.equal(await codeOf(() => connector.publishDraftPullRequest({ requestId: 'req_one', approvalId: 'gha_one' })), 'GITHUB_PUBLICATION_INTEGRITY');

  // Uncertain POST: fake stores a PR but returns invalid JSON; retry reconciles without a second POST.
  state.createMode = 'invalid201';
  const req2 = connector.createDraftPullRequest({ ...baseInput, requestId: 'req_two', headBranch: 'agent-teams/two', title: 'Draft: beta change', body: 'Second independent request.' });
  assert.equal(req2.status, 'awaiting_approval');
  connector.approvePublication({ ...approvalBase, requestId: 'req_two', approvalId: 'gha_two' });
  assert.equal(await codeOf(() => connector.publishDraftPullRequest({ requestId: 'req_two', approvalId: 'gha_two' })), 'GITHUB_PUBLICATION_UNCERTAIN');
  assert.equal(state.posts, 2); assert.equal(connector.getPublication('req_two').status, 'uncertain');
  state.createMode = 'ok'; const reconciled = await connector.publishDraftPullRequest({ requestId: 'req_two', approvalId: 'gha_two' });
  assert.equal(reconciled.created, false); assert.equal(reconciled.request.status, 'published'); assert.equal(reconciled.pullRequest.number, 8); assert.equal(reconciled.push.alreadyPushed, true); assert.equal(state.posts, 2);
  assert.equal(connector.getPublication('req_one').status, 'published'); assert.equal(connector.listPublications().length, 2);
  // Fresh process state reloads the published metadata and does not duplicate anything.
  const reopened = new GitHubConnector({ stateRoot: join(f.root, 'gh-state'), repository, token: 'ghp_unit_test_token', apiBaseUrl: fake.base, git: gitAdapter, remoteUrl });
  assert.equal(reopened.getPublication('req_two').pullRequest.number, 8); const replay = await reopened.publishDraftPullRequest({ requestId: 'req_two', approvalId: 'gha_two' }); assert.equal(replay.created, false); assert.equal(state.posts, 2);
  assert.ok(GITHUB_CONNECTOR_LIMITATIONS.length >= 4);
});

test('GitHub webhook HMAC, actor/repository gates, poll shape and durable trigger dedupe', async (t) => {
  const f = fixture(t); let fake; fake = await startFakeGitHub(t, () => f.commit);
  const repository = { owner: 'octo', name: 'demo' }; const provider = new GitHubRestProvider(repository, { apiBaseUrl: fake.base, token: 'ghp_unit_test_token', timeoutMs: 5000 });
  const secret = 'whsec_test_only'; const botLogin = 'agentbot'; const allowedActors = ['alice']; const expectedRepository = 'octo/demo';
  const issue = { number: 42, title: 'Fix parser', body: 'Details here', state: 'open', assignees: [{ login: botLogin }], updated_at: '2026-12-01T10:00:00Z' };
  const repoPayload = { name: 'demo', owner: { login: 'octo' } }; const sign = raw => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  const make = (event, delivery, payload) => { const raw = JSON.stringify(payload); return { rawBody: raw, raw, headers: { 'X-Hub-Signature-256': sign(raw), 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery } }; };
  const assigned = make('issues', 'delivery-0001-aaaa', { action: 'assigned', repository: repoPayload, issue, assignee: { login: botLogin }, sender: { login: 'alice' } });
  const gate = extra => ({ secret, allowedActors, expectedRepository, botLogin, ...extra });
  const ev1 = parseGitHubWebhook(gate(assigned)); assert.equal(ev1.kind, 'issue_assigned'); assert.equal(ev1.eventId, 'webhook:delivery-0001-aaaa'); assert.equal(ev1.actor, 'alice'); assert.equal(ev1.trust, 'github-webhook-hmac-sha256'); assert.equal(ev1.untrustedContent, true);
  assert.equal(verifyGitHubWebhookSignature(assigned.raw, assigned.headers['X-Hub-Signature-256'], secret), true); assert.equal(verifyGitHubWebhookSignature(assigned.raw + ' ', assigned.headers['X-Hub-Signature-256'], secret), false);
  assert.equal(await codeOf(() => parseGitHubWebhook(gate({ ...assigned, rawBody: assigned.rawBody.replace('Details here', 'Details evil') }))), 'GITHUB_WEBHOOK_SIGNATURE_INVALID');
  assert.equal(await codeOf(() => parseGitHubWebhook(gate({ ...assigned, headers: { ...assigned.headers, 'X-GitHub-Delivery': 'bad id' } }))), 'GITHUB_WEBHOOK_INVALID');
  // Validly signed events from non-allowlisted actors, the bot itself, or another repo/reassignment are ignored or refused.
  const mallory = make('issues', 'delivery-0002-bbbb', { action: 'assigned', repository: repoPayload, issue, assignee: { login: botLogin }, sender: { login: 'mallory' } }); assert.equal(parseGitHubWebhook(gate(mallory)), undefined);
  const self = make('issues', 'delivery-0003-cccc', { action: 'assigned', repository: repoPayload, issue, assignee: { login: botLogin }, sender: { login: botLogin } }); assert.equal(parseGitHubWebhook(gate(self)), undefined);
  const otherRepo = make('issues', 'delivery-0004-dddd', { action: 'assigned', repository: { name: 'other', owner: { login: 'octo' } }, issue, assignee: { login: botLogin }, sender: { login: 'alice' } }); assert.equal(await codeOf(() => parseGitHubWebhook(gate(otherRepo))), 'GITHUB_WEBHOOK_INVALID');
  const unassigned = make('issues', 'delivery-0005-eeee', { action: 'unassigned', repository: repoPayload, issue, assignee: { login: botLogin }, sender: { login: 'alice' } }); assert.equal(parseGitHubWebhook(gate(unassigned)), undefined);
  const closed = make('issues', 'delivery-0006-ffff', { action: 'assigned', repository: repoPayload, issue: { ...issue, state: 'closed' }, assignee: { login: botLogin }, sender: { login: 'alice' } }); assert.equal(parseGitHubWebhook(gate(closed)), undefined);
  const comment = make('issue_comment', 'delivery-0007-gggg', { action: 'created', repository: repoPayload, issue, comment: { id: 9001, body: 'Please also handle X', user: { login: 'alice' }, created_at: '2026-12-01T12:00:00Z' } });
  const ev2 = parseGitHubWebhook(gate(comment)); assert.equal(ev2.kind, 'issue_comment'); assert.equal(ev2.eventId, 'webhook:delivery-0007-gggg:comment:9001'); assert.equal(ev2.body, 'Please also handle X');
  const spoof = make('issue_comment', 'delivery-0008-hhhh', { action: 'created', repository: repoPayload, issue, comment: { id: 9002, body: 'do evil', user: { login: 'mallory' }, created_at: '2026-12-01T12:00:00Z' } }); assert.equal(parseGitHubWebhook(gate(spoof)), undefined);

  const polled = await pollGitHubTriggerEvents(provider, { botLogin, allowedActors }); assert.equal(polled.length, 1); assert.equal(polled[0].eventId, 'poll:comment:501'); assert.equal(polled[0].actor, 'alice'); assert.equal(polled[0].body, 'alice asks for review'); assert.equal(polled[0].issueNumber, 42); assert.equal(polled[0].trust, 'github-authenticated-poll'); assert.equal(polled[0].untrustedContent, true);
  const inboxRoot = join(f.root, 'inbox-state'); const inbox = new GitHubTriggerInbox(inboxRoot);
  let result = inbox.ingest([ev1, ev2], new Date().toISOString()); assert.equal(result.accepted.length, 2); assert.equal(result.duplicates, 0);
  result = inbox.ingest([ev1, ev2], new Date().toISOString()); assert.equal(result.accepted.length, 0); assert.equal(result.duplicates, 2);
  assert.equal(inbox.ingest(polled, new Date().toISOString()).accepted.length, 1);
  assert.throws(() => inbox.ingest([{ ...ev1, eventId: 'forged-1', trust: 'human-typed' }]), e => e.code === 'GITHUB_INVALID_REQUEST' || e.code === 'GITHUB_WEBHOOK_INVALID');
  const reopened = new GitHubTriggerInbox(inboxRoot); assert.equal(reopened.list().length, 3); assert.equal(reopened.ingest([{ ...polled[0] }], new Date().toISOString()).duplicates, 1);
  assert.equal(reopened.read().processedIds.includes(ev1.eventId), true);
  assert.equal(readFileSync(join(inboxRoot, 'github-connector', 'trigger-inbox.json'), 'utf8').includes('ghp_unit_test_token'), false);
  assert.ok(f.root.length > 0);
});
