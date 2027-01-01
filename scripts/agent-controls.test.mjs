import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamDir, readTeam, readMailbox, readUnreadMailbox, acknowledgeMailbox, writeTeam, initialRunningRuntimeControl, PROCESS_RUNTIME_OWNER_ID, appendMailbox, createMessage } from '../lib/state.js'
import { sendDirectTeamMessage } from '../lib/runtime-control.js'
import { RuntimeControlError } from '../lib/control-error.js'
import { MAX_CONTROL_RECEIPTS, normalizeControlRequestId, recordControlReceipt } from '../lib/control-receipts.js'
import { buildAgentControlSnapshot, stopTeamMember, retryTeamTask, retryTeamMember, taskRetryDisabledReasons } from '../lib/agent-controls.js'
import { installTeamScheduler } from '../lib/scheduler.js'

async function world(t, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-controls-'))
  const stateRoot = join(workspace, '.agent-teams')
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const now = Date.now()
  const session = (id) => ({ id, header: { cwd: workspace, seedLength: 0 }, events: [], append() {}, requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }) })
  const cancels = [], steers = [], followups = [], dispatches = [], drained = []
  const captain = { id: 'captain-1', status: 'running', options: { provider: 'deepseek-official', model: 'deepseek-chat' }, session: session('captain-1'), steer(message) { steers.push(message) }, cancel() {} }
  const makeMember = (id, status = 'running') => { const a = { id, status, options: { provider: 'deepseek-official', model: 'deepseek-chat' }, session: session(id), cancel(cause, opts) { cancels.push({ id, cause, opts }); this.status = 'idle' }, steer() {}, whenIdle: async () => {} }; return a }
  const alice = makeMember(options.aliceId ?? 'child-a', options.aliceStatus ?? 'running')
  const bob = makeMember('child-b', options.bobStatus ?? 'idle')
  const agents = new Map([[captain.id, captain], [alice.id, alice], [bob.id, bob]])
  const listeners = new Map()
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} }, agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    effect(cb) { return cb() }, on(name, cb) { listeners.set(name, cb); return () => listeners.delete(name) },
    subagents: { followup: async (...args) => { followups.push(args); return 'notice-id' }, drainChildren: async (parent, ids) => { drained.push(...ids) }, rootOf: null },
  }
  const control = { ...initialRunningRuntimeControl(now), ...(options.control ?? {}) }
  const team = {
    id: 'alpha', name: 'Alpha', captainSessionId: captain.id, createdAt: now, phase: 'running', taskSeq: 9, runtimeControl: control,
    members: [
      { id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: options.aliceState ?? 'working' },
      { id: 'child-b', name: 'bob', role: 'frontend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: options.bobState ?? 'idle' },
      ...(options.members ?? []),
    ],
    tasks: [
      { id: 't1', subject: 'API', status: options.t1status ?? 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: options.t1status === 'failed' || options.t1status === 'cancelled' ? undefined : 'att-a1', createdAt: now, updatedAt: now, ...(options.t1 ?? {}) },
      { id: 't2', subject: 'UI', status: options.t2status ?? 'completed', assignee: 'bob', dependencies: [], attempt: 1, createdAt: now, updatedAt: now, ...(options.t2 ?? {}) },
      { id: 't3', subject: 'Integration', status: options.t3status ?? 'pending', assignee: 'alice', dependencies: ['t1'], createdAt: now, updatedAt: now, ...(options.t3 ?? {}) },
      ...(options.tasks ?? []),
    ],
    ...(options.team ?? {}),
  }
  // A clean normalized clone through the real persistent store.
  await createTeamDir(stateRoot, team)
  const scheduler = installTeamScheduler(ctx, { stateDir: '.agent-teams', async dispatch(cap, teamId, memberName, text, signal, mode, attemptId) { dispatches.push({ teamId, memberName, text, mode, attemptId }); agents.get(memberName === 'alice' ? alice.id : bob.id).status = 'running'; return true } })
  const state = () => readTeam(stateRoot, 'alpha')
  return { workspace, stateRoot, ctx, captain, alice, bob, agents, cancels, steers, followups, dispatches, drained, scheduler, state, teamId: 'alpha' }
}

