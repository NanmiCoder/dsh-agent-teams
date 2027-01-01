import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  beginPauseMember, finalizePauseMember, resumeMember, recordSupervisionMessageAudit,
  getSupervisionSnapshot, addSupervisionTask, editSupervisionTask, deleteSupervisionTask,
  prepareReassignTask, finalizeReassignTask, acceptSupervisionTask, requestTaskRework,
  editSupervisionTaskResult, findDependencyCycle,
} from '../lib/human-supervision.js'
import { createTeamDir, readTeam, writeTeam, initialRunningRuntimeControl } from '../lib/state.js'

const OWNER = 'owner-pure-test'

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-sup-pure-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

function member(name, status = 'idle') {
  return { id: 'mem-' + name, name, role: 'engineer', status, joinedAt: 1000 }
}

function task(id, status = 'pending', extra = {}) {
  return { id, subject: 'Task ' + id, description: 'Original scope ' + id, status, dependencies: [], kind: 'work', createdAt: 1000, updatedAt: 1100, ...extra }
}

function team(id, tasks, extra = {}) {
  return {
    id, name: 'Team ' + id, captainSessionId: 'cap-' + id, createdAt: 1000, phase: 'running', taskSeq: tasks.length,
    runtimeControl: initialRunningRuntimeControl(1000, OWNER), members: [member('alice'), member('bob'), member('charlie')], tasks, ...extra,
  }
}

async function rejectsCode(promise, code, status) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, String(error.message))
    if (status !== undefined) assert.equal(error.status, status)
    return true
  })
}

