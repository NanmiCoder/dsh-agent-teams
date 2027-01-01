import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ConflictWorkflow } from '../lib/conflict-workflow.js';

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}
function write(cwd, file, text) { writeFileSync(join(cwd, file), text, 'utf8'); }
function commitAll(cwd, message) { git(cwd, ['add', '-A']); git(cwd, ['commit', '--no-verify', '-m', message]); return git(cwd, ['rev-parse', 'HEAD']); }
function initRepo(dir) {
  mkdirSync(dir, { recursive: true }); git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test Owner']); git(dir, ['config', 'user.email', 'owner@example.test']);
  git(dir, ['config', 'commit.gpgsign', 'false']); git(dir, ['config', 'core.autocrlf', 'false']);
}
function codeOf(fn) { try { fn(); } catch (e) { return e.code; } return undefined; }

test('explicit isolated rebase replays a clean reviewed branch linearly onto ours and never updates primary or branch refs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-rebase-clean-')); t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(root, 'repo'); initRepo(repo);
  write(repo, 'a.txt', 'base\n'); const base = commitAll(repo, 'base');
  git(repo, ['checkout', '-b', 'feature']); write(repo, 'feature.txt', 'feature\n'); const featureOriginal = commitAll(repo, 'feature work');
  git(repo, ['checkout', 'main']); write(repo, 'main.txt', 'main\n'); const mainHead = commitAll(repo, 'main work');
  const stateRoot = join(root, 'state');
  const workflow = new ConflictWorkflow({ stateRoot, repositoryRoot: repo });
  const merge = await workflow.startMergeConflictSession({ theirs: 'feature' });
  assert.equal(merge.status, 'committed'); assert.equal(merge.checkout, '');
  assert.equal(workflow.getSession(merge.sessionId).status, 'committed');
  assert.equal(workflow.listSessions().length, 1);
  const rebase = await workflow.startIsolatedRebase(merge.sessionId, { by: 'owner:alice', now: 1767225600000 });
  assert.equal(rebase.status, 'rebased'); assert.equal(rebase.checkout, ''); assert.deepEqual(rebase.conflicts, []); assert.deepEqual(rebase.files, {});
  assert.equal(rebase.upstreamCommit, mainHead); assert.equal(rebase.originalHead, featureOriginal); assert.equal(rebase.mergedBase, undefined);
  assert.equal(rebase.primaryHeadUnchanged, true); assert.equal(rebase.requestedBy, 'owner:alice');
  assert.match(rebase.commit, /^[0-9a-f]{40}$/); assert.notEqual(rebase.commit, featureOriginal);
  assert.deepEqual(git(repo, ['rev-list', '--parents', '-n', '1', rebase.commit]).split(' '), [rebase.commit, mainHead]);
  assert.notEqual(base, mainHead);
  assert.equal(git(repo, ['show', rebase.commit + ':feature.txt']), 'feature'); assert.equal(git(repo, ['show', rebase.commit + ':main.txt']), 'main');
  assert.equal(git(repo, ['rev-parse', 'main']), mainHead); assert.equal(git(repo, ['rev-parse', 'feature']), featureOriginal); assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).length, 1);
  assert.equal(existsSync(join(stateRoot, 'remote-git', 'rebases', rebase.rebaseId)), false);
  assert.deepEqual(workflow.listRebases(), []);
  assert.equal(codeOf(() => workflow.getRebase(rebase.rebaseId)), 'CONFLICT_SESSION_NOT_FOUND');
});

