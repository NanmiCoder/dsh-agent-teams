// t10 resilience: real in-process lock contention, concurrent CAS/request-id
// races, forced termination of a worker after a committed pause intent, and
// fail-closed corruption handling. Real durable team.json; no host network/LLM.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  beginPauseMember, finalizePauseMember, resumeMember, getSupervisionSnapshot,
  editSupervisionTask, addSupervisionTask,
} from '../lib/human-supervision.js'
import { createTeamDir, readTeam, withTeamLock, initialRunningRuntimeControl } from '../lib/state.js'

const OWNER = 'owner-resilience-test'
const WORKER = fileURLToPath(new URL('./fixtures/human-supervision-crash-worker.mjs', import.meta.url))

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-sup-resilience-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  return root
}
function member(name, status = 'idle') { return { id: 'mem-' + name, name, role: 'engineer', status, joinedAt: 1000 } }
function task(id, status = 'pending', extra = {}) { return { id, subject: 'Task ' + id, description: 'Scope ' + id, status, dependencies: [], kind: 'work', createdAt: 1000, updatedAt: 1100, ...extra } }
function team(id, tasks) {
  return {
    id, name: 'Team ' + id, captainSessionId: 'cap-' + id, createdAt: 1000, phase: 'running', taskSeq: tasks.length,
    runtimeControl: initialRunningRuntimeControl(1000, OWNER), members: [member('alice'), member('bob')], tasks,
  }
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

test('withTeamLock serializes same-team supervision work but does not block another team', async t => {
  const root = makeRoot(t)
  await createTeamDir(root, team('lock-team', [task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-lock' })]))
  await createTeamDir(root, team('other-team', [task('o1', 'pending')]))
  let releaseHold
  const gate = new Promise(resolve => { releaseHold = resolve })
  let entered
  const acquired = new Promise(resolve => { entered = resolve })
  const holder = withTeamLock('team:' + root + ':lock-team', async () => { entered(); await gate })
  await acquired
  let settled = false
  const waiting = beginPauseMember(root, 'lock-team', { expectedRevision: 0, requestId: 'held-lock-pause', memberName: 'alice' }, { actor: 'human:test', now: 2000 }).then(result => { settled = true; return result })
  await delay(75)
  assert.equal(settled, false, 'the same-team mutation waits behind the existing lock holder')
  assert.equal((await readTeam(root, 'lock-team')).supervision, undefined, 'no state is written in advance of the lock')
  const other = await beginPauseMember(root, 'other-team', { expectedRevision: 0, requestId: 'other-lock-pause', memberName: 'bob' }, { actor: 'human:test', now: 2100 })
  assert.equal(other.changed, true)
  assert.equal(other.revision, 1)
  assert.equal(settled, false, 'progress on another team does not accidentally release this team lock')
  releaseHold()
  await holder
  const paused = await waiting
  assert.equal(paused.changed, true); assert.equal(paused.paused, true); assert.equal(paused.revision, 1); assert.equal(paused.quiescence, 'pending')
  assert.equal((await readTeam(root, 'lock-team')).runtimeControl.revision, 1)
})

test('concurrent distinct edits with one expected revision have exactly one winner and no lost update', async t => {
  const root = makeRoot(t)
  const id = 'race-team'
  await createTeamDir(root, team(id, [task('t1', 'pending'), task('t2', 'pending', { dependencies: ['t1'] }), task('t3', 'pending')]))
  const attempts = Array.from({ length: 12 }, (_, i) => editSupervisionTask(root, id, {
    expectedRevision: 0, requestId: 'race-edit-' + i, taskId: 't1', subject: 'Winner ' + i,
    priority: ['low', 'normal', 'high', 'urgent'][i % 4],
  }, { actor: 'human:racer-' + i, now: 5000 + i }))
  const settled = await Promise.allSettled(attempts)
  const winners = settled.map((entry, i) => ({ entry, i })).filter(({ entry }) => entry.status === 'fulfilled')
  const losers = settled.map((entry, i) => ({ entry, i })).filter(({ entry }) => entry.status === 'rejected')
  assert.equal(winners.length, 1, 'a single CAS winner')
  assert.equal(losers.length, 11)
  for (const { entry } of losers) {
    const error = entry.reason
    assert.equal(error.code, 'supervision_revision_conflict', String(error.message))
    assert.equal(error.status, 409)
    assert.equal(error.revision, 1)
  }
  const won = winners[0]
  assert.equal(won.entry.value.changed, true)
  assert.equal(won.entry.value.revision, 1)
  assert.equal(won.entry.value.task.subject, 'Winner ' + won.i)
  const raw = await readTeam(root, id)
  assert.equal(raw.supervision.revision, 1)
  assert.equal(raw.supervision.receipts.length, 1, 'losers neither commit a receipt nor overwrite the winner')
  assert.equal(raw.supervision.audit.filter(event => event.action === 'edit_task').length, 1)
  assert.equal(raw.tasks.find(item => item.id === 't1').subject, 'Winner ' + won.i)
  assert.equal(raw.tasks.find(item => item.id === 't1').priority, ['low', 'normal', 'high', 'urgent'][won.i % 4])
  assert.equal(raw.tasks.find(item => item.id === 't2').dependencies[0], 't1', 'graph untouched by losing actors')
  assert.deepEqual(raw.tasks.find(item => item.id === 't3'), task('t3', 'pending'))
  const snapshot = await getSupervisionSnapshot(root, id)
  assert.equal(snapshot.revision, 1)
  assert.equal(snapshot.audit.length, 1)
  // A later caller using the now-current revision makes forward progress.
  const next = await editSupervisionTask(root, id, { expectedRevision: 1, requestId: 'after-race', taskId: 't3', priority: 'urgent' }, { actor: 'human:after', now: 6000 })
  assert.equal(next.revision, 2); assert.equal(next.changed, true)
})

test('concurrent retries of one request id both resolve from one committed receipt and mutate once', async t => {
  const root = makeRoot(t)
  const id = 'dedupe-team'
  await createTeamDir(root, team(id, [task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-dedupe' })]))
  const input = { expectedRevision: 0, requestId: 'same-pause', memberName: 'alice', reason: 'simultaneous operator retry' }
  const options = { actor: 'human:same', now: 7000 }
  const results = await Promise.all([beginPauseMember(root, id, input, options), beginPauseMember(root, id, input, options), beginPauseMember(root, id, input, options)])
  assert.equal(results.filter(result => result.replayed === true).length, 2)
  assert.equal(results.filter(result => result.replayed !== true).length, 1)
  for (const result of results) {
    assert.equal(result.changed, true); assert.equal(result.revision, 1); assert.equal(result.paused, true); assert.equal(result.quiescence, 'pending')
  }
  let raw = await readTeam(root, id)
  assert.equal(raw.supervision.revision, 1)
  assert.equal(raw.runtimeControl.revision, 1, 'runtime control is bumped only by the first mutation')
  assert.equal(raw.supervision.audit.filter(event => event.action === 'pause_member').length, 1)
  assert.equal(raw.supervision.receipts.length, 1)
  // A second worker process (below) will finalize the same receipt. Here verify
  // conflicting reuse of the id is rejected without touching the committed result.
  await assert.rejects(beginPauseMember(root, id, { ...input, memberName: 'bob' }, options), error => error.code === 'idempotency_conflict' && error.status === 409)
  raw = await readTeam(root, id)
  assert.equal(raw.supervision.revision, 1)
  assert.deepEqual(Object.keys(raw.supervision.members), ['alice'])
})

test('forced worker termination after a committed pause intent leaves durable state a fresh process can finalize and resume', async t => {
  const root = makeRoot(t)
  const id = 'crash-team'
  await createTeamDir(root, team(id, [task('t1', 'in_progress', { assignee: 'alice', attempt: 1, attemptId: 'att-crash' }), task('t2', 'pending', { assignee: 'bob' })]))
  const child = spawn(process.execPath, [WORKER, root, id], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL') } catch { /* already gone */ } } })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  const ready = await new Promise((resolve, reject) => {
    let stdout = ''
    const timer = setTimeout(() => reject(new Error('crash worker did not report committed pause; stderr=' + stderr)), 10000)
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
      const newline = stdout.indexOf('\n')
      if (newline < 0) return
      clearTimeout(timer)
      try { resolve(JSON.parse(stdout.slice(0, newline))) } catch (error) { reject(error) }
    })
    exited.then(({ code, signal }) => { if (!stdout.includes('\n')) { clearTimeout(timer); reject(new Error('worker exited before reporting: code=' + code + ' signal=' + signal + ' stderr=' + stderr)) } })
  })
  assert.equal(ready.pid, child.pid)
  assert.equal(ready.result.changed, true); assert.equal(ready.result.paused, true); assert.equal(ready.result.quiescence, 'pending'); assert.equal(ready.result.revision, 1)
  // Real forced termination: no finally block, no graceful shutdown in the worker.
  child.kill('SIGKILL')
  const termination = await exited
  assert.notEqual(child.exitCode === null && child.signalCode === null, true, 'worker process is gone: ' + JSON.stringify(termination))

  let raw = await readTeam(root, id)
  assert.equal(raw.supervision.members.alice.paused, true)
  assert.equal(raw.supervision.members.alice.readmitOnResume, true)
  assert.equal(raw.supervision.members.alice.pausedBy, 'human:crash-test')
  assert.equal(raw.supervision.members.alice.reason, 'durable pause before forced termination')
  assert.equal(raw.runtimeControl.revision, 1)
  assert.equal(JSON.parse(raw.supervision.receipts[0].response).quiescence, 'pending', 'the interrupted drain remains visibly pending, not falsely confirmed')
  assert.equal(raw.tasks[0].attemptId, 'att-crash')
  let snapshot = await getSupervisionSnapshot(root, id)
  assert.equal(snapshot.revision, 1); assert.deepEqual(snapshot.pausedMembers, ['alice']); assert.deepEqual(snapshot.readiness.t2.unsatisfiedDependencies, [])
  // A different live process (the test runner) confirms quiescence and resumes.
  const finalized = await finalizePauseMember(root, id, { memberName: 'alice', requestId: 'crash-pause', ok: true, now: 9500 })
  assert.equal(finalized.quiescence, 'quiescent'); assert.equal(finalized.revision, 1)
  const resumed = await resumeMember(root, id, { expectedRevision: 1, requestId: 'after-crash-resume', memberName: 'alice', reason: 'review done after restart' }, { actor: 'human:crash-test', now: 9600 })
  assert.equal(resumed.changed, true); assert.equal(resumed.revision, 2); assert.equal(resumed.paused, false); assert.equal(resumed.shouldWake, true); assert.deepEqual(resumed.wakeMembers, ['alice'])
  raw = await readTeam(root, id)
  assert.equal(raw.runtimeControl.revision, 2)
  assert.equal(raw.supervision.members.alice.paused, false)
  assert.equal(raw.supervision.members.alice.resumedAt, 9600)
  assert.equal(JSON.parse(raw.supervision.receipts[0].response).quiescence, 'quiescent')
  // Replaying the dead worker's original request returns the completed durable
  // record; it must not re-pause the member or roll the revision back.
  const replay = await beginPauseMember(root, id, { expectedRevision: 0, requestId: 'crash-pause', memberName: 'alice', reason: 'durable pause before forced termination' }, { actor: 'human:crash-test', now: 9000 })
  assert.equal(replay.replayed, true); assert.equal(replay.paused, true); assert.equal(replay.quiescence, 'quiescent'); assert.equal(replay.revision, 1)
  snapshot = await getSupervisionSnapshot(root, id)
  assert.equal(snapshot.revision, 2); assert.deepEqual(snapshot.pausedMembers, [])
  assert.equal(snapshot.members.find(m => m.name === 'alice').paused, false)
  assert.equal(snapshot.audit.filter(event => event.action === 'pause_member').length, 1, 'the replay after recovery does not forge a second pause')
  // Pending work can continue in the recovered revision.
  const added = await addSupervisionTask(root, id, { expectedRevision: 2, requestId: 'post-crash-work', subject: 'Continue after restart', description: 'durable graph edit' }, { actor: 'human:crash-test', now: 9700 })
  assert.equal(added.changed, true); assert.equal(added.revision, 3); assert.equal(added.taskId, 't3')
})

test('a corrupted team record fails closed and is not overwritten by a supervision mutation', async t => {
  const root = makeRoot(t)
  const id = 'corrupt-team'
  await createTeamDir(root, team(id, [task('t1', 'pending')]))
  const file = join(root, id, 'team.json')
  const original = readFileSync(file, 'utf8')
  const truncated = original.slice(0, Math.max(1, Math.floor(original.length / 2)))
  writeFileSync(file, truncated)
  await assert.rejects(editSupervisionTask(root, id, { expectedRevision: 0, requestId: 'on-corrupt', taskId: 't1', subject: 'must not land' }, { actor: 'human:test', now: 8000 }), error => error instanceof SyntaxError)
  await assert.rejects(getSupervisionSnapshot(root, id), error => error instanceof SyntaxError)
  assert.equal(readFileSync(file, 'utf8'), truncated, 'failed read never rewrites or fabricates state')
  writeFileSync(file, original)
  const snapshot = await getSupervisionSnapshot(root, id)
  assert.equal(snapshot.revision, 0)
  assert.equal(snapshot.tasks[0].subject, 'Task t1')
})