test('member pause is durable, CAS-guarded, idempotent and resumes with explicit wake intent', async (t) => {
  const root = makeRoot(t)
  const id = 'team-pause'
  const initial = team(id, [task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-1' }), task('t2', 'pending', { assignee: 'bob' })], { taskSeq: 2 })
  initial.members = [member('alice', 'working'), member('bob'), member('charlie')]
  await createTeamDir(root, initial)

  const first = await getSupervisionSnapshot(root, id)
  assert.equal(first.revision, 0)
  assert.deepEqual(first.pausedMembers, [])
  assert.equal(first.members.find((m) => m.name === 'alice').paused, false)
  assert.deepEqual(first.readiness, { t1: { ready: false, unsatisfiedDependencies: [] }, t2: { ready: true, unsatisfiedDependencies: [] } })
  assert.deepEqual(first.runtimeControl, initial.runtimeControl)

  const paused = await beginPauseMember(root, id, { expectedRevision: 0, requestId: 'pause-alice-1', memberName: 'alice', reason: 'inspect the unsafe change' }, { actor: 'human:alice', now: 2000 })
  assert.equal(paused.ok, true)
  assert.equal(paused.action, 'pause_member')
  assert.equal(paused.changed, true)
  assert.equal(paused.revision, 1)
  assert.equal(paused.paused, true)
  assert.equal(paused.quiescence, 'pending')
  assert.equal(paused.memberId, 'mem-alice')
  assert.deepEqual(paused.wakeMembers, [])

  let raw = await readTeam(root, id)
  assert.equal(raw.supervision.revision, 1)
  assert.equal(raw.supervision.members.alice.paused, true)
  assert.equal(raw.supervision.members.alice.readmitOnResume, true)
  assert.equal(raw.supervision.members.alice.reason, 'inspect the unsafe change')
  assert.equal(raw.runtimeControl.revision, 1)
  assert.equal(raw.runtimeControl.updatedAt, 2000)
  assert.equal(raw.tasks[0].attemptId, 'att-1', 'pausing does not discard the task attempt')
  assert.deepEqual((await getSupervisionSnapshot(root, id)).pausedMembers, ['alice'])

  const failedDrain = await finalizePauseMember(root, id, { memberName: 'alice', requestId: 'pause-alice-1', ok: false, error: 'activations did not quiesce', now: 2100 })
  assert.equal(failedDrain.ok, false)
  assert.equal(failedDrain.quiescence, 'error')
  raw = await readTeam(root, id)
  assert.equal(raw.supervision.members.alice.paused, true)
  assert.equal(raw.supervision.members.alice.lastError, 'activations did not quiesce')
  assert.equal(raw.members.find((m) => m.name === 'alice').status, 'working')
  assert.equal((await getSupervisionSnapshot(root, id)).members.find((m) => m.name === 'alice').lastError, 'activations did not quiesce')

  const okDrain = await finalizePauseMember(root, id, { memberName: 'alice', requestId: 'pause-alice-1', ok: true, now: 2200 })
  assert.equal(okDrain.ok, true)
  assert.equal(okDrain.quiescence, 'quiescent')
  assert.equal(okDrain.revision, 1)
  raw = await readTeam(root, id)
  assert.equal(raw.supervision.members.alice.paused, true)
  assert.equal(raw.supervision.members.alice.lastError, undefined)
  assert.equal(raw.runtimeControl.revision, 1, 'drain completion does not create a second logical mutation')
  assert.equal(raw.members.find((m) => m.name === 'alice').status, 'idle')

  const replay = await beginPauseMember(root, id, { expectedRevision: 0, requestId: 'pause-alice-1', memberName: 'alice', reason: 'inspect the unsafe change' }, { actor: 'human:alice', now: 9999 })
  assert.equal(replay.replayed, true)
  assert.equal(replay.changed, true)
  assert.equal(replay.revision, 1)
  assert.equal(replay.quiescence, 'quiescent')
  assert.equal(replay.paused, true)
  raw = await readTeam(root, id)
  assert.equal(raw.supervision.revision, 1)
  assert.equal(raw.supervision.audit.filter((event) => event.action === 'pause_member').length, 1)
  await rejectsCode(beginPauseMember(root, id, { expectedRevision: 1, requestId: 'pause-alice-1', memberName: 'alice', reason: 'a different request' }), 'idempotency_conflict', 409)
  await rejectsCode(beginPauseMember(root, id, { expectedRevision: 0, requestId: 'pause-bob-stale', memberName: 'bob' }), 'supervision_revision_conflict', 409)
  await rejectsCode(beginPauseMember(root, id, { expectedRevision: 1, memberName: 'nobody' }), 'member_not_found', 404)

  const pausedBob = await beginPauseMember(root, id, { expectedRevision: 1, requestId: 'pause-bob-1', memberName: 'bob' }, { actor: 'human:alice', now: 2300 })
  assert.equal(pausedBob.revision, 2)
  assert.equal(pausedBob.changed, true)
  await finalizePauseMember(root, id, { memberName: 'bob', ok: true, requestId: 'pause-bob-1' })
  assert.deepEqual((await getSupervisionSnapshot(root, id)).pausedMembers, ['alice', 'bob'])

  await rejectsCode(resumeMember(root, id, { expectedRevision: 1, requestId: 'resume-alice-1', memberName: 'alice' }, { actor: 'human:alice' }), 'supervision_revision_conflict', 409)
  const resumed = await resumeMember(root, id, { expectedRevision: 2, requestId: 'resume-alice-1', memberName: 'alice', reason: 'review finished' }, { actor: 'human:alice', now: 3000 })
  assert.equal(resumed.changed, true)
  assert.equal(resumed.revision, 3)
  assert.equal(resumed.paused, false)
  assert.equal(resumed.shouldWake, true)
  assert.deepEqual(resumed.wakeMembers, ['alice'])
  raw = await readTeam(root, id)
  assert.equal(raw.runtimeControl.revision, 3)
  assert.equal(raw.runtimeControl.status, 'running')
  assert.equal(raw.supervision.members.alice.paused, false)
  assert.equal(raw.supervision.members.alice.readmitOnResume, false)
  assert.equal(raw.supervision.members.alice.resumedAt, 3000)
  assert.equal(raw.supervision.members.alice.resumedBy, 'human:alice')
  assert.deepEqual((await getSupervisionSnapshot(root, id)).pausedMembers, ['bob'])
  const replayResume = await resumeMember(root, id, { expectedRevision: 2, requestId: 'resume-alice-1', memberName: 'alice', reason: 'review finished' })
  assert.equal(replayResume.replayed, true)
  assert.equal(replayResume.shouldWake, true)
  assert.deepEqual(replayResume.wakeMembers, ['alice'])
  const noop = await resumeMember(root, id, { expectedRevision: 3, memberName: 'alice' }, { now: 3100 })
  assert.equal(noop.changed, false)
  assert.equal(noop.revision, 3)
  assert.equal(noop.shouldWake, false)
  assert.deepEqual(noop.wakeMembers, [])
  assert.equal((await readTeam(root, id)).supervision.audit.filter((event) => event.action === 'resume_member').length, 1)
})

test('partial runtime control re-admits only members that were admitted when paused', async (t) => {
  const root = makeRoot(t)
  const id = 'team-partial'
  const runtimeControl = { ...initialRunningRuntimeControl(1000, OWNER), status: 'partial', activeMemberNames: ['bob'] }
  await createTeamDir(root, team(id, [], { runtimeControl, runtimeControlFingerprint: undefined }))
  const paused = await beginPauseMember(root, id, { expectedRevision: 0, memberName: 'bob', requestId: 'partial-pause-bob' }, { now: 1500 })
  assert.equal(paused.revision, 1)
  let raw = await readTeam(root, id)
  assert.deepEqual(raw.runtimeControl.activeMemberNames, [])
  assert.equal(raw.runtimeControl.revision, 1)
  assert.equal(raw.supervision.members.bob.readmitOnResume, true)
  const resumed = await resumeMember(root, id, { expectedRevision: 1, memberName: 'bob', requestId: 'partial-resume-bob' }, { now: 1600 })
  assert.equal(resumed.changed, true)
  assert.equal(resumed.shouldWake, true)
  assert.deepEqual(resumed.wakeMembers, ['bob'])
  raw = await readTeam(root, id)
  assert.equal(raw.runtimeControl.status, 'partial')
  assert.deepEqual(raw.runtimeControl.activeMemberNames, ['bob'])
  assert.equal(raw.runtimeControl.revision, 2)

  // A member that was never admitted is not silently added to the partial wake set.
  await createTeamDir(root, team('team-partial2', [], { runtimeControl }))
  await beginPauseMember(root, 'team-partial2', { expectedRevision: 0, memberName: 'alice', requestId: 'partial-pause-alice' }, { now: 1700 })
  const alice = await resumeMember(root, 'team-partial2', { expectedRevision: 1, memberName: 'alice', requestId: 'partial-resume-alice' }, { now: 1800 })
  assert.equal(alice.changed, true)
  assert.equal(alice.shouldWake, false)
  assert.deepEqual(alice.wakeMembers, [])
  assert.deepEqual((await readTeam(root, 'team-partial2')).runtimeControl.activeMemberNames, ['bob'])
})

test('live DAG editing is CAS-guarded, validates dependencies, preserves active/terminal results and wakes only ready assignees', async (t) => {
  const root = makeRoot(t)
  const id = 'team-dag'
  const initial = team(id, [
    task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-t1' }),
    task('t2', 'pending', { assignee: 'bob', dependencies: ['t1'] }),
    task('t3', 'completed', { assignee: 'bob', output: 'finished evidence', verdict: 'pass', attempt: 1 }),
  ])
  await createTeamDir(root, initial)

  const added = await addSupervisionTask(root, id, { expectedRevision: 0, requestId: 'add-1', subject: 'Independent audit', description: 'PRIVATE_DESCRIPTION_SHOULD_NOT_BE_LOGGED', assignee: 'bob', requiresReview: true, priority: 'high', objective: 'proof', acceptance: ['audit complete'] }, { actor: 'human:alice', now: 2000 })
  assert.equal(added.changed, true)
  assert.equal(added.revision, 1)
  assert.equal(added.taskId, 't4')
  assert.equal(added.task.status, 'pending')
  assert.equal(added.task.subject, 'Independent audit')
  assert.equal(added.task.priority, 'high')
  assert.equal(added.task.assignee, 'bob')
  assert.equal(added.task.requiresReview, undefined)
  assert.deepEqual(added.task.humanReview, { required: true, state: 'pending' })
  assert.deepEqual(added.wakeMembers, ['bob'])

  const addedUnassigned = await addSupervisionTask(root, id, { expectedRevision: 1, requestId: 'add-2', subject: 'Final release check', description: 'temporary scope', dependencies: ['t4'] }, { actor: 'human:alice', now: 2100 })
  assert.equal(addedUnassigned.taskId, 't5')
  assert.equal(addedUnassigned.revision, 2)
  assert.equal(addedUnassigned.task.priority, 'normal')
  assert.deepEqual(addedUnassigned.wakeMembers, [], 'a blocked dependent is not woken')
  assert.deepEqual((await getSupervisionSnapshot(root, id)).readiness.t5, { ready: false, unsatisfiedDependencies: ['t4'] })

  const edited = await editSupervisionTask(root, id, { expectedRevision: 2, requestId: 'edit-1', taskId: 't5', subject: 'Final release verification', description: null, assignee: 'charlie', dependencies: ['t4'], priority: 'urgent', requiresReview: true }, { actor: 'human:bob', now: 2200 })
  assert.equal(edited.changed, true)
  assert.equal(edited.revision, 3)
  assert.deepEqual(edited.fields.sort(), ['assignee', 'description', 'priority', 'requiresReview', 'subject'])
  assert.equal(edited.task.subject, 'Final release verification')
  assert.equal(edited.task.description, undefined)
  assert.equal(edited.task.assignee, 'charlie')
  assert.equal(edited.task.priority, 'urgent')
  assert.equal(edited.task.humanReview.required, true)
  assert.deepEqual(edited.wakeMembers, [])

  const noop = await editSupervisionTask(root, id, { expectedRevision: 3, requestId: 'edit-noop', taskId: 't5', subject: 'Final release verification', priority: 'urgent' }, { now: 2250 })
  assert.equal(noop.changed, false)
  assert.equal(noop.revision, 3)
  assert.deepEqual(noop.fields, [])
  const replay = await editSupervisionTask(root, id, { expectedRevision: 2, requestId: 'edit-1', taskId: 't5', subject: 'Final release verification', description: null, assignee: 'charlie', dependencies: ['t4'], priority: 'urgent', requiresReview: true })
  assert.equal(replay.replayed, true)
  assert.equal(replay.revision, 3)
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 3, requestId: 'edit-1', taskId: 't5', subject: 'changed payload under old request id' }), 'idempotency_conflict', 409)

  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 3, taskId: 't5', dependencies: ['missing'] }), 'task_dependency_unknown', 409)
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 3, taskId: 't5', dependencies: ['t5'] }), 'task_cycle', 409)
  assert.deepEqual(findDependencyCycle([{ id: 'a', dependencies: ['b'] }, { id: 'b', dependencies: ['c'] }, { id: 'c', dependencies: ['a'] }]), ['a', 'b', 'c', 'a'])
  assert.equal(findDependencyCycle([{ id: 'a', dependencies: ['b'] }, { id: 'b', dependencies: [] }]), undefined)

  const priorityOnly = await editSupervisionTask(root, id, { expectedRevision: 3, requestId: 'priority-live', taskId: 't1', priority: 'low' }, { now: 2300 })
  assert.equal(priorityOnly.changed, true)
  assert.equal(priorityOnly.revision, 4)
  assert.deepEqual(priorityOnly.fields, ['priority'])
  assert.equal(priorityOnly.task.status, 'in_progress')
  assert.equal(priorityOnly.task.attemptId, 'att-t1')
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 4, taskId: 't1', subject: 'rewrite while running' }), 'task_active', 409)
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 4, taskId: 't3', subject: 'rewrite completed evidence' }), 'task_immutable', 409)
  await rejectsCode(deleteSupervisionTask(root, id, { expectedRevision: 4, taskId: 't3' }), 'task_immutable', 409)
  await rejectsCode(deleteSupervisionTask(root, id, { expectedRevision: 4, taskId: 't1' }), 'task_active', 409)
  // A brand-new task cannot yet be depended on by an existing task; unknown dependency ids are refused before allocation.
  await rejectsCode(addSupervisionTask(root, id, { expectedRevision: 4, subject: 'Unknown upstream attempt', dependencies: ['missing-task'] }), 'task_dependency_unknown', 409)

  // t5 -> t4 and t2 -> t1 are acyclic. Connect t4 -> t2: still acyclic because the in-progress t1 is the only root.
  const linked = await editSupervisionTask(root, id, { expectedRevision: 4, requestId: 'link-t4', taskId: 't4', dependencies: ['t2'] }, { now: 2400 })
  assert.equal(linked.changed, true)
  assert.equal(linked.revision, 5)
  assert.deepEqual(linked.wakeMembers, [], 't1 is still in progress, so the dependent must stay parked')
  // Both t2 and t4 are pending: proposing t2 -> t4 would close t2 -> t4 -> t2 and must be refused without mutation.
  const cycleError = await editSupervisionTask(root, id, { expectedRevision: 5, requestId: 'cycle-t2', taskId: 't2', dependencies: ['t4'] }).then(() => undefined, (error) => error)
  assert.equal(cycleError.code, 'task_cycle')
  assert.equal(cycleError.status, 409)
  assert.equal(cycleError.details.cycle, 't2 -> t4 -> t2')
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 5, taskId: 't1', dependencies: ['t4'] }), 'task_active', 409)
  let raw = await readTeam(root, id)
  assert.equal((await readTeam(root, id)).supervision.revision, 5, 'rejected edits do not consume a revision')
  assert.deepEqual(raw.tasks.find((task) => task.id === 't1').dependencies, [])
  assert.deepEqual(raw.tasks.find((task) => task.id === 't2').dependencies, ['t1'])
  assert.deepEqual(raw.tasks.find((task) => task.id === 't4').dependencies, ['t2'])
  assert.deepEqual(raw.tasks.find((task) => task.id === 't5').dependencies, ['t4'])

  await rejectsCode(deleteSupervisionTask(root, id, { expectedRevision: 5, taskId: 't4' }), 'task_in_use', 409)
  await beginPauseMember(root, id, { expectedRevision: 5, memberName: 'charlie', requestId: 'pause-charlie' }, { now: 2500 })
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 6, taskId: 't5', assignee: 'charlie' }), 'member_paused', 409)
  await rejectsCode(addSupervisionTask(root, id, { expectedRevision: 6, subject: 'Assign to paused', assignee: 'charlie' }), 'member_paused', 409)
  await rejectsCode(addSupervisionTask(root, id, { expectedRevision: 6, subject: 'Assign to captain', assignee: 'captain' }), 'invalid_assignee', 400)

  const removed = await deleteSupervisionTask(root, id, { expectedRevision: 6, requestId: 'del-t5', taskId: 't5' }, { actor: 'human:alice', now: 2600 })
  assert.equal(removed.deleted, true)
  assert.equal(removed.changed, true)
  assert.equal(removed.revision, 7)
  raw = await readTeam(root, id)
  assert.equal(raw.tasks.some((task) => task.id === 't5'), false)
  assert.equal(raw.tasks.find((task) => task.id === 't3').output, 'finished evidence')

  const auditText = JSON.stringify(raw.supervision.audit)
  assert.equal(auditText.includes('PRIVATE_DESCRIPTION_SHOULD_NOT_BE_LOGGED'), false)
  assert.ok(raw.supervision.audit.length >= 5)
  for (const event of raw.supervision.audit) {
    assert.equal(typeof event.actor, 'string')
    assert.equal(typeof event.revision, 'number')
    for (const value of Object.values(event.details ?? {})) assert.ok(['string', 'number', 'boolean'].includes(typeof value))
  }
  assert.equal(raw.supervision.audit.at(-1).action, 'delete_task')
})