test('isolated rebase with sequential conflicts supports theirs, owner-discarded work, and agent-assisted resolution before linear completion', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-rebase-conflict-')); t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(root, 'repo'); initRepo(repo);
  write(repo, 'a.txt', 'base-a\n'); write(repo, 'b.txt', 'base-b\n'); write(repo, 'c.txt', 'base-c\n'); const base = commitAll(repo, 'base');
  git(repo, ['checkout', '-b', 'feature']);
  write(repo, 'a.txt', 'feature-a\n'); commitAll(repo, 'feature a');
  write(repo, 'b.txt', 'feature-b\n'); const featureOriginal = commitAll(repo, 'feature b');
  git(repo, ['checkout', 'main']);
  write(repo, 'a.txt', 'main-a1\n'); commitAll(repo, 'main a1');
  write(repo, 'a.txt', 'main-a2\n'); write(repo, 'b.txt', 'main-b\n'); const mainHead = commitAll(repo, 'main a2 b');
  const stateRoot = join(root, 'state'); const workflow = new ConflictWorkflow({ stateRoot, repositoryRoot: repo });
  const merge = await workflow.startMergeConflictSession({ theirs: 'feature' });
  assert.equal(merge.status, 'conflicted'); assert.deepEqual(merge.conflicts, ['a.txt', 'b.txt']);
  const started = await workflow.startIsolatedRebase(merge.sessionId, { by: 'owner:alice' });
  assert.equal(started.status, 'conflict'); assert.deepEqual(started.conflicts, ['a.txt']);
  assert.equal(started.files['a.txt'].base.text, 'base-a\n'); assert.equal(started.files['a.txt'].ours.text, 'main-a2\n'); assert.equal(started.files['a.txt'].theirs.text, 'feature-a\n');
  assert.equal(started.primaryHeadUnchanged, true); assert.equal(git(repo, ['rev-parse', 'main']), mainHead); assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(workflow.getSession(merge.sessionId).status, 'conflicted');
  assert.equal(codeOf(() => workflow.continueIsolatedRebase(started.rebaseId, { by: 'owner:alice' })), 'CONFLICT_SESSION_STATE');
  const chosen = workflow.chooseConflictResolution(started.rebaseId, { path: 'a.txt', choice: 'theirs', by: 'owner:alice' });
  assert.equal(chosen.status, 'resolved'); assert.equal(workflow.getRebase(started.rebaseId).files['a.txt'].resolution.choice, 'theirs');
  const second = workflow.continueIsolatedRebase(started.rebaseId, { by: 'owner:alice' });
  assert.equal(second.status, 'conflict'); assert.equal(second.rebaseId, started.rebaseId); assert.deepEqual(second.conflicts, ['b.txt']);
  assert.equal(second.files['a.txt'], undefined); assert.equal(second.files['b.txt'].ours.text, 'main-b\n'); assert.equal(second.files['b.txt'].theirs.text, 'feature-b\n'); assert.equal(second.commit, undefined);
  assert.equal(second.continuedBy, 'owner:alice');
  workflow.requestAgentResolution(second.rebaseId, { path: 'b.txt', requestedBy: 'owner:alice', agentId: 'agent-resolver', instruction: 'keep feature behavior for b' });
  const pending = workflow.getRebase(second.rebaseId); assert.equal(pending.status, 'conflict'); assert.equal(pending.files['b.txt'].request.status, 'pending'); assert.equal(pending.files['b.txt'].resolution, undefined);
  assert.equal(codeOf(() => workflow.applyAgentResolution(second.rebaseId, { path: 'b.txt', agentId: 'other-agent', content: 'wrong\n', by: 'owner:alice' })), 'CONFLICT_INVALID_REQUEST');
  const applied = workflow.applyAgentResolution(second.rebaseId, { path: 'b.txt', agentId: 'agent-resolver', content: 'resolved-b\n', by: 'owner:alice' });
  assert.equal(applied.status, 'resolved');
  const done = workflow.continueIsolatedRebase(second.rebaseId, { by: 'owner:alice' });
  assert.equal(done.status, 'rebased'); assert.equal(done.checkout, ''); assert.deepEqual(done.conflicts, []); assert.deepEqual(done.files, {}); assert.equal(done.continuedBy, 'owner:alice'); assert.equal(done.primaryHeadUnchanged, true);
  assert.match(done.commit, /^[0-9a-f]{40}$/);
  assert.equal(git(repo, ['show', done.commit + ':a.txt']), 'feature-a'); assert.equal(git(repo, ['show', done.commit + ':b.txt']), 'resolved-b');
  const history = git(repo, ['rev-list', '--parents', mainHead + '..' + done.commit]).split('\n'); assert.equal(history.length, 2);
  const finalParents = history[0].split(' '); const firstParents = history[1].split(' '); assert.deepEqual(finalParents.slice(1), [firstParents[0]]); assert.deepEqual(firstParents.slice(1), [mainHead]);
  assert.notEqual(base, mainHead); assert.equal(git(repo, ['rev-parse', 'main']), mainHead); assert.equal(git(repo, ['rev-parse', 'feature']), featureOriginal); assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).length, 2);
  assert.equal(existsSync(join(stateRoot, 'remote-git', 'rebases', done.rebaseId)), false); assert.deepEqual(workflow.listRebases(), []);
  assert.equal(workflow.getSession(merge.sessionId).status, 'conflicted');
  workflow.discardConflictSession(merge.sessionId);
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).length, 1);
  assert.equal(codeOf(() => workflow.getRebase(done.rebaseId)), 'CONFLICT_SESSION_NOT_FOUND');
  assert.equal(codeOf(() => workflow.continueIsolatedRebase(done.rebaseId, { by: 'owner:alice' })), 'CONFLICT_SESSION_NOT_FOUND');
  const again = await workflow.startIsolatedRebase((await workflow.startMergeConflictSession({ theirs: 'feature' })).sessionId, { by: 'owner:alice' });
  assert.equal(again.status, 'conflict'); const isolated = join(again.checkout); assert.equal(existsSync(isolated), true);
  const discarded = workflow.discardIsolatedRebase(again.rebaseId); assert.equal(discarded.removed, true); assert.equal(discarded.primaryHeadUnchanged, true); assert.equal(existsSync(isolated), false);
  assert.equal(git(repo, ['rev-parse', 'main']), mainHead); assert.equal(git(repo, ['rev-parse', 'feature']), featureOriginal); assert.equal(git(repo, ['status', '--porcelain']), '');
});
