import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync, readdirSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { IntegrationQueue, IntegrationQueueError } from '../src/integration-queue.ts'
import { acquireRepositoryLock, RepositoryLockError } from '../src/worktree-isolation.ts'

const AUTHOR = { name: 'Queue Test Bot', email: 'queue-bot@example.invalid' }
const FAST_REPO_LOCK = { acquireTimeoutMs: 4000, staleAfterMs: 1500, heartbeatMs: 250, pollMinMs: 10, pollMaxMs: 30 }
const FAST_QUEUE_LOCK = { acquireTimeoutMs: 4000, staleAfterMs: 1500, heartbeatMs: 250, pollMinMs: 10, pollMaxMs: 30 }

function cleanEnvironment(base) {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'; env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_AUTHOR_NAME = base; env.GIT_AUTHOR_EMAIL = 'fixture@example.invalid'; env.GIT_COMMITTER_NAME = base; env.GIT_COMMITTER_EMAIL = 'fixture@example.invalid'
  return env
}
const FIXTURE_ENV = cleanEnvironment('Queue Fixture')
function git(cwd, args, options = {}) {
  return execFileSync('git', args, { cwd, env: FIXTURE_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options }).trim()
}
function tryGit(cwd, args) { try { return { ok: true, out: git(cwd, args) } } catch (error) { return { ok: false, out: String(error.stdout ?? '') + String(error.stderr ?? '') } } }