test('halted and staged teams refuse new execution mutations; message audit is metadata-only and deduplicated', async (t) => {
  const root = makeRoot(t)
  const halted = team('team-halted', [task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-h' })], { halted: true })
  await createTeamDir(root, halted)
  await rejectsCode(addSupervisionTask(root, 'team-halted', { expectedRevision: 0, subject: 'while halted' }), 'team_halted', 409)
  await rejectsCode(prepareReassignTask(root, 'team-halted', { expectedRevision: 0, taskId: 't1', assignee: 'bob' }), 'team_halted', 409)
  assert.equal((await readTeam(root, 'team-halted')).tasks[0].assignee, 'alice')
  const staged = team('team-staged', [task('t1')], { phase: 'staged' })
  await createTeamDir(root, staged)
  await rejectsCode(addSupervisionTask(root, 'team-staged', { expectedRevision: 0, subject: 'not live' }), 'team_staged', 409)

  const first = await recordSupervisionMessageAudit(root, 'team-halted', { actor: 'human:alice', memberName: 'alice', messageId: 'msg-001', requestId: 'msg-req-1', now: 3000 })
  assert.equal(first.recorded, true)
  const duplicate = await recordSupervisionMessageAudit(root, 'team-halted', { actor: 'human:bob', memberName: 'bob', messageId: 'msg-001', now: 3100 })
  assert.equal(duplicate.recorded, false)
  assert.equal(duplicate.auditId, first.auditId)
  assert.equal(duplicate.revision, 0)
  let raw = await readTeam(root, 'team-halted')
  const events = raw.supervision.audit.filter((event) => event.action === 'message_member')
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].fields, ['messageId'])
  assert.deepEqual(events[0].details, { messageId: 'msg-001', requestId: 'msg-req-1' })
  assert.equal(JSON.stringify(events).includes('content'), false)
  assert.equal(raw.supervision.revision, 0)
  assert.equal(raw.halted, true)
})

