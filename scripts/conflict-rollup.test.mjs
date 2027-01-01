import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ConflictWorkflow, CONFLICT_WORKFLOW_LIMITATIONS } from '../lib/conflict-workflow.js';
import { ProjectRollup, PROJECT_ROLLUP_LIMITATIONS } from '../lib/project-rollup.js';

function git(cwd, args, allowFailure = false) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } });
  if (!allowFailure && r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}
function codeOf(fn) { try { fn(); } catch (e) { return e.code; } return undefined; }
function tempRoot(t) { const root = mkdtempSync(join(tmpdir(), 'agentteams-rg-')); t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 })); return root; }
function sha(text) { return createHash('sha256').update(text).digest('hex'); }

test('isolated conflict workflow inspects ours/theirs/base and diff, resolves by choice and agent assistance without touching primary, and selectively restores journaled edits', async (t) => {
  const root = tempRoot(t); const repo = join(root, 'repo'); mkdirSync(repo);
  git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'Test Owner']); git(repo, ['config', 'user.email', 'owner@example.test']); git(repo, ['config', 'commit.gpgsign', 'false']); git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'shared.txt'), 'top\nvalue=base\nbottom\n'); writeFileSync(join(repo, 'same.txt'), 'one\ntwo\n'); writeFileSync(join(repo, 'agent.txt'), 'v=base\n'); writeFileSync(join(repo, 'deleted.txt'), 'keep base\n'); writeFileSync(join(repo, 'notes.txt'), 'notes base\n'); writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
  git(repo, ['add', '-A']); git(repo, ['commit', '-m', 'base']);
  git(repo, ['checkout', '-b', 'feature']);
  writeFileSync(join(repo, 'shared.txt'), 'top\nvalue=theirs\nbottom\n'); writeFileSync(join(repo, 'same.txt'), 'one\ntheirs\n'); writeFileSync(join(repo, 'agent.txt'), 'v=theirs\n'); writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 4, 5, 6])); git(repo, ['rm', 'deleted.txt']); git(repo, ['add', '-A']); git(repo, ['commit', '-m', 'theirs']);
  const theirs = git(repo, ['rev-parse', 'HEAD']).out;
  git(repo, ['checkout', 'main']);
  writeFileSync(join(repo, 'shared.txt'), 'top\nvalue=ours\nbottom\n'); writeFileSync(join(repo, 'same.txt'), 'one\nours\n'); writeFileSync(join(repo, 'agent.txt'), 'v=ours\n'); writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 7, 8, 9])); writeFileSync(join(repo, 'deleted.txt'), 'keep ours\n'); git(repo, ['add', '-A']); git(repo, ['commit', '-m', 'ours']);
  const ours = git(repo, ['rev-parse', 'HEAD']).out; const primaryBefore = readFileSync(join(repo, 'shared.txt'), 'utf8');
  const workflow = new ConflictWorkflow({ stateRoot: root, repositoryRoot: repo, journalDir: join(root, 'conflict-journal'), journalRoot: root });

  assert.equal(codeOf(() => workflow.getSession('cw-missing')), 'CONFLICT_SESSION_NOT_FOUND');
  const session = await workflow.startMergeConflictSession({ theirs });
  assert.equal(session.status, 'conflicted'); assert.equal(session.ours, ours); assert.equal(session.theirs, theirs); assert.equal(session.primaryHeadAtStart, ours);
  assert.deepEqual(session.conflicts, ['agent.txt', 'bin.dat', 'deleted.txt', 'same.txt', 'shared.txt']);
  assert.notEqual(session.checkout, repo); assert.equal(session.checkout.startsWith(root), true); assert.equal(git(repo, ['rev-parse', 'HEAD']).out, ours); assert.equal(git(repo, ['status', '--porcelain']).out, '');
  const shared = workflow.inspectConflict(session.sessionId, 'shared.txt');
  assert.equal(shared.base.text, 'top\nvalue=base\nbottom\n'); assert.equal(shared.ours.text, 'top\nvalue=ours\nbottom\n'); assert.equal(shared.theirs.text, 'top\nvalue=theirs\nbottom\n'); assert.equal(shared.base.sha256, sha(shared.base.text)); assert.equal(shared.diff.includes('value=ours') && shared.diff.includes('value=theirs'), true);
  const binary = workflow.inspectConflict(session.sessionId, 'bin.dat'); assert.equal(binary.ours.binary, true); assert.equal(binary.ours.text, undefined); assert.equal(binary.ours.bytes, 4);
  assert.equal(codeOf(() => workflow.inspectConflict(session.sessionId, 'notes.txt')), 'CONFLICT_PATH_NOT_CONFLICTED');

  // Journaled edits are confined to the disposable checkout.
  const r1 = await workflow.editIsolatedFile(session.sessionId, { path: 'notes.txt', content: 'journal edit one\n', intent: 'first isolated edit', by: 'agent:resolver' });
  const r2 = await workflow.editIsolatedFile(session.sessionId, { path: 'notes.txt', content: 'journal edit two\n', intent: 'second isolated edit', by: 'agent:resolver' });
  const r3 = await workflow.editIsolatedFile(session.sessionId, { path: 'drafts/new.txt', content: 'brand new isolated note\n', intent: 'create isolated note', by: 'agent:resolver' });
  assert.equal(r2.sha256, sha('journal edit two\n')); assert.equal(readFileSync(join(session.checkout, 'notes.txt'), 'utf8'), 'journal edit two\n'); assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'notes base\n'); assert.equal(existsSync(join(repo, 'drafts')), false);
  const effects = await workflow.listJournaledEffects(); for (const r of [r1, r2, r3]) assert.equal(effects.some(e => e.id === r.receiptId && e.status === 'committed'), true);
  let restored = await workflow.restoreSelectiveEffects([r2.receiptId]); assert.equal(restored.stoppedAt, undefined); assert.equal(restored.restored.length, 1); assert.equal(restored.restored[0].outcome, 'restored'); assert.equal(restored.restored[0].changed, true); assert.equal(readFileSync(join(session.checkout, 'notes.txt'), 'utf8'), 'journal edit one\n');
  writeFileSync(join(session.checkout, 'notes.txt'), 'external drift\n'); assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'notes base\n');
  const refused = await workflow.restoreSelectiveEffects([r1.receiptId]); assert.equal(refused.restored.length, 0); assert.equal(refused.stoppedAt, r1.receiptId); assert.match(refused.error, /drift/i); assert.equal(readFileSync(join(session.checkout, 'notes.txt'), 'utf8'), 'external drift\n');
  const forced = await workflow.restoreSelectiveEffects([r1.receiptId], { force: true }); assert.equal(forced.restored.length, 1); assert.equal(forced.restored[0].outcome, 'restored'); assert.equal(readFileSync(join(session.checkout, 'notes.txt'), 'utf8'), 'notes base\n');
  // Restoring an already-rolled-back receipt is idempotent and never rewrites the target; the newly created file is removed independently.
  const combined = await workflow.restoreSelectiveEffects([r3.receiptId, r2.receiptId]); assert.equal(combined.stoppedAt, undefined); assert.equal(combined.restored.length, 2); assert.equal(combined.restored[0].receiptId, r3.receiptId); assert.equal(combined.restored[0].outcome, 'restored'); assert.equal(existsSync(join(session.checkout, 'drafts/new.txt')), false); assert.equal(combined.restored[1].receiptId, r2.receiptId); assert.equal(combined.restored[1].outcome, 'already_rolled_back'); assert.equal(combined.restored[1].changed, false); assert.equal(readFileSync(join(session.checkout, 'notes.txt'), 'utf8'), 'notes base\n'); assert.equal(readFileSync(join(repo, 'notes.txt'), 'utf8'), 'notes base\n');
  const missing = await workflow.restoreSelectiveEffects([r3.receiptId, 'rg-does-not-exist']); assert.equal(missing.restored.length, 1); assert.equal(missing.restored[0].outcome, 'already_rolled_back'); assert.equal(missing.stoppedAt, 'rg-does-not-exist'); assert.match(missing.error, /not found/i);
  // Owner choices and agent-assisted resolution operate only on the isolated worktree.
  let current = workflow.chooseConflictResolution(session.sessionId, { path: 'shared.txt', choice: 'ours', by: 'owner:carol' }); assert.equal(current.status, 'conflicted'); assert.equal(current.files['shared.txt'].resolution.choice, 'ours'); assert.equal(current.files['shared.txt'].resolution.contentSha256, shared.ours.sha256); assert.equal(readFileSync(join(session.checkout, 'shared.txt'), 'utf8'), 'top\nvalue=ours\nbottom\n');
  current = workflow.requestAgentResolution(session.sessionId, { path: 'shared.txt', requestedBy: 'owner:carol', agentId: 'resolver-bot', instruction: 'Propose a merged line, do not commit.' }); assert.equal(current.files['shared.txt'].request.status, 'pending');
  assert.equal(codeOf(() => workflow.chooseConflictResolution(session.sessionId, { path: 'deleted.txt', choice: 'theirs', by: 'owner:carol' })), 'CONFLICT_SIDE_UNAVAILABLE');
  workflow.chooseConflictResolution(session.sessionId, { path: 'deleted.txt', choice: 'ours', by: 'owner:carol' });
  assert.equal(codeOf(() => workflow.chooseConflictResolution(session.sessionId, { path: 'bin.dat', choice: 'ours', by: 'owner:carol' })), 'CONFLICT_BINARY_CONTENT');
  workflow.chooseConflictResolution(session.sessionId, { path: 'bin.dat', choice: 'manual', content: 'binary resolved by owner note\n', by: 'owner:carol' });
  workflow.chooseConflictResolution(session.sessionId, { path: 'same.txt', choice: 'manual', content: 'one\nmerged\n', by: 'owner:carol' });
  workflow.requestAgentResolution(session.sessionId, { path: 'agent.txt', requestedBy: 'owner:carol', agentId: 'resolver-bot', instruction: 'Reconcile values.' }); assert.equal(workflow.inspectConflict(session.sessionId, 'same.txt').resolution.choice, 'manual');
  assert.equal(codeOf(() => workflow.applyAgentResolution(session.sessionId, { path: 'agent.txt', agentId: 'intruder', content: 'v=evil\n', by: 'owner:mallory' })), 'CONFLICT_INVALID_REQUEST');
  current = workflow.applyAgentResolution(session.sessionId, { path: 'agent.txt', agentId: 'resolver-bot', content: 'v=merged\n', by: 'owner:carol' }); assert.equal(current.files['agent.txt'].resolution.agentId, 'resolver-bot'); assert.equal(current.files['agent.txt'].request.status, 'applied'); assert.equal(current.status, 'conflicted'); assert.equal(current.files['shared.txt'].resolution, undefined); assert.equal(current.files['shared.txt'].request.status, 'pending');
  assert.equal(codeOf(() => workflow.commitResolution(session.sessionId, { by: 'owner:carol', message: 'must wait for pending proposal' })), 'CONFLICT_SESSION_STATE');
  assert.equal(git(repo, ['rev-parse', 'HEAD']).out, ours);
  current = workflow.applyAgentResolution(session.sessionId, { path: 'shared.txt', agentId: 'resolver-bot', content: 'top\nvalue=reopened\nbottom\n', by: 'owner:carol' }); assert.equal(current.files['shared.txt'].request.status, 'applied'); assert.equal(current.files['shared.txt'].resolution.choice, 'manual'); assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), primaryBefore);
  const committed = workflow.commitResolution(session.sessionId, { by: 'owner:carol', message: 'Resolve isolated integration conflicts' });
  assert.equal(committed.status, 'committed'); assert.match(committed.commit, /^[0-9a-f]{40,64}$/); assert.equal(git(repo, ['cat-file', '-t', committed.commit]).out, 'commit'); assert.equal(git(repo, ['show', committed.commit + ':shared.txt']).out, 'top\nvalue=reopened\nbottom'); assert.equal(git(repo, ['show', committed.commit + ':agent.txt']).out, 'v=merged');
  assert.equal(git(repo, ['rev-parse', 'HEAD']).out, ours); assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), primaryBefore); assert.equal(readFileSync(join(repo, 'deleted.txt'), 'utf8'), 'keep ours\n'); assert.equal(git(repo, ['status', '--porcelain']).out, '');
  assert.equal(codeOf(() => workflow.commitResolution(session.sessionId, { by: 'owner:carol' })), 'CONFLICT_SESSION_STATE');
  const discarded = workflow.discardConflictSession(session.sessionId); assert.equal(discarded.removed, true); assert.equal(discarded.primaryHeadUnchanged, true); assert.equal(existsSync(session.checkout), false); assert.equal(git(repo, ['rev-parse', 'HEAD']).out, ours); assert.equal(git(repo, ['status', '--porcelain']).out, '');
  assert.ok(CONFLICT_WORKFLOW_LIMITATIONS.length >= 4);
});