function makeRepo(t, extra = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-teams-iq-'))
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Queue Fixture'])
  git(repo, ['config', 'user.email', 'fixture@example.invalid'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  writeFileSync(path.join(repo, 'README.md'), '# Fixture\n')
  writeFileSync(path.join(repo, 'src', 'base.txt'), 'base\n')
  git(repo, ['add', '-A']); git(repo, ['commit', '-m', 'initial fixture commit'])
  const initial = git(repo, ['rev-parse', 'HEAD'])
  const state = { root, repo, initial, clock: Date.now(), queue: undefined, engine: undefined, extra }
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* temp best effort */ } })
  return state
}
function makeQueue(state, options = {}) {
  const queue = new IntegrationQueue({
    repositoryRoot: state.repo, author: AUTHOR, now: () => state.clock,
    repositoryLock: FAST_REPO_LOCK, queueLock: FAST_QUEUE_LOCK, ...options,
  })
  state.queue = queue; state.engine = queue.engine
  return queue
}
async function member(queue, memberId, taskId = 'task-' + memberId) { return await queue.engine.provisionWorktree({ memberId, taskId, name: memberId }) }
async function commitFile(queue, record, relativePath, content, message = 'change ' + relativePath) {
  const absolute = path.join(record.path, relativePath)
  mkdirSync(path.dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
  const result = await queue.engine.checkpoint(record.id, { message })
  assert.equal(result.committed, true, 'checkpoint should create a commit')
  return result.headCommit
}
async function expectQueueError(promise, code) {
  let caught
  try { await promise } catch (error) { caught = error }
  assert.ok(caught, 'expected rejection with ' + code)
  assert.ok(caught instanceof IntegrationQueueError, 'expected IntegrationQueueError, got ' + caught?.name + ': ' + caught?.message)
  assert.equal(caught.code, code, caught.message)
  return caught
}
async function expectLockError(promise, code) {
  let caught
  try { await promise } catch (error) { caught = error }
  assert.ok(caught instanceof RepositoryLockError, 'expected RepositoryLockError, got ' + caught?.name + ': ' + caught?.message)
  assert.equal(caught.code, code, caught.message)
  return caught
}

test('captured-base diff, proof checks on a temporary branch, explicit bound approval, clean primary integration and local PR draft', async (t) => {
  const state = makeRepo(t)
  const proofProgram = "const fs=require('fs');const v=fs.readFileSync('src/feature.txt','utf8').trim();if(v!=='alpha')process.exit(3);console.log('proof check secret-free output')"
  const queue = makeQueue(state, { checks: [{ name: 'feature content check', command: process.execPath, args: ['-e', proofProgram] }] })
  const alice = await member(queue, 'alice', 'task-42')
  const head = await commitFile(queue, alice, 'src/feature.txt', 'alpha\n', 'Add alpha feature')
  assert.notEqual(head, state.initial)
  const statusBefore = await queue.engine.getStatus(alice.id)
  assert.equal(statusBefore.clean, true)
  assert.equal(statusBefore.baseCommit, state.initial)

  writeFileSync(path.join(alice.path, 'src', 'scratch.txt'), 'uncommitted\n')
  await expectQueueError(queue.enqueue({ worktreeId: alice.id, title: 'Uncommitted work' }), 'WORKTREE_DIRTY')
  rmSync(path.join(alice.path, 'src', 'scratch.txt'))

  const submitted = await queue.enqueue({ worktreeId: alice.id, title: 'Add alpha feature' })
  assert.equal(submitted.status, 'queued')
  assert.equal(submitted.agentId, 'alice')
  assert.equal(submitted.taskId, 'task-42')
  assert.equal(submitted.baseCommit, state.initial)
  assert.equal(submitted.headCommit, head)
  assert.equal(submitted.revision, 1)
  assert.equal(submitted.sequence, 1)
  assert.equal(submitted.approval, undefined)
  assert.equal(submitted.proof, undefined)
  assert.match(submitted.diffDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(submitted.changedFiles, [{ status: 'A', path: 'src/feature.txt' }])
  await expectQueueError(queue.enqueue({ worktreeId: alice.id, title: 'Duplicate active' }), 'ITEM_ALREADY_EXISTS')

  const diff = await queue.getAgentDiff(submitted.id)
  assert.equal(diff.baseCommit, state.initial)
  assert.equal(diff.headCommit, head)
  assert.equal(diff.digest, submitted.diffDigest)
  assert.match(diff.diff, /diff --git a\/src\/feature\.txt b\/src\/feature\.txt/)
  assert.match(diff.diff, /\+alpha/)
  assert.deepEqual(diff.files, submitted.changedFiles)
  await expectQueueError(queue.integrate(submitted.id, { approvalId: 'apr-' + '0'.repeat(24) }), 'NOT_APPROVED')
  await expectQueueError(queue.approve(submitted.id, { approver: 'captain' }), 'PROOF_NOT_READY')

  const afterFirstProofRun = await queue.processQueue()
  assert.equal(afterFirstProofRun.status, 'blocked')
  assert.equal(afterFirstProofRun.reason, 'AWAITING_EXPLICIT_APPROVAL')
  const proven = await queue.getItem(submitted.id)
  assert.equal(proven.status, 'proof_ready', 'proof must never auto-approve')
  assert.equal(proven.approval, undefined)
  assert.equal(proven.proof.status, 'clean')
  assert.equal(proven.proof.targetCommit, state.initial)
  assert.equal(proven.proof.reviewedHead, head)
  assert.equal(proven.proof.baseCommit, state.initial)
  assert.equal(proven.proof.revision, 1)
  assert.equal(proven.proof.diffDigest, submitted.diffDigest)
  assert.equal(proven.proof.candidateParent, state.initial)
  assert.equal(proven.proof.checks.length, 1)
  assert.equal(proven.proof.checks[0].status, 'passed')
  assert.equal(proven.proof.checks[0].exitCode, 0)
  assert.match(proven.proof.checks[0].output, /proof check secret-free output/)
  // Proof ran in a real temporary worktree that was removed; primary is untouched.
  assert.equal(git(state.repo, ['rev-parse', 'HEAD']), state.initial)
  assert.equal(existsSync(path.join(state.repo, 'src', 'feature.txt')), false)
  assert.equal(git(state.repo, ['status', '--porcelain=v1', '--untracked-files=all']), '')
  assert.equal(tryGit(state.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/agent-teams/integration-proof/probe']).ok, false)
  assert.equal(tryGit(state.repo, ['branch', '--list', 'agent-teams/integration-proof/*']).out, '')
  const worktrees = git(state.repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).map((line) => realpathSync.native(path.resolve(line.slice('worktree '.length))))
  assert.deepEqual(worktrees.sort(), [realpathSync.native(state.repo), realpathSync.native(alice.path)].sort())
  const queueDir = path.join(realpathSync.native(state.repo), '.git', 'agent-teams', 'integration-queue')
  if (existsSync(path.join(queueDir, 'proofs'))) assert.deepEqual(readdirSync(path.join(queueDir, 'proofs')), [])

  await expectQueueError(queue.approve(submitted.id, { approver: 'captain', expectedRevision: 9 }), 'STALE_REVIEW_BINDING')
  await expectQueueError(queue.approve(submitted.id, { approver: 'captain', expectedHead: state.initial }), 'STALE_REVIEW_BINDING')
  await expectQueueError(queue.approve(submitted.id, { approver: 'captain', expectedBase: head }), 'STALE_REVIEW_BINDING')
  await expectQueueError(queue.approve(submitted.id, { approver: 'captain', expectedTargetCommit: head }), 'STALE_REVIEW_BINDING')
  await expectQueueError(queue.approve(submitted.id, { approver: '' }), 'INVALID_REQUEST')
  const approval = await queue.approve(submitted.id, { approver: 'captain', expectedRevision: 1, expectedHead: head, expectedBase: state.initial, expectedTargetCommit: state.initial, note: 'Reviewed proof and diff' })
  assert.match(approval.approvalId, /^apr-[0-9a-f]{24}$/)
  assert.equal(approval.itemId, submitted.id)
  assert.equal(approval.approver, 'captain')
  assert.equal(approval.revision, 1)
  assert.equal(approval.baseCommit, state.initial)
  assert.equal(approval.headCommit, head)
  assert.equal(approval.targetBranch, 'main')
  assert.equal(approval.targetCommit, state.initial)
  assert.equal(approval.diffDigest, submitted.diffDigest)
  assert.equal(approval.candidateCommit, proven.proof.candidateCommit)
  assert.equal(approval.candidateTree, proven.proof.candidateTree)
  assert.equal(approval.note, 'Reviewed proof and diff')
  const wrongApproval = await expectQueueError(queue.integrate(submitted.id, { approvalId: 'apr-' + 'f'.repeat(24) }), 'APPROVAL_MISMATCH')
  assert.equal(wrongApproval.itemId, submitted.id)
  assert.equal(git(state.repo, ['rev-parse', 'HEAD']), state.initial, 'wrong approval token cannot mutate primary')

  const originalFetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error('PR draft must not perform network I/O') }
  let integrated
  let draft
  try {
    integrated = await queue.integrate(submitted.id, { approvalId: approval.approvalId })
    draft = await queue.buildPrDraft(submitted.id)
  } finally { globalThis.fetch = originalFetch }
  assert.equal(integrated.status, 'integrated')
  assert.equal(integrated.approval.consumedAt !== undefined, true)
  assert.equal(integrated.integration.approvalId, approval.approvalId)
  assert.equal(integrated.integration.previousTargetCommit, state.initial)
  assert.equal(integrated.integration.newTargetCommit, approval.candidateCommit)
  assert.equal(git(state.repo, ['rev-parse', 'HEAD']), approval.candidateCommit)
  assert.equal(git(state.repo, ['rev-parse', 'main']), approval.candidateCommit)
  assert.equal(readFileSync(path.join(state.repo, 'src', 'feature.txt'), 'utf8'), 'alpha\n')
  assert.equal(git(state.repo, ['status', '--porcelain=v1', '--untracked-files=all']), '')
  assert.equal(git(state.repo, ['log', '-1', '--format=%s', 'main']), 'Add alpha feature')
  assert.equal(git(state.repo, ['rev-parse', 'HEAD^']), state.initial)
  assert.equal(draft.networkCreated, false)
  assert.equal(draft.baseBranch, 'main')
  assert.equal(draft.headBranch, alice.branch)
  assert.equal(draft.revision, 1)
  assert.match(draft.title, /\[AgentTeams\] Add alpha feature \(alice\)/)
  assert.deepEqual(draft.taskIds, ['task-42'])
  assert.deepEqual(draft.taskLinks, [{ taskId: 'task-42', url: 'agent-teams://task/task-42' }])
  assert.equal(draft.testSummary.status, 'passed')
  assert.deepEqual(draft.testSummary.checks.map((check) => ({ name: check.name, status: check.status, exitCode: check.exitCode })), [{ name: 'feature content check', status: 'passed', exitCode: 0 }])
  assert.match(draft.body, /\[Task task-42\]\(agent-teams:\/\/task\/task-42\)/)
  assert.match(draft.body, /\[PASS\] `feature content check` \(exit 0, \d+ms\)/)
  assert.match(draft.body, /src\/feature\.txt/)
  assert.match(draft.body, new RegExp(submitted.diffDigest))
  assert.match(draft.body, /no remote pull request was created/i)
  assert.equal(draft.body.includes('proof check secret-free output'), false, 'raw check output is not copied into PR markdown')
  await expectQueueError(queue.integrate(submitted.id, { approvalId: approval.approvalId }), 'ITEM_FINAL')
  // A fresh queue instance recovers the durable record and draft from disk.
  const reopened = makeQueue(state)
  assert.equal((await reopened.getItem(submitted.id)).status, 'integrated')
  assert.equal((await reopened.buildPrDraft(submitted.id)).body, draft.body)
})

test('approval expiry is enforced and leaves primary untouched', async (t) => {
  const state = makeRepo(t)
  const queue = makeQueue(state)
  const alice = await member(queue, 'alice')
  await commitFile(queue, alice, 'src/expiry.txt', 'expires\n')
  const item = await queue.enqueue({ worktreeId: alice.id, title: 'Expiring change' })
  await queue.prepareProof(item.id)
  const approval = await queue.approve(item.id, { approver: 'captain', ttlMs: 1000 })
  state.clock += 1001
  await expectQueueError(queue.integrate(item.id, { approvalId: approval.approvalId }), 'APPROVAL_EXPIRED')
  const after = await queue.getItem(item.id)
  assert.equal(after.status, 'proof_ready')
  assert.equal(after.approval, undefined)
  assert.equal(git(state.repo, ['rev-parse', 'HEAD']), state.initial)
  assert.equal(existsSync(path.join(state.repo, 'src', 'expiry.txt')), false)
})

test('ordered queue: later item waits, target movement stales its approval, dirty primary refuses, new agent commit stales approval and refresh increments revision', async (t) => {
  const state = makeRepo(t)
  const queue = makeQueue(state)
  const alice = await member(queue, 'alice', 'task-a')
  const bob = await member(queue, 'bob', 'task-b')
  const carol = await member(queue, 'carol')
  await commitFile(queue, alice, 'src/a.txt', 'from alice\n', 'Alice change A')
  await commitFile(queue, bob, 'src/b.txt', 'from bob\n', 'Bob change B')
  const a = await queue.enqueue({ worktreeId: alice.id, title: 'Alice A' })
  const b = await queue.enqueue({ worktreeId: bob.id, title: 'Bob B' })
  assert.deepEqual([a.sequence, b.sequence], [1, 2])
  const proofA = await queue.prepareProof(a.id)
  const proofB = await queue.prepareProof(b.id)
  assert.equal(proofA.status, 'proof_ready')
  assert.equal(proofB.status, 'proof_ready')
  assert.equal(proofA.proof.targetCommit, state.initial)
  assert.equal(proofB.proof.targetCommit, state.initial)
  const approvalA = await queue.approve(a.id, { approver: 'captain' })
  const approvalB = await queue.approve(b.id, { approver: 'captain' })

  const run1 = await queue.processQueue()
  assert.equal(run1.status, 'blocked')
  assert.equal(run1.pendingItemId, b.id)
  assert.equal(run1.pendingStatus, 'stale')
  assert.equal(run1.reason, 'STALE_APPROVAL_TARGET')
  assert.deepEqual(run1.entries, [{ itemId: a.id, action: 'integrate', status: 'integrated' }])
  assert.equal(git(state.repo, ['rev-parse', 'main']), approvalA.candidateCommit)
  assert.equal(existsSync(path.join(state.repo, 'src', 'b.txt')), false)
  const staleB = await queue.getItem(b.id)
  assert.equal(staleB.status, 'stale')
  assert.equal(staleB.approval, undefined)
  assert.equal(staleB.revision, 1)
  await expectQueueError(queue.integrate(b.id, { approvalId: approvalB.approvalId }), 'NOT_APPROVED')
  assert.equal(git(state.repo, ['rev-parse', 'main']), approvalA.candidateCommit)

  const reproofB = await queue.prepareProof(b.id)
  assert.equal(reproofB.status, 'proof_ready')
  assert.equal(reproofB.proof.targetCommit, approvalA.candidateCommit)
  assert.notEqual(reproofB.proof.candidateCommit, approvalB.candidateCommit)
  assert.equal(reproofB.proof.candidateParent, approvalA.candidateCommit)
  await expectQueueError(queue.integrate(b.id, { approvalId: approvalB.approvalId }), 'NOT_APPROVED')
  const freshApprovalB = await queue.approve(b.id, { approver: 'captain', expectedTargetCommit: approvalA.candidateCommit })
  assert.notEqual(freshApprovalB.approvalId, approvalB.approvalId)

  // A dirty primary (including an untracked file) refuses integration without consuming approval or modifying content.
  writeFileSync(path.join(state.repo, 'src', 'a.txt'), 'local edit in primary\n')
  writeFileSync(path.join(state.repo, 'primary-scratch.txt'), 'do not delete\n')
  const dirtyError = await expectQueueError(queue.integrate(b.id, { approvalId: freshApprovalB.approvalId }), 'PRIMARY_DIRTY')
  assert.equal(dirtyError.itemId, b.id)
  assert.equal(git(state.repo, ['rev-parse', 'main']), approvalA.candidateCommit)
  assert.equal(readFileSync(path.join(state.repo, 'src', 'a.txt'), 'utf8'), 'local edit in primary\n')
  assert.equal(readFileSync(path.join(state.repo, 'primary-scratch.txt'), 'utf8'), 'do not delete\n')
  assert.equal(existsSync(path.join(state.repo, 'src', 'b.txt')), false)
  const stillApproved = await queue.getItem(b.id)
  assert.equal(stillApproved.status, 'approved')
  assert.equal(stillApproved.approval.approvalId, freshApprovalB.approvalId)
  git(state.repo, ['checkout', '--', 'src/a.txt'])
  rmSync(path.join(state.repo, 'primary-scratch.txt'))
  const integratedB = await queue.integrate(b.id, { approvalId: freshApprovalB.approvalId })
  assert.equal(integratedB.status, 'integrated')
  assert.equal(git(state.repo, ['log', '-1', '--format=%s', 'main']), 'Bob change B')
  assert.equal(git(state.repo, ['log', '-2', '--format=%s', 'main']).split('\n')[1], 'Alice change A')
  assert.equal(readFileSync(path.join(state.repo, 'src', 'a.txt'), 'utf8'), 'from alice\n')
  assert.equal(readFileSync(path.join(state.repo, 'src', 'b.txt'), 'utf8'), 'from bob\n')

  // A new commit on the agent branch after approval makes that approval stale.
  await commitFile(queue, carol, 'src/c.txt', 'v1\n', 'Carol C v1')
  const c = await queue.enqueue({ worktreeId: carol.id, title: 'Carol C' })
  const proofC1 = await queue.prepareProof(c.id)
  const approvalC1 = await queue.approve(c.id, { approver: 'captain', expectedRevision: 1, expectedHead: proofC1.headCommit })
  const newHead = await commitFile(queue, carol, 'src/c.txt', 'v2\n', 'Carol C v2')
  const sourceError = await expectQueueError(queue.integrate(c.id, { approvalId: approvalC1.approvalId }), 'STALE_APPROVAL_SOURCE')
  assert.equal(sourceError.itemId, c.id)
  assert.equal(git(state.repo, ['rev-parse', 'main']), integratedB.integration.newTargetCommit)
  const staleC = await queue.getItem(c.id)
  assert.equal(staleC.status, 'stale')
  assert.equal(staleC.approval, undefined)
  assert.equal(staleC.headCommit, proofC1.headCommit, 'old item still records the reviewed head until refresh')
  assert.equal(existsSync(path.join(state.repo, 'src', 'c.txt')), false, 'stale approval must not apply either old or new agent content')
  // The old approvalId cannot be reused even if a fresh proof is prepared without refreshing.
  await expectQueueError(queue.prepareProof(c.id), 'SOURCE_MOVED')
  const refreshed = await queue.refresh(c.id)
  assert.equal(refreshed.revision, 2)
  assert.equal(refreshed.headCommit, newHead)
  assert.equal(refreshed.status, 'queued')
  assert.equal(refreshed.proof, undefined)
  assert.equal(refreshed.approval, undefined)
  assert.notEqual(refreshed.diffDigest, c.diffDigest)
  assert.match((await queue.getAgentDiff(c.id)).diff, /\+v2/)
  const proofC2 = await queue.prepareProof(c.id)
  assert.equal(proofC2.proof.revision, 2)
  assert.equal(proofC2.proof.reviewedHead, newHead)
  await expectQueueError(queue.integrate(c.id, { approvalId: approvalC1.approvalId }), 'NOT_APPROVED')
  await expectQueueError(queue.approve(c.id, { approver: 'captain', expectedRevision: 1 }), 'STALE_REVIEW_BINDING')
  const approvalC2 = await queue.approve(c.id, { approver: 'captain', expectedRevision: 2, expectedHead: newHead })
  const done = await queue.processQueue()
  assert.equal(done.status, 'complete')
  assert.equal(done.entries.length, 1)
  assert.equal(git(state.repo, ['rev-parse', 'main']), approvalC2.candidateCommit)
  assert.equal(readFileSync(path.join(state.repo, 'src', 'c.txt'), 'utf8'), 'v2\n')
  assert.equal((await queue.getItem(c.id)).status, 'integrated')
})

test('conflict detection on proof creates no approval and blocks later approved items until withdrawn', async (t) => {
  const state = makeRepo(t)
  const queue = makeQueue(state)
  writeFileSync(path.join(state.repo, 'shared.txt'), 'base line\n'); git(state.repo, ['add', 'shared.txt']); git(state.repo, ['commit', '-m', 'add shared']); state.initial = git(state.repo, ['rev-parse', 'HEAD'])
  const alice = await member(queue, 'alice')
  const bob = await member(queue, 'bob')
  const dave = await member(queue, 'dave')
  await commitFile(queue, alice, 'shared.txt', 'alice line\n', 'Alice shared edit')
  await commitFile(queue, bob, 'shared.txt', 'bob line\n', 'Bob conflicting edit')
  await commitFile(queue, dave, 'src/d.txt', 'independent\n', 'Dave independent')
  const a = await queue.enqueue({ worktreeId: alice.id, title: 'Alice shared' })
  const b = await queue.enqueue({ worktreeId: bob.id, title: 'Bob conflicting' })
  const d = await queue.enqueue({ worktreeId: dave.id, title: 'Dave independent' })
  await queue.prepareProof(a.id); await queue.approve(a.id, { approver: 'captain' })
  const first = await queue.processQueue()
  assert.equal(first.status, 'blocked')
  assert.equal(first.pendingItemId, b.id)
  assert.equal(first.entries.length, 1)
  const aliceHead = git(state.repo, ['rev-parse', 'main'])
  assert.notEqual(aliceHead, state.initial)
  assert.equal(readFileSync(path.join(state.repo, 'shared.txt'), 'utf8'), 'alice line\n')

  const conflict = await queue.prepareProof(b.id)
  assert.equal(conflict.status, 'conflicted')
  assert.equal(conflict.proof.status, 'conflict')
  assert.deepEqual(conflict.proof.conflicts, ['shared.txt'])
  assert.equal(conflict.proof.candidateCommit, undefined)
  assert.equal(conflict.approval, undefined)
  await expectQueueError(queue.approve(b.id, { approver: 'captain' }), 'PROOF_NOT_READY')
  assert.equal(git(state.repo, ['rev-parse', 'main']), aliceHead)
  assert.equal(readFileSync(path.join(state.repo, 'shared.txt'), 'utf8'), 'alice line\n')
  assert.equal(git(state.repo, ['status', '--porcelain=v1', '--untracked-files=all']), '')
  assert.equal(git(state.repo, ['branch', '--list', 'agent-teams/integration-proof/*']), '')
  const worktrees = git(state.repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).map((line) => realpathSync.native(path.resolve(line.slice('worktree '.length))))
  assert.deepEqual(worktrees.sort(), [realpathSync.native(state.repo), realpathSync.native(alice.path), realpathSync.native(bob.path), realpathSync.native(dave.path)].sort())
  const draftConflict = await queue.buildPrDraft(b.id)
  assert.equal(draftConflict.testSummary.status, 'not_run')
  assert.match(draftConflict.body, /conflicts/i)
  assert.match(draftConflict.body, /shared\.txt/)

  // Dave is independent and approved, but Bob's earlier conflicted item is a FIFO barrier.
  const proofD = await queue.prepareProof(d.id)
  assert.equal(proofD.status, 'proof_ready')
  assert.equal(proofD.proof.targetCommit, aliceHead)
  const approvalD = await queue.approve(d.id, { approver: 'captain' })
  const blocked = await queue.processQueue()
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.pendingItemId, b.id)
  assert.equal(blocked.pendingStatus, 'conflicted')
  assert.deepEqual(blocked.entries, [])
  assert.equal(git(state.repo, ['rev-parse', 'main']), aliceHead, 'later item must not jump the conflicted head of the FIFO')
  assert.equal(existsSync(path.join(state.repo, 'src', 'd.txt')), false)
  assert.equal((await queue.getItem(d.id)).status, 'approved')

  const withdrawn = await queue.withdraw(b.id)
  assert.equal(withdrawn.status, 'withdrawn')
  const after = await queue.processQueue()
  assert.equal(after.status, 'complete')
  assert.deepEqual(after.entries, [{ itemId: d.id, action: 'integrate', status: 'integrated' }])
  assert.equal(git(state.repo, ['rev-parse', 'main']), approvalD.candidateCommit)
  assert.equal(readFileSync(path.join(state.repo, 'src', 'd.txt'), 'utf8'), 'independent\n')
  assert.equal(readFileSync(path.join(state.repo, 'shared.txt'), 'utf8'), 'alice line\n')
})

test('failed update and post-update failure roll back primary, invalidate approval, release locks and allow a new reviewed attempt', async (t) => {
  const state = makeRepo(t)
  let beforeFails = true
  let afterFails = false
  const queue = makeQueue(state, { faultHooks: { beforePrimaryUpdate: () => { if (beforeFails) throw new Error('simulated pre-update failure') }, afterPrimaryUpdate: () => { if (afterFails) throw new Error('simulated post-update failure') } } })
  const alice = await member(queue, 'alice')
  await commitFile(queue, alice, 'src/rollback.txt', 'rollback payload\n', 'Rollback candidate')
  const item = await queue.enqueue({ worktreeId: alice.id, title: 'Rollback candidate' })
  const lockFile = path.join(realpathSync.native(state.repo), '.git', 'agent-teams', 'repository.lock')
  const assertNoLockHeld = async () => { const handle = await acquireRepositoryLock(lockFile, { acquireTimeoutMs: 150, staleAfterMs: 1500, heartbeatMs: 250 }); await handle.release() }

  await queue.prepareProof(item.id)
  const approval1 = await queue.approve(item.id, { approver: 'captain' })
  await expectQueueError(queue.integrate(item.id, { approvalId: approval1.approvalId }), 'INTEGRATION_FAILED')
  let failed = await queue.getItem(item.id)
  assert.equal(failed.status, 'integration_failed')
  assert.equal(failed.approval, undefined)
  assert.match(failed.lastError, /pre-update/)
  assert.equal(git(state.repo, ['rev-parse', 'HEAD']), state.initial)
  assert.equal(git(state.repo, ['status', '--porcelain=v1', '--untracked-files=all']), '')
  assert.equal(existsSync(path.join(state.repo, 'src', 'rollback.txt')), false)
  await expectQueueError(queue.integrate(item.id, { approvalId: approval1.approvalId }), 'NOT_APPROVED')
  await assertNoLockHeld()

  beforeFails = false; afterFails = true
  const refreshed = await queue.refresh(item.id)
  assert.equal(refreshed.revision, 2)
  await queue.prepareProof(item.id)
  const approval2 = await queue.approve(item.id, { approver: 'captain', expectedRevision: 2 })
  const rollbackError = await expectQueueError(queue.integrate(item.id, { approvalId: approval2.approvalId }), 'INTEGRATION_FAILED_ROLLED_BACK')
  assert.equal(rollbackError.details.rolledBack, true)
  assert.equal(rollbackError.details.previousHead, state.initial)
  failed = await queue.getItem(item.id)
  assert.equal(failed.status, 'integration_failed')
  assert.equal(failed.approval, undefined)
  assert.match(failed.lastError, /rollback restored/i)
  assert.equal(git(state.repo, ['rev-parse', 'HEAD']), state.initial)
  assert.equal(git(state.repo, ['rev-parse', 'main']), state.initial)
  assert.equal(git(state.repo, ['status', '--porcelain=v1', '--untracked-files=all']), '')
  assert.equal(existsSync(path.join(state.repo, 'src', 'rollback.txt')), false)
  assert.equal(readFileSync(path.join(state.repo, 'README.md'), 'utf8'), '# Fixture\n')
  await assertNoLockHeld()
  const queueLockFile = path.join(realpathSync.native(state.repo), '.git', 'agent-teams', 'integration-queue', 'queue.lock')
  const queueLock = await acquireRepositoryLock(queueLockFile, { acquireTimeoutMs: 150, staleAfterMs: 1500, heartbeatMs: 250 }); await queueLock.release()

  afterFails = false
  const refreshed2 = await queue.refresh(item.id)
  assert.equal(refreshed2.revision, 3)
  assert.equal((await queue.prepareProof(item.id)).status, 'proof_ready')
  const approval3 = await queue.approve(item.id, { approver: 'captain', expectedRevision: 3 })
  const done = await queue.processQueue()
  assert.equal(done.status, 'complete')
  assert.equal(git(state.repo, ['rev-parse', 'main']), approval3.candidateCommit)
  assert.equal(readFileSync(path.join(state.repo, 'src', 'rollback.txt'), 'utf8'), 'rollback payload\n')
  assert.equal((await queue.getItem(item.id)).status, 'integrated')
  await assertNoLockHeld()
})

const holderSource = [
  "import { acquireRepositoryLock } from " + JSON.stringify(pathToFileURL(path.resolve('src/worktree-isolation.ts')).href),
  "const lockFile = process.argv[2]",
  "const staleAfterMs = Number(process.argv[3])",
  "try {",
  "  const handle = await acquireRepositoryLock(lockFile, { acquireTimeoutMs: 5000, staleAfterMs, heartbeatMs: Math.max(20, Math.floor(staleAfterMs / 4)), pollMinMs: 10, pollMaxMs: 30, owner: { purpose: 'separate-process-holder' } })",
  "  process.stdout.write('ACQUIRED ' + JSON.stringify(handle.owner) + '\\n')",
  "  process.stdin.resume()",
  "  process.stdin.on('end', async () => { await handle.release(); process.stdout.write('RELEASED\\n'); process.exit(0) })",
  "} catch (error) { process.stdout.write('ERROR ' + error.code + ' ' + error.message + '\\n'); process.exit(2) }",
].join('\n')
function spawnHolder(root, lockFile, staleAfterMs) {
  const script = path.join(root, 'lock-holder.mjs')
  writeFileSync(script, holderSource)
  const child = spawn(process.execPath, [script, lockFile, String(staleAfterMs)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stdout = ''; let stderr = ''
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const acquired = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child lock holder did not acquire: ' + stdout + ' ' + stderr)), 8000)
    child.stdout.on('data', (chunk) => { stdout += chunk; const line = stdout.split('\n')[0]; if (line.startsWith('ACQUIRED ')) { clearTimeout(timer); resolve(JSON.parse(line.slice('ACQUIRED '.length))) } else if (line.startsWith('ERROR ')) { clearTimeout(timer); reject(new Error(line)) } })
    child.once('exit', (code) => { if (!stdout.includes('ACQUIRED ')) { clearTimeout(timer); reject(new Error('child exited ' + code + ' before acquire: ' + stdout + ' ' + stderr)) } })
  })
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  return { child, acquired, exited, output: () => stdout + stderr }
}

test('separate-process lock contention, live heartbeat, crash stale recovery and engine mutation exclusion', async (t) => {
  const state = makeRepo(t)
  const shortRepoLock = { acquireTimeoutMs: 260, staleAfterMs: 350, heartbeatMs: 80, pollMinMs: 10, pollMaxMs: 25 }
  const queue = makeQueue(state, { repositoryLock: shortRepoLock })
  await queue.initialize()
  const paths = await queue.engine.getPaths()
  const lockFile = path.join(paths.stateDir, 'repository.lock')
  const live = spawnHolder(state.root, lockFile, 350)
  let exitedLive = false
  t.after(() => { try { if (!exitedLive) live.child.kill('SIGKILL') } catch { /* already gone */ } })
  const owner = await live.acquired
  assert.equal(owner.pid, live.child.pid)
  assert.equal(owner.purpose, 'separate-process-holder')
  assert.match(owner.token, /^[0-9a-f]{32}$/)
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, live.child.pid)
  // Keep the child alive beyond staleAfterMs so its heartbeat (not luck) protects the lock.
  await new Promise((resolve) => setTimeout(resolve, 450))
  const contender = await expectLockError(acquireRepositoryLock(lockFile, { acquireTimeoutMs: 120, staleAfterMs: 350, heartbeatMs: 80, pollMinMs: 10, pollMaxMs: 25 }), 'REPOSITORY_LOCK_TIMEOUT')
  assert.equal(contender.owner.pid, live.child.pid)
  assert.equal(contender.owner.purpose, 'separate-process-holder')
  assert.equal(existsSync(lockFile), true, 'live owner must not be displaced by a contender')
  // Every engine Git mutation path acquires this same file before touching Git administration.
  await expectLockError(queue.engine.provisionWorktree({ memberId: 'blocked-by-peer', taskId: 'task-x', name: 'Blocked' }), 'REPOSITORY_LOCK_TIMEOUT')
  assert.equal((await queue.engine.listWorktrees()).length, 0, 'blocked provision must not create a record')
  live.child.stdin.end()
  const liveExit = await live.exited; exitedLive = true
  assert.equal(liveExit.code, 0, live.output())
  assert.equal(existsSync(lockFile), false)
  const alice = await member(queue, 'alice')
  assert.equal((await queue.engine.getStatus(alice.id)).clean, true)
  assert.equal(existsSync(lockFile), false, 'normal operations release the lock file')

  // Abrupt death leaves a real lock file. A separate process recovers it only after staleAfterMs.
  const crash = spawnHolder(state.root, lockFile, 300)
  t.after(() => { try { crash.child.kill('SIGKILL') } catch { /* already gone */ } })
  const crashOwner = await crash.acquired
  crash.child.kill('SIGKILL')
  await crash.exited
  assert.equal(existsSync(lockFile), true, 'SIGKILL leaves the lock file for stale recovery')
  const crashedRaw = readFileSync(lockFile, 'utf8')
  const crashedLock = JSON.parse(crashedRaw)
  assert.equal(crashedLock.pid, crashOwner.pid)
  assert.equal(crashedLock.token, crashOwner.token)
  // The real child may have died up to a heartbeat after its last renewal, and a loaded host can deschedule this process before or during the contender. Pin the crashed lock's mtime just ahead of real time, with a forward guard longer than the whole 260 ms contention timeout, immediately before the contender. That makes freshness independent of scheduler delay while production still applies its real 350 ms staleAfterMs threshold. This is test setup on the real crashed lock file, not an owner heartbeat: its bytes and dead PID/token stay untouched.
  const freshnessGuardMs = 60_000
  const freshAt = new Date(Date.now() + freshnessGuardMs)
  utimesSync(lockFile, freshAt, freshAt)
  assert.equal(readFileSync(lockFile, 'utf8'), crashedRaw, 'freshness setup must not rewrite the crashed owner lock')
  // An immediate contender must fail closed, not steal a lock that is not yet stale.
  const immediate = await expectLockError(queue.engine.provisionWorktree({ memberId: 'too-early', taskId: 'task-y', name: 'Too Early' }), 'REPOSITORY_LOCK_TIMEOUT')
  assert.equal(immediate.owner?.pid, crashOwner.pid, 'timeout must report the crashed owner PID')
  assert.equal(immediate.owner?.token, crashOwner.token, 'timeout must report the crashed owner token')
  assert.equal(immediate.owner?.purpose, 'separate-process-holder')
  assert.equal(existsSync(lockFile), true, 'a timed-out contender must leave the crashed owner lock in place')
  assert.equal(readFileSync(lockFile, 'utf8'), crashedRaw, 'a timed-out contender must not rewrite or replace the crashed owner lock')
  assert.ok(Date.now() - statSync(lockFile).mtimeMs < shortRepoLock.staleAfterMs, 'the immediate contender must have timed out while the crashed lock was still fresh')
  const recordsAfterTimeout = await queue.engine.listWorktrees()
  assert.deepEqual(recordsAfterTimeout.map((record) => record.memberId), ['alice'], 'a timed-out provision must not create a worktree record')
  // Now move the real crashed lock's mtime across the stale threshold explicitly, instead of sleeping for a wall-clock race. The next engine contender must recover that same dead owner and complete its own provision.
  const staleAt = new Date(Date.now() - shortRepoLock.staleAfterMs - 100)
  utimesSync(lockFile, staleAt, staleAt)
  assert.equal(readFileSync(lockFile, 'utf8'), crashedRaw, 'aging setup must not rewrite the crashed owner lock')
  assert.ok(Date.now() - statSync(lockFile).mtimeMs >= shortRepoLock.staleAfterMs, 'the crashed lock must be past staleAfterMs before recovery is attempted')
  const bob = await queue.engine.provisionWorktree({ memberId: 'bob', taskId: 'task-bob', name: 'Bob' })
  assert.equal(bob.state, 'ready')
  assert.equal((await queue.engine.getStatus(bob.id)).clean, true)
  assert.equal(existsSync(lockFile), false, 'stale lock removed and new owner released cleanly')
  const leftovers = readdirSync(paths.stateDir).filter((name) => name.includes('.stale-'))
  assert.deepEqual(leftovers, [])
})

test('lock option validation and queue configuration fail closed', async (t) => {
  const state = makeRepo(t)
  assert.throws(() => new IntegrationQueue({ repositoryRoot: state.repo, targetBranch: '../bad' }), (error) => error instanceof IntegrationQueueError && error.code === 'INVALID_CONFIG')
  assert.throws(() => new IntegrationQueue({ repositoryRoot: state.repo, checks: [{ name: 'bad\nname', command: process.execPath }] }), (error) => error instanceof IntegrationQueueError && error.code === 'INVALID_CONFIG')
  assert.throws(() => new IntegrationQueue({ repositoryRoot: state.repo, checks: [{ name: 'ok', command: '' }] }), (error) => error instanceof IntegrationQueueError && error.code === 'INVALID_CONFIG')
  await assert.rejects(acquireRepositoryLock('relative.lock', {}), (error) => error instanceof RepositoryLockError && error.code === 'REPOSITORY_LOCK_IO')
  const queue = makeQueue(state)
  await queue.initialize()
  const paths = await queue.engine.getPaths()
  const lockFile = path.join(paths.stateDir, 'repository.lock')
  const handle = await acquireRepositoryLock(lockFile, { acquireTimeoutMs: 100, staleAfterMs: 1000, heartbeatMs: 100, owner: { purpose: 'unit-owner', taskId: 'task-lock' } })
  const raw = JSON.parse(readFileSync(lockFile, 'utf8'))
  assert.equal(raw.token, handle.token)
  assert.equal(raw.pid, process.pid)
  assert.equal(raw.purpose, 'unit-owner')
  assert.equal(raw.taskId, 'task-lock')
  assert.equal(raw.hostname, (await import('node:os')).hostname())
  assert.match(raw.createdAt, /^\d{4}-\d{2}-\d{2}T/)
  await expectLockError(acquireRepositoryLock(lockFile, { acquireTimeoutMs: 80, staleAfterMs: 1000, heartbeatMs: 100 }), 'REPOSITORY_LOCK_TIMEOUT')
  await handle.release()
  await handle.release() // idempotent for the same handle
  assert.equal(existsSync(lockFile), false)
})