test('completed results can be edited or accepted only through review; rework archives evidence and invalidates the old attempt', async (t) => {
  const root = makeRoot(t)
  const id = 'team-review'
  const initial = team(id, [
    task('t1', 'completed', { assignee: 'alice', attempt: 2, attemptId: 'att-old', output: 'original result text', verdict: 'pass', findings: [{ id: 'F1', severity: 'low', problem: 'x', requiredFix: 'y' }], changedPaths: ['src/a.ts'], acceptanceResults: [{ criterion: 'c1', status: 'passed', evidence: 'e1' }], commandsRun: [{ command: 'node --test', status: 'passed', exitCode: 0 }] }),
    task('t2', 'pending', { assignee: 'bob', dependencies: ['t1'] }),
    task('t3', 'failed', { assignee: 'bob', output: 'failed output', attempt: 1 }),
    task('t4', 'completed', { assignee: 'bob', output: 'automated review rejected this', verdict: 'reject', attempt: 1 }),
  ])
  await createTeamDir(root, initial)
  let snap = await getSupervisionSnapshot(root, id)
  assert.deepEqual(snap.readiness.t2, { ready: true, unsatisfiedDependencies: [] }, 'legacy completed results without a human gate keep downstream unblocked')
  assert.equal(snap.readiness.t1.ready, false)

  await rejectsCode(acceptSupervisionTask(root, id, { expectedRevision: 0, taskId: 't2' }), 'task_not_completed', 409)
  await rejectsCode(requestTaskRework(root, id, { expectedRevision: 0, taskId: 't3', note: 'retry' }), 'task_not_completed', 409)
  await rejectsCode(editSupervisionTaskResult(root, id, { expectedRevision: 0, taskId: 't3', output: 'not completed' }), 'task_not_completed', 409)
  await rejectsCode(acceptSupervisionTask(root, id, { expectedRevision: 0, taskId: 't4' }), 'quality_verdict_not_pass', 409)
  await rejectsCode(requestTaskRework(root, id, { expectedRevision: 0, taskId: 't1', note: '   ' }), 'invalid_request', 400)

  const corrected = 'human corrected result text\nCONFIDENTIAL_RESULT_BODY_42'
  const edited = await editSupervisionTaskResult(root, id, { expectedRevision: 0, requestId: 'result-edit-1', taskId: 't1', output: corrected, note: 'CONFIDENTIAL_EDIT_NOTE_EDIT1' }, { actor: 'human:alice', now: 4000 })
  assert.equal(edited.changed, true)
  assert.equal(edited.revision, 1)
  assert.equal(edited.reviewState, 'pending')
  assert.deepEqual(edited.fields, ['output', 'reviewState'])
  assert.equal(edited.task.output, corrected)
  assert.equal(edited.task.verdict, 'pass', 'editing text does not fabricate a new automated quality verdict')
  assert.equal(edited.task.humanReview.required, true)
  assert.equal(edited.task.humanReview.state, 'pending')
  assert.equal(edited.task.humanReview.editedBy, 'human:alice')
  assert.equal(edited.task.humanReview.editedAt, 4000)
  assert.equal(edited.task.humanReview.lastEditNote, 'CONFIDENTIAL_EDIT_NOTE_EDIT1')
  assert.equal(edited.task.humanReview.revision, 1)
  assert.equal(edited.task.attemptId, 'att-old')
  assert.equal(edited.task.output, corrected)
  const editRecord = edited.task.humanReview.edits[0]
  assert.equal(editRecord.previousOutput, 'original result text')
  assert.equal(editRecord.previousOutputHash, createHash('sha256').update('original result text').digest('hex'))
  assert.equal(editRecord.previousVerdict, 'pass')
  assert.equal(editRecord.by, 'human:alice')
  assert.equal(editRecord.at, 4000)
  assert.equal(editRecord.note, 'CONFIDENTIAL_EDIT_NOTE_EDIT1')

  snap = await getSupervisionSnapshot(root, id)
  assert.deepEqual(snap.readiness.t2, { ready: false, unsatisfiedDependencies: ['t1'] }, 'a pending human gate blocks downstream work')
  const replayEdit = await editSupervisionTaskResult(root, id, { expectedRevision: 0, requestId: 'result-edit-1', taskId: 't1', output: corrected, note: 'CONFIDENTIAL_EDIT_NOTE_EDIT1' })
  assert.equal(replayEdit.replayed, true)
  assert.equal(replayEdit.revision, 1)
  await rejectsCode(editSupervisionTaskResult(root, id, { expectedRevision: 1, requestId: 'result-edit-1', taskId: 't1', output: 'different under same id' }), 'idempotency_conflict', 409)
  const same = await editSupervisionTaskResult(root, id, { expectedRevision: 1, requestId: 'result-edit-noop', taskId: 't1', output: corrected }, { now: 4100 })
  assert.equal(same.changed, false)
  assert.equal(same.revision, 1)
  assert.equal((await readTeam(root, id)).supervision.audit.filter((event) => event.action === 'edit_task_result').length, 1)

  const accepted = await acceptSupervisionTask(root, id, { expectedRevision: 1, requestId: 'accept-t1', taskId: 't1', note: 'CONFIDENTIAL_ACCEPT_NOTE' }, { actor: 'human:alice', now: 4200 })
  assert.equal(accepted.changed, true)
  assert.equal(accepted.revision, 2)
  assert.equal(accepted.reviewState, 'accepted')
  assert.deepEqual(accepted.wakeMembers, ['bob'])
  assert.equal(accepted.task.output, corrected)
  assert.equal(accepted.task.humanReview.state, 'accepted')
  assert.equal(accepted.task.humanReview.reviewedAt, 4200)
  assert.equal(accepted.task.humanReview.reviewer, 'human:alice')
  assert.equal(accepted.task.humanReview.revision, 2)
  assert.equal(accepted.task.humanReview.reviewNote, 'CONFIDENTIAL_ACCEPT_NOTE')
  assert.equal((await getSupervisionSnapshot(root, id)).readiness.t2.ready, true)
  const acceptedAgain = await acceptSupervisionTask(root, id, { expectedRevision: 2, requestId: 'accept-t1-again', taskId: 't1' }, { now: 4300 })
  assert.equal(acceptedAgain.changed, false)
  assert.equal(acceptedAgain.revision, 2)
  assert.equal(acceptedAgain.reviewState, 'accepted')
  const replayAccept = await acceptSupervisionTask(root, id, { expectedRevision: 1, requestId: 'accept-t1', taskId: 't1', note: 'CONFIDENTIAL_ACCEPT_NOTE' })
  assert.equal(replayAccept.replayed, true)
  assert.equal(replayAccept.revision, 2)

  const secondEditText = 'second edited text after acceptance'
  const reedited = await editSupervisionTaskResult(root, id, { expectedRevision: 2, requestId: 'result-edit-2', taskId: 't1', output: secondEditText, note: 'second pass' }, { actor: 'human:bob', now: 4400 })
  assert.equal(reedited.changed, true)
  assert.equal(reedited.revision, 3)
  assert.equal(reedited.task.humanReview.state, 'pending')
  assert.equal(reedited.task.humanReview.reviewedAt, undefined)
  assert.equal(reedited.task.humanReview.reviewer, undefined)
  assert.equal(reedited.task.humanReview.reviewNote, undefined)
  assert.equal(reedited.task.humanReview.revision, 3)
  assert.equal(reedited.task.humanReview.edits.length, 2)
  assert.equal(reedited.task.humanReview.edits[1].previousOutput, corrected)
  assert.equal(reedited.task.humanReview.edits[1].previousOutputHash, createHash('sha256').update(corrected).digest('hex'))
  assert.deepEqual(reedited.wakeMembers, [], 'editing a result must not release a downstream worker before re-acceptance')
  assert.deepEqual((await getSupervisionSnapshot(root, id)).readiness.t2, { ready: false, unsatisfiedDependencies: ['t1'] })

  const reworkNote = 'CONFIDENTIAL_REWORK_REASON_77'
  const rework = await requestTaskRework(root, id, { expectedRevision: 3, requestId: 'rework-t1', taskId: 't1', note: reworkNote }, { actor: 'human:alice', now: 4500 })
  assert.equal(rework.changed, true)
  assert.equal(rework.revision, 4)
  assert.equal(rework.reviewState, 'rework_requested')
  assert.deepEqual(rework.wakeMembers, ['alice'])
  assert.deepEqual(rework.fields, ['status', 'output', 'reviewState'])
  const reopened = rework.task
  assert.equal(reopened.status, 'pending')
  assert.equal(reopened.assignee, 'alice')
  assert.equal(reopened.attemptId, undefined)
  assert.equal(reopened.output, undefined)
  assert.equal(reopened.verdict, undefined)
  assert.equal(reopened.findings, undefined)
  assert.equal(reopened.changedPaths, undefined)
  assert.equal(reopened.acceptanceResults, undefined)
  assert.equal(reopened.commandsRun, undefined)
  assert.equal(reopened.reassigning, false)
  assert.equal(reopened.attempt, 2, 'attempt history remains monotonic across rework')
  assert.equal(reopened.humanReview.required, true)
  assert.equal(reopened.humanReview.state, 'rework_requested')
  assert.equal(reopened.humanReview.reviewedAt, 4500)
  assert.equal(reopened.humanReview.reviewer, 'human:alice')
  assert.equal(reopened.humanReview.reviewNote, reworkNote)
  assert.equal(reopened.humanReview.revision, 4)
  assert.equal(reopened.humanReview.history.length, 1)
  const archived = reopened.humanReview.history[0]
  assert.equal(archived.attempt, 2)
  assert.equal(archived.attemptId, 'att-old')
  assert.equal(archived.output, secondEditText)
  assert.equal(archived.verdict, 'pass')
  assert.deepEqual(archived.findings, [{ id: 'F1', severity: 'low', problem: 'x', requiredFix: 'y' }])
  assert.deepEqual(archived.changedPaths, ['src/a.ts'])
  assert.deepEqual(archived.acceptanceResults, [{ criterion: 'c1', status: 'passed', evidence: 'e1' }])
  assert.deepEqual(archived.commandsRun, [{ command: 'node --test', status: 'passed', exitCode: 0 }])
  assert.equal(archived.completedAt, 1100, 'human edits and acceptance do not overwrite the original completion timestamp')
  assert.equal(reopened.humanReview.edits[1].at, 4400, 'the archived review edit retains its own timestamp after rework')
  assert.equal(archived.archivedAt, 4500)
  assert.equal(archived.archivedBy, 'human:alice')
  assert.equal(archived.reason, reworkNote)
  assert.equal(reopened.humanReview.edits.length, 2, 'edit archive survives result rework')
  assert.deepEqual((await getSupervisionSnapshot(root, id)).readiness.t2, { ready: false, unsatisfiedDependencies: ['t1'] })
  const replayRework = await requestTaskRework(root, id, { expectedRevision: 3, requestId: 'rework-t1', taskId: 't1', note: reworkNote })
  assert.equal(replayRework.replayed, true)
  assert.equal(replayRework.revision, 4)
  assert.equal(replayRework.task.humanReview.history.length, 1)
  await rejectsCode(requestTaskRework(root, id, { expectedRevision: 4, requestId: 'rework-t1', taskId: 't1', note: 'different reason same request id' }), 'idempotency_conflict', 409)

  const raw = await readTeam(root, id)
  assert.equal(raw.tasks[0].status, 'pending')
  assert.equal(raw.tasks[0].attemptId, undefined)
  assert.equal(raw.supervision.revision, 4)
  assert.equal(raw.runtimeControl.revision, 0, 'review and DAG edits do not alter runtime-control pause generations')
  const auditText = JSON.stringify(raw.supervision.audit)
  assert.equal(auditText.includes('CONFIDENTIAL'), false, 'audit is metadata-only')
  assert.equal(auditText.includes('original result text'), false)
  const reviewEvents = raw.supervision.audit.filter((event) => ['edit_task_result', 'accept_task', 'request_rework'].includes(event.action))
  assert.deepEqual(reviewEvents.map((event) => event.action), ['edit_task_result', 'accept_task', 'edit_task_result', 'request_rework'])
  assert.deepEqual(reviewEvents.map((event) => event.revision), [1, 2, 3, 4])
  assert.deepEqual(reviewEvents.map((event) => event.actor), ['human:alice', 'human:alice', 'human:bob', 'human:alice'])
})