function worktreeCommit(path, files, message) {
  for (const [name, content] of Object.entries(files)) { mkdirSync(dirname(join(path, name)), { recursive: true }); writeFileSync(join(path, name), content); }
  git(path, ['add', '-A']); git(path, ['-c', 'user.name=Test Contributor', '-c', 'user.email=contributor@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', message]);
}
async function rollupFixture(t) {
  const root = tempRoot(t); const repo = join(root, 'repo'); mkdirSync(repo);
  git(repo, ['init', '-b', 'main']); git(repo, ['config', 'user.name', 'Test Owner']); git(repo, ['config', 'user.email', 'owner@example.test']); git(repo, ['config', 'commit.gpgsign', 'false']); git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'shared.txt'), 'base line\n'); writeFileSync(join(repo, 'README.md'), 'rollup fixture\n'); git(repo, ['add', '-A']); git(repo, ['commit', '-m', 'initial']);
  const stateRoot = join(root, 'rollup-state');
  const rollup = new ProjectRollup({ stateRoot, repositoryRoot: repo });
  return { root, repo, stateRoot, rollup };
}

test('project rollup integrates multiple team worktrees in queue order only after explicit per-item approvals and survives reopen', async (t) => {
  const f = await rollupFixture(t); const rollup = f.rollup;
  await assert.rejects(() => rollup.rollUp(), e => e.code === 'ROLLUP_NOT_INITIALIZED');
  await rollup.initialize();
  let a = await rollup.registerWorktree({ memberId: 'member-a', teamId: 'team-alpha', taskId: 'task-alpha', title: 'Alpha contribution' });
  let b = await rollup.registerWorktree({ memberId: 'member-b', teamId: 'team-beta', taskId: 'task-beta', title: 'Beta contribution' });
  assert.equal(a.itemId, undefined); assert.equal(a.sequence, undefined); assert.equal((await rollup.orderedEntries()).length, 0);
  assert.equal(a.teamId, 'team-alpha'); assert.notEqual(a.path, f.repo); assert.equal(git(f.repo, ['branch', '--list', a.branch]).out.includes(a.branch), true);
  worktreeCommit(a.path, { 'alpha.txt': 'from alpha\n', 'nested/alpha-notes.txt': 'alpha notes\n' }, 'alpha work'); a = await rollup.submitWorktree(a.worktreeId);
  worktreeCommit(b.path, { 'beta.txt': 'from beta\n' }, 'beta work'); b = await rollup.submitWorktree(b.worktreeId); assert.equal(a.sequence < b.sequence, true);
  const registered = await rollup.listRegistrations(); assert.deepEqual(registered.map(r => [r.itemId, r.teamId, r.sequence]), [[a.itemId, 'team-alpha', a.sequence], [b.itemId, 'team-beta', b.sequence]]);
  const mainBefore = git(f.repo, ['rev-parse', 'HEAD']).out;
  const refused = await rollup.rollUp();
  assert.equal(refused.complete, false); assert.deepEqual(refused.integratedItemIds, []); assert.equal(refused.blocked.itemId, a.itemId); assert.equal(refused.blocked.teamId, 'team-alpha'); assert.equal(refused.blocked.reason, 'approval_required'); assert.equal(git(f.repo, ['rev-parse', 'HEAD']).out, mainBefore); assert.equal(existsSync(join(f.repo, 'alpha.txt')), false);
  const stillQueuedB = await rollup.queue.getItem(b.itemId); assert.equal(stillQueuedB.status, 'queued');
  const done = await rollup.rollUp({ approvals: { [b.itemId]: { approver: 'owner:alice', ttlMs: 60000 }, [a.itemId]: { approver: 'owner:alice', ttlMs: 60000 } } });
  assert.equal(done.complete, true); assert.equal(done.blocked, undefined); assert.deepEqual(done.integratedItemIds, [a.itemId, b.itemId]); assert.deepEqual(done.entries.map(e => [e.teamId, e.status, e.memberId, e.taskId]), [['team-alpha', 'integrated', 'member-a', 'task-alpha'], ['team-beta', 'integrated', 'member-b', 'task-beta']]);
  const finalMain = git(f.repo, ['rev-parse', 'HEAD']).out; assert.equal(finalMain, done.entries[1].integratedCommit); assert.notEqual(done.entries[0].integratedCommit, done.entries[1].integratedCommit);
  assert.equal(git(f.repo, ['merge-base', '--is-ancestor', done.entries[0].integratedCommit, done.entries[1].integratedCommit], true).status, 0);
  assert.equal(readFileSync(join(f.repo, 'alpha.txt'), 'utf8'), 'from alpha\n'); assert.equal(readFileSync(join(f.repo, 'beta.txt'), 'utf8'), 'from beta\n'); assert.equal(git(f.repo, ['status', '--porcelain']).out, '');
  const again = await rollup.rollUp(); assert.equal(again.complete, true); assert.deepEqual(again.integratedItemIds, []); assert.deepEqual(again.entries.map(e => e.status), ['integrated', 'integrated']); assert.equal(git(f.repo, ['rev-parse', 'HEAD']).out, finalMain);
  const reopened = new ProjectRollup({ stateRoot: f.stateRoot, repositoryRoot: f.repo }); await reopened.initialize(); const ordered = await reopened.orderedEntries(); assert.deepEqual(ordered.map(e => [e.itemId, e.teamId, e.status, e.integratedCommit]), [[a.itemId, 'team-alpha', 'integrated', done.entries[0].integratedCommit], [b.itemId, 'team-beta', 'integrated', done.entries[1].integratedCommit]]);
  const reopenedRegistrations = await reopened.listRegistrations(); assert.deepEqual(reopenedRegistrations.map(r => r.itemId), [a.itemId, b.itemId]); assert.ok(PROJECT_ROLLUP_LIMITATIONS.length >= 4);
});