test('request ids normalize and receipts are bounded, newest first', () => {
  assert.equal(normalizeControlRequestId(undefined), undefined)
  assert.equal(normalizeControlRequestId('req_1:A-2'), 'req_1:A-2')
  for (const bad of ['', ' ', 'bad id', '../x', 'x'.repeat(129), 3]) assert.throws(() => normalizeControlRequestId(bad), (e) => e instanceof RuntimeControlError && e.status === 400 && e.code === 'invalid_request_id')
  const team = { controlReceipts: [] }
  for (let i = 0; i < 125; i++) recordControlReceipt(team, 'message', 'r' + i, 'fp' + i, { ok: true, i })
  assert.equal(team.controlReceipts.length, MAX_CONTROL_RECEIPTS)
  assert.equal(team.controlReceipts[0].requestId, 'r25')
  assert.equal(team.controlReceipts[99].requestId, 'r124')
})

test('direct message is idempotent per requestId, detects payload conflicts, and never redelivers a replay', async (t) => {
  const w = await world(t)
  const send = (input) => sendDirectTeamMessage({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', captain: w.captain, dispatchMember: async (...args) => { w.dispatches.push({ direct: true, args }); return true }, ...input })
  const first = await send({ to: 'alice', content: '  Focus on t1 only.  ', requestId: 'dm-1' })
  assert.deepEqual([first.ok, first.replayed, first.requestId, first.delivered, first.selectiveWake], [true, undefined, 'dm-1', true, false])
  assert.equal(w.dispatches.length, 1)
  const replay = await send({ to: 'alice', content: 'Focus on t1 only.', requestId: 'dm-1' })
  assert.equal(replay.replayed, true)
  assert.equal(replay.messageId, first.messageId)
  assert.equal(w.dispatches.length, 1)
  let team = await w.state()
  assert.equal(team.controlReceipts.length, 1)
  assert.equal(team.controlReceipts[0].action, 'message')
  assert.equal((await readMailbox(w.stateRoot, 'alpha', 'alice')).length, 1)
  await assert.rejects(send({ to: 'bob', content: 'Focus on t1 only.', requestId: 'dm-1' }), (e) => e instanceof RuntimeControlError && e.status === 409 && e.code === 'idempotency_conflict')
  await assert.rejects(send({ to: 'alice', content: 'x', requestId: 'bad request' }), (e) => e.code === 'invalid_request_id')
  assert.equal(w.dispatches.length, 1, 'conflict and invalid ids do not dispatch')
  // A new id is a new logical message.
  const second = await send({ to: 'alice', content: 'Second instruction', requestId: 'dm-2' })
  assert.notEqual(second.messageId, first.messageId)
  assert.equal((await w.state()).controlReceipts.length, 2)
})

test('controls snapshot reports effective per-agent eligibility and message delivery state without mutating', async (t) => {
  const w = await world(t, { t1status: 'failed', t2status: 'completed', control: { status: 'paused', revision: 4 } })
  const failed = await w.state()
  await appendMailbox(w.stateRoot, 'alpha', 'alice', { ...createMessage('user', 'alice', 'queued'), id: 'm1', ts: 1 })
  await appendMailbox(w.stateRoot, 'alpha', 'bob', { ...createMessage('user', 'bob', 'delivered'), id: 'm2', ts: 2, deliveredAt: 5 })
  await appendMailbox(w.stateRoot, 'alpha', 'bob', { ...createMessage('user', 'bob', 'read'), id: 'm3', ts: 3, readAt: 5 })
  await appendMailbox(w.stateRoot, 'alpha', 'bob', { ...createMessage('user', 'bob', 'discarded'), id: 'm4', ts: 4, discardedAt: 5 })
  await appendMailbox(w.stateRoot, 'alpha', 'bob', { ...createMessage('user', 'bob', 'stale'), id: 'm5', ts: 5, taskId: 't1', attemptId: 'old-attempt' })
  const snap = await buildAgentControlSnapshot({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', messageLimit: 4 })
  assert.equal(snap.ok, true)
  assert.deepEqual([snap.teamId, snap.teamName, snap.phase, snap.runtime.status, snap.runtime.revision], ['alpha', 'Alpha', 'running', 'paused', 4])
  assert.equal(snap.totalMessages, 5)
  assert.equal(snap.messages.length, 4)
  assert.equal(snap.truncatedMessages, true)
  assert.deepEqual(snap.messages.map(m => m.deliveryState).sort(), ['delivered', 'discarded', 'invalidated', 'read'])
  const alice = snap.members.find(m => m.memberName === 'alice')
  assert.equal(alice.liveStatus, 'running')
  assert.equal(alice.currentTaskId, undefined, 'failed task is not reported as executing')
  assert.equal(alice.stop.eligible, true)
  assert.equal(alice.retry.eligible, false, 'paused runtime blocks retry')
  assert.ok(alice.retry.disabledReasons.some(r => r.code === 'team_not_running'))
  const t1 = snap.tasks.find(x => x.taskId === 't1')
  assert.equal(t1.eligible, false)
  assert.ok(t1.disabledReasons.some(r => r.code === 'team_not_running'))
  const t2 = snap.tasks.find(x => x.taskId === 't2')
  assert.ok(t2.disabledReasons.some(r => r.code === 'task_completed'))
  assert.ok(t2.disabledReasons.some(r => r.code === 'dependencies_unsatisfied') === false)
  assert.deepEqual(await w.state(), failed, 'read never persists receipts/state changes')
  await assert.rejects(buildAgentControlSnapshot({ stateRoot: w.stateRoot, teamId: 'missing' }), (e) => e.status === 404 && e.code === 'team_not_found')
})
test('stop member revokes only its unfinished work, cancels a live turn, discards stale guidance, notifies once, and replays idempotently', async (t) => {
  const w = await world(t)
  await appendMailbox(w.stateRoot, 'alpha', 'alice', { ...createMessage('user', 'alice', 'stale unread steering'), id: 'stale-1', ts: 10 })
  await appendMailbox(w.stateRoot, 'alpha', 'bob', { ...createMessage('user', 'bob', 'bob keeps this'), id: 'keep-1', ts: 11 })
  const result = await stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', reason: '  wrong direction  ', requestId: 'stop-1' })
  assert.deepEqual([result.ok, result.replayed, result.requestId, result.cancelledCount, result.interrupted, result.notified], [true, false, 'stop-1', 2, true, true])
  assert.deepEqual(result.cancelledTasks.map(x => [x.taskId, x.previousStatus, x.previousAttempt, x.previousAttemptId]), [['t1', 'in_progress', 1, 'att-a1'], ['t3', 'pending', 0, undefined]])
  assert.deepEqual(result.discardedMessageIds, ['stale-1'])
  assert.equal(w.cancels.length, 1)
  assert.deepEqual(w.cancels[0].cause, { kind: 'user' })
  assert.equal(w.cancels[0].opts.keepInbox, true)
  assert.deepEqual(w.drained, ['child-a'], 'only the selected member branch is drained')
  assert.equal(w.followups.length, 1, 'one host-authored continuation notice')
  assert.ok(JSON.stringify(w.followups[0]).includes('Do not continue cancelled tasks'))
  let team = await w.state()
  const alice = team.members.find(m => m.name === 'alice')
  assert.equal(alice.status, 'idle')
  assert.equal(alice.stopping, undefined)
  for (const id of ['t1', 't3']) {
    const task = team.tasks.find(x => x.id === id)
    assert.equal(task.status, 'cancelled')
    assert.equal(task.attemptId, undefined)
    assert.equal(task.attempt ?? 0, id === 't1' ? 1 : 0)
    assert.equal(task.output, 'wrong direction')
  }
  assert.equal(team.tasks.find(x => x.id === 't2').status, 'completed')
  const bobMail = await readMailbox(w.stateRoot, 'alpha', 'bob')
  assert.equal(bobMail.length, 1)
  assert.equal(bobMail[0].discardedAt, undefined)
  const aliceMail = await readMailbox(w.stateRoot, 'alpha', 'alice')
  assert.equal(aliceMail.length, 1)
  assert.ok(aliceMail[0].discardedAt > 0)
  const replay = await stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', reason: 'wrong direction', requestId: 'stop-1' })
  assert.equal(replay.replayed, true)
  assert.deepEqual(replay.cancelledTasks, result.cancelledTasks)
  assert.equal(w.cancels.length, 1, 'replay must not cancel again')
  assert.equal(w.followups.length, 1, 'replay must not notify again')
  await assert.rejects(stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', reason: 'another reason', requestId: 'stop-1' }), (e) => e instanceof RuntimeControlError && e.status === 409 && e.code === 'idempotency_conflict')
  await assert.rejects(stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'captain', requestId: 'stop-bad' }), (e) => e.status === 400 && e.code === 'invalid_member')
  await assert.rejects(stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'nobody' }), (e) => e.status === 404 && e.code === 'member_not_found')
  const snap = await buildAgentControlSnapshot({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha' })
  assert.equal(snap.members.find(m => m.memberName === 'alice').stop.eligible, false)
  assert.ok(snap.messages.find(m => m.id === 'stale-1').deliveryState === 'discarded')
})

test('stop of a partially-resumed member preserves other admitted teammates and bumps runtime revision', async (t) => {
  const now = Date.now()
  const w = await world(t, { bobStatus: 'running', bobState: 'working', control: { status: 'partial', revision: 3, epoch: 2, activeMemberNames: ['alice', 'bob'], resume: { requestId: 'resume-2', epoch: 2, createdAt: now, eligibleMemberNames: ['alice', 'bob'], startedMemberNames: ['alice', 'bob'] } }, tasks: [{ id: 't4', subject: 'Bob work', status: 'in_progress', assignee: 'bob', dependencies: [], attempt: 1, attemptId: 'att-b1', createdAt: now, updatedAt: now }] })
  const result = await stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', requestId: 'partial-stop' })
  assert.equal(result.runtime.status, 'partial')
  assert.equal(result.runtime.revision, 4)
  assert.equal(result.runtime.epoch, 2)
  const team = await w.state()
  assert.deepEqual(team.runtimeControl.activeMemberNames, ['bob'])
  assert.deepEqual(team.runtimeControl.resume.startedMemberNames, ['bob'])
  assert.equal(team.tasks.find(x => x.id === 't4').status, 'in_progress', 'other teammate keeps running')
  assert.equal(team.tasks.find(x => x.id === 't4').attemptId, 'att-b1')
  assert.equal(w.cancels.length, 1)
  assert.equal(w.cancels[0].id, 'child-a')
  const snap = await buildAgentControlSnapshot({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha' })
  assert.deepEqual(snap.runtime.activeMemberNames, ['bob'])
  assert.equal(snap.members.find(m => m.memberName === 'bob').currentTaskId, 't4')
  assert.equal(snap.members.find(m => m.memberName === 'bob').liveStatus, 'running')
})

test('failed interruption keeps the stop fence and retry of the same request only finishes notification', async (t) => {
  const w = await world(t)
  const originalDrain = w.ctx.subagents.drainChildren
  w.ctx.subagents.drainChildren = async () => { throw new Error('drain boom') }
  let failure
  try { await stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', requestId: 'stop-recover' }) } catch (e) { failure = e }
  assert.ok(failure instanceof RuntimeControlError)
  assert.equal(failure.status, 409)
  assert.equal(failure.code, 'interrupt_failed')
  assert.deepEqual(failure.details.cancelledTasks.map(x => x.taskId), ['t1', 't3'])
  let team = await w.state()
  assert.equal(team.members.find(m => m.name === 'alice').stopping, true)
  assert.equal(team.tasks.find(x => x.id === 't1').status, 'cancelled')
  assert.equal((team.controlReceipts ?? []).filter(r => r.requestId === 'stop-recover').length, 0)
  await assert.rejects(retryTeamMember({ ctx: w.ctx, scheduler: w.scheduler, stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', memberName: 'alice' }), (e) => e.status === 409 && e.code === 'member_stopping')
  w.ctx.subagents.drainChildren = originalDrain
  const recovered = await stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', requestId: 'stop-recover' })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.cancelledCount, 0, 'already-cancelled work is not reported again')
  assert.equal(recovered.notified, true)
  assert.equal(w.followups.length, 1)
  team = await w.state()
  assert.equal(team.members.find(m => m.name === 'alice').stopping, undefined)
  assert.equal((team.controlReceipts ?? []).filter(r => r.requestId === 'stop-recover').length, 1)
  const replay = await stopTeamMember({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha', memberName: 'alice', requestId: 'stop-recover' })
  assert.equal(replay.replayed, true)
  assert.equal(w.followups.length, 1)
})
test('retry task starts a fresh attempt through the scheduler, clears prior-attempt evidence, and replays without a second kick', async (t) => {
  const w = await world(t, { aliceStatus: 'idle', aliceState: 'idle', t1status: 'failed', t1: { output: 'bad patch', verdict: 'reject', findings: [{ id: 'f1', severity: 'high', problem: 'wrong', requiredFix: 'redo' }], changedPaths: ['src/old.ts'], acceptanceResults: [{ criterion: 'builds', status: 'failed' }], commandsRun: [{ command: 'npm test', status: 'failed', exitCode: 1 }], reviewedAttempt: 1, retryCount: 2, retryReason: 'old', retryCode: 'old_code', retryAfter: Date.now() + 60000, handoffFromMemberId: 'bob' } })
  const input = { ctx: w.ctx, scheduler: w.scheduler, stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', taskId: 't1', reason: 'fresh start', requestId: 'retry-1' }
  const result = await retryTeamTask(input)
  assert.equal(result.ok, true)
  assert.equal(result.replayed, false)
  assert.equal(result.requestId, 'retry-1')
  assert.equal(result.task.taskId, 't1')
  assert.equal(result.task.previousStatus, 'failed')
  assert.equal(result.task.previousAttempt, 1)
  assert.equal(result.task.previousAttemptId, undefined)
  assert.equal(result.task.status, 'claimed')
  assert.equal(result.task.assignee, 'alice')
  assert.equal(result.task.attempt, 2)
  assert.ok(result.task.attemptId && result.task.attemptId !== 'att-a1')
  assert.equal(result.task.started, true)
  assert.equal(w.dispatches.length, 1)
  assert.equal(w.dispatches[0].memberName, 'alice')
  assert.equal(w.dispatches[0].mode, 'queue')
  assert.equal(w.dispatches[0].attemptId, result.task.attemptId)
  assert.ok(w.dispatches[0].text.includes('t1'))
  let team = await w.state()
  let task = team.tasks.find(x => x.id === 't1')
  assert.equal(task.status, 'claimed')
  assert.equal(task.attempt, 2)
  assert.equal(task.attemptId, result.task.attemptId)
  assert.equal(task.assignee, 'alice')
  for (const key of ['output', 'verdict', 'findings', 'changedPaths', 'acceptanceResults', 'commandsRun', 'reviewedAttempt', 'retryCount', 'retryReason', 'retryCode', 'retryAfter', 'handoffFromMemberId', 'handoffProgress', 'handoffId']) assert.equal(task[key], undefined, key + ' must not leak into a fresh attempt')
  assert.notEqual(task.reassigning, true, 'a claimed fresh attempt is not marked as reassigning')
  assert.equal(team.members.find(m => m.name === 'alice').status, 'working')
  const receipt = team.controlReceipts.find(x => x.requestId === 'retry-1')
  assert.equal(receipt.action, 'retry_task')
  const stored = JSON.parse(receipt.response)
  assert.equal(stored.task.started, true)
  assert.equal(stored.task.attemptId, result.task.attemptId)
  const replay = await retryTeamTask(input)
  assert.equal(replay.replayed, true)
  assert.equal(replay.task.attempt, 2)
  assert.equal(replay.task.attemptId, result.task.attemptId)
  assert.equal(w.dispatches.length, 1, 'replay never kicks a second time')
  await assert.rejects(retryTeamTask({ ...input, reason: 'different' }), (e) => e.status === 409 && e.code === 'idempotency_conflict')
  await assert.rejects(retryTeamTask({ ...input, requestId: 'retry-running' }), (e) => e.status === 409 && e.code === 'task_running')
  await assert.rejects(retryTeamTask({ ...input, taskId: 't2', requestId: 'retry-done' }), (e) => e.status === 409 && e.code === 'task_completed')
  await assert.rejects(retryTeamTask({ ...input, taskId: 't3', requestId: 'retry-pending' }), (e) => e.status === 409 && e.code === 'task_pending')
  await assert.rejects(retryTeamTask({ ...input, taskId: 'missing', requestId: 'retry-missing' }), (e) => e.status === 404 && e.code === 'task_not_found')
  await assert.rejects(retryTeamTask({ ...input, taskId: '   ' }), (e) => e.status === 400 && e.code === 'invalid_task')
  team = await w.state()
  assert.equal(w.dispatches.length, 1)
  assert.equal(team.tasks.find(x => x.id === 't1').attempt, 2)
})

test('retry member resets every eligible owned task, reports skipped ineligible ones, and does not touch other assignees', async (t) => {
  const now = Date.now()
  const w = await world(t, { aliceStatus: 'idle', aliceState: 'idle', t1status: 'failed', t3status: 'failed', t3: { output: 'blocked by t1', attemptId: undefined }, tasks: [{ id: 't4', subject: 'Other work', status: 'failed', assignee: 'bob', dependencies: [], attempt: 1, createdAt: now, updatedAt: now, output: 'bob failure' }] })
  const input = { ctx: w.ctx, scheduler: w.scheduler, stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', memberName: 'alice', reason: 'retry alice', requestId: 'retry-m-1' }
  const result = await retryTeamMember(input)
  assert.equal(result.ok, true)
  assert.equal(result.memberName, 'alice')
  assert.equal(result.replayed, false)
  assert.equal(result.startedCount, 1)
  assert.deepEqual(result.retried.map(x => [x.taskId, x.started, x.attempt, x.previousStatus]), [['t1', true, 2, 'failed']])
  assert.deepEqual(result.skipped.map(x => [x.taskId, x.code]), [['t3', 'dependencies_unsatisfied']])
  assert.equal(w.dispatches.length, 1)
  assert.equal(w.dispatches[0].memberName, 'alice')
  const team = await w.state()
  assert.equal(team.tasks.find(x => x.id === 't3').status, 'failed', 'blocked dependent task remains failed until its dependency finishes')
  assert.equal(team.tasks.find(x => x.id === 't3').output, 'blocked by t1')
  assert.equal(team.tasks.find(x => x.id === 't4').status, 'failed', 'another member\'s task is untouched')
  assert.equal(team.tasks.find(x => x.id === 't4').output, 'bob failure')
  const replay = await retryTeamMember(input)
  assert.equal(replay.replayed, true)
  assert.equal(replay.startedCount, 1)
  assert.deepEqual(replay.retried, result.retried)
  assert.equal(w.dispatches.length, 1)
  const bobRetry = await retryTeamMember({ ...input, memberName: 'bob', requestId: 'retry-bob' })
  assert.equal(bobRetry.replayed, false)
  assert.deepEqual(bobRetry.retried.map(x => [x.taskId, x.started, x.attempt, x.previousStatus]), [['t4', true, 2, 'failed']])
  assert.deepEqual(bobRetry.skipped.map(x => [x.taskId, x.code]), [['t2', 'task_completed']], 'completed work is reported as skipped without being reset')
  assert.equal(bobRetry.skipped.some(x => x.taskId === 't4'), false)
  assert.equal(w.dispatches.length, 2)
  assert.equal(w.dispatches[1].memberName, 'bob')
  const finalTeam = await w.state()
  assert.equal(finalTeam.tasks.find(x => x.id === 't4').status, 'claimed')
  assert.equal(finalTeam.tasks.find(x => x.id === 't4').attempt, 2)
  assert.equal(finalTeam.tasks.find(x => x.id === 't1').attempt, 2, 'retrying bob does not reset alice again')
  await assert.rejects(retryTeamMember({ ...input, memberName: 'alice', requestId: 'retry-none-left' }), (e) => e.status === 409 && e.code === 'no_retryable_tasks' && e.details.skipped.some(x => x.taskId === 't3' && x.code === 'dependencies_unsatisfied'))
  await assert.rejects(retryTeamMember({ ...input, memberName: 'ghost', requestId: 'retry-ghost' }), (e) => e.status === 404 && e.code === 'member_not_found')
  await assert.rejects(retryTeamMember({ ...input, memberName: 'captain' }), (e) => e.status === 400 && e.code === 'invalid_member')
})

test('retry is rejected while staged, halted, paused, partial, or owned by a stale process, without mutating state', async (t) => {
  for (const [label, options, expectedCode] of [
    ['staged', { team: { phase: 'staged' } }, 'team_staged'],
    ['halted', { team: { halted: true } }, 'team_halted'],
    ['paused', { control: { status: 'paused', revision: 3 } }, 'team_not_running'],
    ['partial', { control: { status: 'partial', revision: 3, activeMemberNames: ['alice'] } }, 'team_not_running'],
    ['restart-owned', { control: { ownerId: 'some-earlier-process' } }, 'team_not_running'],
  ]) {
    const w = await world(t, { aliceStatus: 'idle', aliceState: 'idle', t1status: 'failed', ...options })
    const before = await w.state()
    const input = { ctx: w.ctx, scheduler: w.scheduler, stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', taskId: 't1', requestId: 'blocked-' + label }
    await assert.rejects(retryTeamTask(input), (e) => e instanceof RuntimeControlError && e.status === 409 && e.code === expectedCode, label + ' task retry')
    await assert.rejects(retryTeamMember({ ...input, memberName: 'alice' }), (e) => e.status === 409 && e.code === expectedCode, label + ' member retry')
    assert.equal(w.dispatches.length, 0, label + ' does not dispatch')
    assert.deepEqual(await w.state(), before, label + ' is read-only on rejection')
    const snap = await buildAgentControlSnapshot({ ctx: w.ctx, stateRoot: w.stateRoot, teamId: 'alpha' })
    assert.equal(snap.tasks.find(x => x.taskId === 't1').eligible, false)
    assert.ok(snap.tasks.find(x => x.taskId === 't1').disabledReasons.some(r => r.code === expectedCode))
  }
})