test('reassign and revoke revoke the old capability, carry progress, quarantine failed drains and finalize idempotently', async (t) => {
  const root = makeRoot(t)
  const id = 'team-handoff'
  const initial = team(id, [
    task('t1', 'in_progress', { assignee: 'alice', attempt: 3, attemptId: 'att-live-alice', output: 'partial progress from alice', dependencies: [] }),
    task('t2', 'claimed', { assignee: 'bob', attempt: 1, attemptId: 'att-live-bob', output: 'bob is working on t2' }),
  ], { taskSeq: 2 })
  initial.members = [member('alice', 'working'), member('bob', 'working'), member('charlie')]
  await createTeamDir(root, initial)

  const same = await prepareReassignTask(root, id, { expectedRevision: 0, requestId: 'same-owner', taskId: 't1', assignee: 'alice' }, { actor: 'human:alice', now: 5000 })
  assert.equal(same.changed, false)
  assert.equal(same.revision, 0)
  assert.equal(same.quiescence, 'quiescent')
  assert.equal((await readTeam(root, id)).tasks[0].attemptId, 'att-live-alice', 'a no-op reassignment never revokes the capability')

  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 0, taskId: 't1', assignee: 'bob' }), 'member_busy', 409)
  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 0, taskId: 't1', assignee: 'captain' }), 'invalid_assignee', 400)
  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 0, taskId: 't1', assignee: 'charlie', unassign: true }), 'invalid_request', 400)
  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 7, requestId: 'stale-reassign', taskId: 't1', assignee: 'charlie' }), 'supervision_revision_conflict', 409)

  const prep = await prepareReassignTask(root, id, { expectedRevision: 0, requestId: 'handoff-t1', taskId: 't1', assignee: 'charlie', reason: 'alice shift ended' }, { actor: 'human:supervisor', now: 5100 })
  assert.equal(prep.changed, true)
  assert.equal(prep.action, 'reassign_task')
  assert.equal(prep.revision, 1)
  assert.equal(prep.quiescence, 'pending')
  assert.equal(prep.target, 'charlie')
  assert.equal(prep.previousAssignee, 'alice')
  assert.equal(prep.previousMember.name, 'alice')
  assert.equal(prep.previousMember.id, 'mem-alice')
  assert.equal(prep.previousMember.stopping, true)
  assert.equal(prep.previousMember.status, 'working')
  assert.ok(prep.handoffId.length > 0)
  assert.equal(prep.taskId, 't1')
  assert.equal(prep.captainSessionId, 'cap-team-handoff')
  assert.equal(prep.task.status, 'pending')
  assert.equal(prep.task.assignee, 'charlie')
  assert.equal(prep.task.reassigning, true)
  assert.equal(prep.task.attempt, 3)
  assert.equal(prep.task.attemptId, undefined, 'old worker capability is revoked before drain completes')
  assert.equal(prep.task.handoffId, prep.handoffId)
  assert.equal(prep.task.handoffFromMemberId, 'mem-alice')
  assert.deepEqual(prep.task.handoffProgress, { from: 'alice', attempt: 3, to: 'charlie', text: 'partial progress from alice' })
  assert.equal(prep.task.output, undefined)
  let raw = await readTeam(root, id)
  assert.equal(raw.members.find((m) => m.name === 'alice').stopping, true)
  assert.equal(raw.tasks[1].assignee, 'bob')
  assert.equal(raw.tasks[1].attemptId, 'att-live-bob')
  assert.equal(raw.supervision.audit.at(-1).action, 'reassign_task')
  assert.equal(raw.supervision.audit.at(-1).actor, 'human:supervisor')
  assert.equal(JSON.stringify(raw.supervision.audit).includes('alice shift ended'), false, 'reason is not copied into metadata audit')
  const replayPrep = await prepareReassignTask(root, id, { expectedRevision: 0, requestId: 'handoff-t1', taskId: 't1', assignee: 'charlie', reason: 'alice shift ended' }, { actor: 'human:supervisor' })
  assert.equal(replayPrep.replayed, true)
  assert.equal(replayPrep.handoffId, prep.handoffId)
  assert.equal((await readTeam(root, id)).supervision.revision, 1)
  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 1, taskId: 't1', assignee: 'bob' }), 'task_reassigning', 409)
  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 1, taskId: 't2', assignee: 'alice' }), 'member_stopping', 409)

  const stillRunning = await finalizeReassignTask(root, id, { action: 'reassign_task', taskId: 't1', handoffId: prep.handoffId, target: 'charlie', quiescent: false, error: 'alice activation still winding down', requestId: 'handoff-t1', reason: 'alice shift ended', actor: 'human:supervisor', now: 5200 })
  assert.equal(stillRunning.quiescence, 'error')
  assert.equal(stillRunning.error, 'alice activation still winding down')
  assert.equal(stillRunning.revision, 1)
  raw = await readTeam(root, id)
  assert.equal(raw.tasks[0].reassigning, true)
  assert.equal(raw.tasks[0].assignee, 'charlie')
  assert.equal(raw.tasks[0].attemptId, undefined)
  assert.equal(raw.members.find((m) => m.name === 'alice').stopping, true)
  assert.equal(raw.members.find((m) => m.name === 'alice').lastError, 'alice activation still winding down')
  assert.equal(raw.members.find((m) => m.name === 'alice').status, 'working')
  assert.equal(raw.supervision.audit.at(-1).details.resolved, false)
  assert.equal(raw.supervision.revision, 1)

  const done = await finalizeReassignTask(root, id, { action: 'reassign_task', taskId: 't1', handoffId: prep.handoffId, target: 'charlie', quiescent: true, requestId: 'handoff-t1', reason: 'alice shift ended', actor: 'human:supervisor', now: 5300 })
  assert.equal(done.quiescence, 'quiescent')
  assert.equal(done.changed, true)
  assert.equal(done.revision, 1)
  assert.equal(done.task.reassigning, false)
  assert.equal(done.task.assignee, 'charlie')
  assert.equal(done.task.status, 'pending')
  assert.equal(done.task.attemptId, undefined)
  assert.equal(done.task.handoffFromMemberId, undefined)
  assert.equal(done.task.handoffProgress.from, 'alice', 'progress remains available to the new owner')
  assert.equal(done.task.output, 'Reassigned: alice shift ended')
  assert.equal(done.previousMember.stopping, undefined)
  assert.equal(done.previousMember.status, 'idle')
  raw = await readTeam(root, id)
  const alice = raw.members.find((m) => m.name === 'alice')
  assert.equal(alice.stopping, undefined)
  assert.equal(alice.lastError, undefined, 'successful retry clears the supervisor drain error it recorded')
  assert.equal(alice.status, 'idle')
  assert.deepEqual(raw.supervision.audit.slice(-2).map((e) => [e.action, e.details.resolved]), [['reassign_task', false], ['reassign_task', true]])
  assert.equal(raw.supervision.revision, 1)
  const repeatDone = await finalizeReassignTask(root, id, { action: 'reassign_task', taskId: 't1', handoffId: prep.handoffId, target: 'charlie', quiescent: true, requestId: 'handoff-t1', reason: 'alice shift ended', actor: 'human:supervisor', now: 5400 })
  assert.equal(repeatDone.quiescence, 'quiescent')
  assert.equal(repeatDone.handoffId, prep.handoffId)
  // Preparation + one failed drain attempt + one successful retry each append an audit record; idempotent repeats append none.
  assert.equal((await readTeam(root, id)).supervision.audit.filter((e) => e.action === 'reassign_task').length, 3, 'preparation and both drain attempts are audited; the idempotent repeat is not')
  await rejectsCode(finalizeReassignTask(root, id, { action: 'reassign_task', taskId: 't1', handoffId: 'wrong-handoff', target: 'charlie', quiescent: true, requestId: 'new-finalize' }), 'task_handoff_conflict', 409)

  // Revoke the other live task. The old owner remains quarantined until a successful drain.
  const revoke = await prepareReassignTask(root, id, { expectedRevision: 1, requestId: 'revoke-t2', taskId: 't2', unassign: true, reason: 'budget stopped' }, { actor: 'human:supervisor', now: 5500 })
  assert.equal(revoke.action, 'revoke_task')
  assert.equal(revoke.changed, true)
  assert.equal(revoke.revision, 2)
  assert.equal(revoke.target, '')
  assert.equal(revoke.previousAssignee, 'bob')
  assert.equal(revoke.previousMember.name, 'bob')
  assert.equal(revoke.task.status, 'pending')
  assert.equal(revoke.task.assignee, undefined)
  assert.equal(revoke.task.attemptId, undefined)
  assert.equal(revoke.task.reassigning, true)
  assert.equal(revoke.task.attempt, 1)
  assert.deepEqual(revoke.task.handoffProgress, { from: 'bob', attempt: 1, to: 'unassigned', text: 'bob is working on t2' })
  await rejectsCode(prepareReassignTask(root, id, { expectedRevision: 2, requestId: 'revoke-t2-wrong', taskId: 't2', assignee: 'charlie' }), 'task_reassigning', 409)
  const revoked = await finalizeReassignTask(root, id, { action: 'revoke_task', taskId: 't2', handoffId: revoke.handoffId, target: '', quiescent: true, requestId: 'revoke-t2', reason: 'budget stopped', actor: 'human:supervisor', now: 5600 })
  assert.equal(revoked.quiescence, 'quiescent')
  assert.equal(revoked.revision, 2)
  assert.equal(revoked.task.assignee, undefined)
  assert.equal(revoked.task.reassigning, false)
  assert.equal(revoked.task.output, 'Revoked: budget stopped')
  assert.equal(revoked.task.handoffFromMemberId, undefined)
  raw = await readTeam(root, id)
  const bob = raw.members.find((m) => m.name === 'bob')
  assert.equal(bob.stopping, undefined)
  assert.equal(bob.lastError, undefined)
  assert.equal(bob.status, 'idle')
  assert.equal(raw.supervision.revision, 2)
  assert.equal(raw.tasks.find((task) => task.id === 't1').output, 'Reassigned: alice shift ended')
})