test('rollup blocks conflicted and unapproved later teams, never reorders silently, and allows continuing past a blocked team only with explicit approval for the rest', async (t) => {
  const f = await rollupFixture(t); const rollup = f.rollup; await rollup.initialize();
  let a = await rollup.registerWorktree({ memberId: 'member-a', teamId: 'team-alpha', title: 'Alpha shared edit' });
  let b = await rollup.registerWorktree({ memberId: 'member-b', teamId: 'team-beta', title: 'Beta conflicting edit' });
  let c = await rollup.registerWorktree({ memberId: 'member-c', teamId: 'team-gamma', title: 'Gamma independent edit' });
  worktreeCommit(a.path, { 'shared.txt': 'base line changed by alpha\n' }, 'alpha edits shared'); a = await rollup.submitWorktree(a.worktreeId);
  worktreeCommit(b.path, { 'shared.txt': 'base line changed by beta\n' }, 'beta edits shared'); b = await rollup.submitWorktree(b.worktreeId);
  worktreeCommit(c.path, { 'gamma.txt': 'independent gamma\n' }, 'gamma adds file'); c = await rollup.submitWorktree(c.worktreeId);
  const owner = { approver: 'owner:alice', ttlMs: 60000 };
  const first = await rollup.rollUp({ approvals: { [a.itemId]: owner, [b.itemId]: owner, [c.itemId]: owner } });
  assert.equal(first.complete, false); assert.deepEqual(first.integratedItemIds, [a.itemId]); assert.equal(first.blocked.itemId, b.itemId); assert.equal(first.blocked.teamId, 'team-beta'); assert.equal(first.blocked.status, 'conflicted'); assert.equal(first.blocked.reason, 'conflicted'); assert.match(first.blocked.details, /shared\.txt/);
  assert.deepEqual(first.entries.map(e => [e.teamId, e.status]), [['team-alpha', 'integrated'], ['team-beta', 'conflicted']]);
  assert.equal(readFileSync(join(f.repo, 'shared.txt'), 'utf8'), 'base line changed by alpha\n'); assert.equal(existsSync(join(f.repo, 'gamma.txt')), false); assert.equal((await rollup.queue.getItem(b.itemId)).status, 'conflicted'); assert.equal((await rollup.queue.getItem(b.itemId)).approval, undefined); assert.equal(readFileSync(join(b.path, 'shared.txt'), 'utf8'), 'base line changed by beta\n');
  const second = await rollup.rollUp({ approvals: { [a.itemId]: owner, [b.itemId]: owner, [c.itemId]: owner }, continueOnBlocked: true });
  assert.equal(second.complete, false); assert.equal(second.blocked.itemId, b.itemId); assert.deepEqual(second.integratedItemIds, [c.itemId]); assert.deepEqual(second.entries.map(e => [e.teamId, e.status, e.reason ?? null]), [['team-alpha', 'integrated', null], ['team-beta', 'conflicted', 'conflicted'], ['team-gamma', 'integrated', null]]);
  assert.equal(readFileSync(join(f.repo, 'shared.txt'), 'utf8'), 'base line changed by alpha\n'); assert.equal(readFileSync(join(f.repo, 'gamma.txt'), 'utf8'), 'independent gamma\n'); assert.equal((await rollup.queue.getItem(b.itemId)).status, 'conflicted'); assert.equal(git(f.repo, ['rev-parse', 'HEAD']).out, second.entries[2].integratedCommit);
  // A stale review binding supplied by the caller fails closed rather than approving a different revision.
  let d = await rollup.registerWorktree({ memberId: 'member-d', teamId: 'team-delta', title: 'Delta stale review probe' });
  worktreeCommit(d.path, { 'delta.txt': 'delta\n' }, 'delta work'); d = await rollup.submitWorktree(d.worktreeId); const refreshed = await rollup.refreshItem(d.itemId); assert.equal(refreshed.revision, 2);
  const stale = await rollup.rollUp({ approvals: { [d.itemId]: { approver: 'owner:alice', expectedRevision: 1 } }, continueOnBlocked: true });
  const deltaEntry = stale.entries.find(e => e.itemId === d.itemId); assert.equal(deltaEntry.reason, 'integration_error'); assert.match(deltaEntry.details, /expectedRevision/i); assert.equal((await rollup.queue.getItem(d.itemId)).status, 'proof_ready'); assert.equal((await rollup.queue.getItem(d.itemId)).approval, undefined); assert.equal(existsSync(join(f.repo, 'delta.txt')), false); assert.equal(git(f.repo, ['status', '--porcelain']).out, '');
});