test('pause retry clears both member error records, and unknown teams fail with typed errors', async (t) => {
  const root = makeRoot(t)
  const id = 'team-pause-error'
  const initial = team(id, [], {})
  initial.members = [member('alice', 'working')]
  await createTeamDir(root, initial)
  await beginPauseMember(root, id, { expectedRevision: 0, memberName: 'alice', requestId: 'pause-err' }, { now: 100 })
  await finalizePauseMember(root, id, { memberName: 'alice', requestId: 'pause-err', ok: false, error: 'did not stop', now: 150 })
  let raw = await readTeam(root, id)
  assert.equal(raw.members[0].lastError, 'did not stop')
  await finalizePauseMember(root, id, { memberName: 'alice', requestId: 'pause-err', ok: true, now: 200 })
  raw = await readTeam(root, id)
  assert.equal(raw.members[0].lastError, undefined)
  assert.equal(raw.members[0].status, 'idle')
  assert.equal(raw.supervision.members.alice.paused, true)
  await rejectsCode(getSupervisionSnapshot(root, 'no-team'), 'team_not_found', 404)
  await rejectsCode(beginPauseMember(root, id, { expectedRevision: 1, memberName: 'alice', reason: 123 }), 'invalid_request', 400)
})

test('members being handed off are neither assignable nor woken until their drain succeeds', async (t) => {
  const root = makeRoot(t)
  const id = 'team-stopping'
  const initial = team(id, [
    task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-stopping', output: 'alice progress' }),
    task('t2', 'claimed', { assignee: 'bob', attempt: 1, attemptId: 'att-bob' }),
  ], { taskSeq: 2 })
  initial.members = [member('alice', 'working'), member('bob', 'working'), member('charlie')]
  await createTeamDir(root, initial)
  const prep = await prepareReassignTask(root, id, { expectedRevision: 0, requestId: 'handoff-stopping', taskId: 't1', assignee: 'charlie' }, { actor: 'human:alice', now: 6000 })
  assert.equal(prep.changed, true)
  const raw = await readTeam(root, id)
  assert.equal(raw.members.find((m) => m.name === 'alice').stopping, true)
  const unassigned = await addSupervisionTask(root, id, { expectedRevision: 1, requestId: 'add-during-handoff', subject: 'Independent check', description: 'safe to start' }, { actor: 'human:alice', now: 6100 })
  assert.equal(unassigned.taskId, 't3')
  assert.equal(unassigned.task.assignee, undefined)
  assert.deepEqual(unassigned.wakeMembers, ['bob', 'charlie'], 'a draining member must not be woken for fresh work')
  await rejectsCode(addSupervisionTask(root, id, { expectedRevision: 2, subject: 'Assign to draining member', assignee: 'alice' }), 'member_stopping', 409)
  await rejectsCode(editSupervisionTask(root, id, { expectedRevision: 2, taskId: 't3', assignee: 'alice' }), 'member_stopping', 409)
  assert.equal((await readTeam(root, id)).supervision.revision, 2)
  const finished = await finalizeReassignTask(root, id, { action: 'reassign_task', taskId: 't1', handoffId: prep.handoffId, target: 'charlie', quiescent: true, requestId: 'handoff-stopping', actor: 'human:alice', now: 6200 })
  assert.equal(finished.quiescence, 'quiescent')
  assert.equal(finished.revision, 2)
  assert.equal((await readTeam(root, id)).members.find((m) => m.name === 'alice').stopping, undefined)
  const again = await addSupervisionTask(root, id, { expectedRevision: 2, requestId: 'add-after-drain', subject: 'Follow-up', description: 'now assignable' }, { actor: 'human:alice', now: 6300 })
  assert.equal(again.taskId, 't4')
  assert.deepEqual(again.wakeMembers, ['alice', 'bob', 'charlie'])
  const assigned = await editSupervisionTask(root, id, { expectedRevision: 3, requestId: 'assign-after-drain', taskId: 't4', assignee: 'alice' }, { actor: 'human:alice', now: 6400 })
  assert.equal(assigned.changed, true)
  assert.equal(assigned.task.assignee, 'alice')
})
