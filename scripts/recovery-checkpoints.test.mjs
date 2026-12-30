// Crash-safe checkpoint contract: atomic sidecars, whitelist projection, quarantine and reconciliation.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, readdir, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTeamDir, readTeam, writeTeam, appendMailbox, PROCESS_RUNTIME_OWNER_ID } from '../lib/state.js'
import { resumeTeamWork } from '../lib/runtime-control.js'
import { RECOVERY_CHECKPOINT_FILE, RECOVERY_CHECKPOINT_SCHEMA, checkpointPath, parseRecoveryEnvelope, readRecoveryCheckpoint, persistRecoveryCheckpoint, reconcileRecoveryCheckpoint, recoveryFileExists } from '../lib/recovery-checkpoints.js'

const now = Date.now()
const exists = async (file) => access(file).then(() => true, () => false)
async function world(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-recovery-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  return { workspace, stateRoot: join(workspace, '.agent-teams') }
}
function fixture() {
  const token = 'A'.repeat(32)
  return { token, team: {
    id: 'alpha', name: 'Alpha', description: 'SECRET_TEAM_GOAL', captainSessionId: 'captain-1', createdAt: now,
    profile: { name: 'secret-profile', description: 'SECRET_PROFILE_DESCRIPTION', executionPrompt: 'SECRET_PROFILE_PROMPT', taskPlanning: 'seed' },
    members: [
      { id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', executionPrompt: 'SECRET_MEMBER_INSTRUCTION', joinedAt: now, status: 'working' },
      { id: 'child-b', name: 'bob', role: 'reviewer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: 'idle' },
    ],
    tasks: [
      { id: 't1', subject: 'SECRET_COMPLETED_SUBJECT', description: 'SECRET_COMPLETED_DESCRIPTION', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-done', handoffId: 'handoff-done', output: 'SECRET_OUTPUT', verdict: 'pass', findings: [{ id: 'f1', severity: 'low', problem: 'SECRET_FINDING_TEXT', requiredFix: 'SECRET_FIX_REQUIRED' }], changedPaths: ['SECRET_FILE_PATH'], acceptanceResults: [{ criterion: 'SECRET_CRITERION', status: 'passed', evidence: 'SECRET_EVIDENCE' }], commandsRun: [{ command: 'SECRET_COMMAND', status: 'passed' }], createdAt: now, updatedAt: now },
      { id: 't2', subject: 'Cancelled task', status: 'cancelled', assignee: 'alice', dependencies: [], attempt: 1, output: 'SECRET_CANCELLED_REASON', createdAt: now, updatedAt: now },
      { id: 't3', subject: 'SECRET_LIVE_SUBJECT', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 2, attemptId: 'att-live', handoffId: 'handoff-live', output: 'SECRET_LIVE_OUTPUT', createdAt: now, updatedAt: now },
      { id: 't4', subject: 'SECRET_READY_SUBJECT', status: 'pending', assignee: 'bob', dependencies: ['t1'], attempt: 0, retryAfter: now + 60000, retryCount: 1, retryReason: 'SECRET_RETRY_REASON', createdAt: now, updatedAt: now },
      { id: 't5', subject: 'Blocked task', status: 'pending', assignee: 'bob', dependencies: ['t3'], attempt: 0, createdAt: now, updatedAt: now },
    ],
    taskSeq: 5, phase: 'running',
    runtimeControl: { status: 'paused', revision: 7, epoch: 4, ownerId: PROCESS_RUNTIME_OWNER_ID, updatedAt: now, pausedAt: now, resume: { requestId: 'SECRET_REQUEST_ID', epoch: 4, createdAt: now, eligibleMemberNames: ['alice'], startedMemberNames: [], taskFencingTokens: { t3: { attemptId: 'att-live', token } } } },
    controlReceipts: [{ requestId: 'SECRET_RECEIPT_ID', action: 'message', fingerprint: 'f'.repeat(64), createdAt: now, response: '{"secret":"SECRET_RECEIPT_RESPONSE"}' }],
    lastHostEventCursor: { type: 'agent/status', memberId: 'child-a', status: 'working', sequence: 9, consumedAt: now },
  } }
}

test('checkpoint is a checksummed metadata-only projection with mailbox delivery ledger and host cursor', async (t) => {
  const w = await world(t); const f = fixture()
  await createTeamDir(w.stateRoot, f.team)
  await appendMailbox(w.stateRoot, 'alpha', 'captain', { id: 'm1', from: 'alice', to: 'captain', content: 'SECRET_MAIL_CONTENT_ONE', ts: now, deliveredAt: now, sourceTaskId: 't3', sourceAttemptId: 'att-live', sourceTaskStatus: 'in_progress' })
  await appendMailbox(w.stateRoot, 'alpha', 'alice', { id: 'm2', from: 'captain', to: 'alice', content: 'SECRET_MAIL_CONTENT_TWO', ts: now + 1, taskId: 't3', attemptId: 'att-live', requestId: 'SECRET_MAIL_REQUEST_ID', deliveryClaimedAt: now + 2 })
  await writeTeam(w.stateRoot, f.team)
  const raw = await readFile(checkpointPath(w.stateRoot, 'alpha'), 'utf8')
  for (const secret of ['SECRET_TEAM_GOAL', 'SECRET_PROFILE', 'SECRET_MEMBER_INSTRUCTION', 'SECRET_COMPLETED', 'SECRET_OUTPUT', 'SECRET_FINDING', 'SECRET_FIX_REQUIRED', 'SECRET_FILE_PATH', 'SECRET_CRITERION', 'SECRET_EVIDENCE', 'SECRET_COMMAND', 'SECRET_CANCELLED_REASON', 'SECRET_LIVE', 'SECRET_READY', 'SECRET_RETRY_REASON', 'SECRET_REQUEST_ID', 'SECRET_RECEIPT', 'SECRET_MAIL', f.token]) {
    assert.ok(!raw.includes(secret), 'checkpoint leaked ' + secret)
  }
  for (const forbidden of ['"content"', '"output"', '"executionPrompt"', '"token"', '"response"', '"findings"', '"subject"']) assert.ok(!raw.includes(forbidden), 'unexpected field ' + forbidden)
  const parsed = parseRecoveryEnvelope(raw); assert.equal(parsed.ok, true, JSON.stringify(parsed))
  const cp = parsed.checkpoint
  assert.equal(cp.schema, RECOVERY_CHECKPOINT_SCHEMA); assert.equal(cp.version, 1); assert.equal(cp.teamId, 'alpha'); assert.equal(cp.generation, 2)
  assert.deepEqual(cp.frontier.completedTaskIds, ['t1']); assert.deepEqual(cp.frontier.cancelledTaskIds, ['t2']); assert.deepEqual(cp.frontier.openAttemptTaskIds, ['t3']); assert.deepEqual(cp.frontier.readyTaskIds, ['t4'])
  const t3 = cp.frontier.tasks.find(x => x.taskId === 't3'); assert.equal(t3.attempt, 2); assert.equal(t3.attemptId, 'att-live'); assert.equal(t3.handoffId, 'handoff-live')
  assert.equal(cp.frontier.tasks.find(x => x.taskId === 't4').retrying, true); assert.equal(cp.frontier.tasks.find(x => x.taskId === 't4').retryAfter, now + 60000)
  assert.equal(cp.members[0].continuationHandle, 'session:child-a'); assert.equal(cp.members[0].hasRuntimeSetup, false); assert.equal(cp.members[1].stopping, false)
  assert.deepEqual(cp.mailboxLedger.map(x => [x.messageId, x.mailbox, x.state]), [['m2','alice','claimed'], ['m1','captain','delivered']]); assert.equal(cp.mailboxLedger[0].leaseUntil, now + 2 + 60000)
  assert.equal(cp.lastConsumedHostEventCursor.sequence, 9)
  const names = await readdir(join(w.stateRoot, 'alpha')); assert.equal(names.some(x => x.endsWith('.tmp')), false)
})

test('tampered or unsupported checkpoint is quarantined without touching recoverable team state; retention is bounded', async (t) => {
  const w = await world(t); const f = fixture()
  await createTeamDir(w.stateRoot, f.team)
  const teamPath = join(w.stateRoot, 'alpha', 'team.json'); const before = await readFile(teamPath, 'utf8')
  const path = checkpointPath(w.stateRoot, 'alpha'); const raw = await readFile(path, 'utf8')
  const altered = raw.replace('"completedTaskIds":["t1"]', '"completedTaskIds":["t1","t3"]'); assert.notEqual(altered, raw)
  await writeFile(path, altered, 'utf8')
  const parsed = parseRecoveryEnvelope(altered); assert.equal(parsed.ok, false); assert.match(parsed.reason, /checksum mismatch/)
  // Read-only inspection reports and quarantines the sidecar, retaining its bytes for forensics.
  const inspected = await readRecoveryCheckpoint(w.stateRoot, 'alpha'); assert.equal(inspected.status, 'quarantined'); assert.match(inspected.reason, /checksum mismatch/); assert.ok(inspected.quarantinePath); assert.equal(await readFile(inspected.quarantinePath, 'utf8'), altered)
  assert.equal(await exists(path), false); assert.equal(await readFile(teamPath, 'utf8'), before)
  const disk = await readTeam(w.stateRoot, 'alpha'); assert.deepEqual(disk.tasks.filter(x => x.status === 'completed').map(x => x.id), ['t1']); assert.equal(disk.tasks.find(x => x.id === 't3').status, 'in_progress')
  const rebuilt = await reconcileRecoveryCheckpoint(w.stateRoot, disk); assert.equal(rebuilt.status, 'valid'); assert.deepEqual(rebuilt.checkpoint.frontier.completedTaskIds, ['t1']); assert.equal(rebuilt.checkpoint.generation, 1, 'a quarantined predecessor is never reused as a valid generation')
  // Repeated damage only prunes old quarantine artifacts, never current team state or a valid sidecar.
  for (let i = 0; i < 4; i++) { await writeFile(path, '{broken-' + i, 'utf8'); const p = await persistRecoveryCheckpoint(w.stateRoot, disk); assert.equal(p.status, 'valid') }
  const artifacts = (await readdir(join(w.stateRoot, 'alpha'))).filter(x => x.startsWith(RECOVERY_CHECKPOINT_FILE + '.') && !x.endsWith('.tmp')); assert.equal(artifacts.length, 2)
  // An old, unsupported envelope is quarantined as such and synthesized from authoritative team.json.
  await writeFile(path, JSON.stringify({ version: 0, algorithm: 'sha256', checksum: '0'.repeat(64), checkpoint: { schema: 'old' } }), 'utf8')
  const migrated = await reconcileRecoveryCheckpoint(w.stateRoot, disk); assert.equal(migrated.status, 'valid'); assert.match(migrated.reason, /unsupported/)
  assert.ok(migrated.quarantinePath && await readFile(migrated.quarantinePath, 'utf8').then(x => x.includes('"version":0'))); assert.equal(await readFile(teamPath, 'utf8'), before)
})

test('a crash between team.json and sidecar yields stale detection and rebuild; fresh mailbox ledger is observed', async (t) => {
  const w = await world(t); const f = fixture()
  await createTeamDir(w.stateRoot, f.team)
  const path = checkpointPath(w.stateRoot, 'alpha'); const initial = parseRecoveryEnvelope(await readFile(path, 'utf8')).checkpoint; assert.equal(initial.generation, 1)
  const advanced = structuredClone(f.team); advanced.tasks.find(x => x.id === 't4').status = 'completed'; advanced.tasks.find(x => x.id === 't4').attemptId = 'att-new'; advanced.updatedAt = now + 10
  // Simulate a process dying after the atomic team.json rename and before the checkpoint rename.
  await writeFile(join(w.stateRoot, 'alpha', 'team.json'), JSON.stringify(advanced, null, 2), 'utf8')
  const readOnly = await readRecoveryCheckpoint(w.stateRoot, 'alpha'); assert.equal(readOnly.status, 'valid'); assert.equal(readOnly.checkpoint.generation, 1)
  const stale = await reconcileRecoveryCheckpoint(w.stateRoot, await readTeam(w.stateRoot, 'alpha')); assert.equal(stale.status, 'stale'); assert.match(stale.reason, /older than authoritative/)
  assert.equal(stale.checkpoint.generation, 2); assert.deepEqual(stale.checkpoint.frontier.completedTaskIds, ['t1','t4']); assert.deepEqual(stale.checkpoint.frontier.readyTaskIds, [])
  assert.equal((await readdir(join(w.stateRoot, 'alpha'))).filter(x => /corrupt|mismatch|unsupported/.test(x)).length, 0)
  await appendMailbox(w.stateRoot, 'alpha', 'bob', { id: 'm3', from: 'captain', to: 'bob', content: 'SECRET_NEW_MAIL', ts: now + 20, taskId: 't5', attemptId: 'att-b5' })
  const mailboxChanged = await reconcileRecoveryCheckpoint(w.stateRoot, await readTeam(w.stateRoot, 'alpha')); assert.equal(mailboxChanged.status, 'stale'); assert.equal(mailboxChanged.checkpoint.generation, 3)
  assert.deepEqual(mailboxChanged.checkpoint.mailboxLedger.map(x => [x.messageId, x.state]), [['m3','queued']])
})

test('legacy teams without checkpoint metadata remain readable and receive a synthesized checkpoint', async (t) => {
  const w = await world(t); const f = fixture()
  await createTeamDir(w.stateRoot, f.team)
  const legacy = structuredClone(f.team); delete legacy.runtimeControl; delete legacy.lastHostEventCursor; delete legacy.controlReceipts
  for (const task of legacy.tasks) { delete task.retryAfter; delete task.retryCount }
  const teamPath = join(w.stateRoot, 'alpha', 'team.json'); await writeFile(teamPath, JSON.stringify(legacy, null, 2), 'utf8'); await rm(checkpointPath(w.stateRoot, 'alpha'))
  const before = await readFile(teamPath, 'utf8'); const read = await readTeam(w.stateRoot, 'alpha'); assert.equal(read.id, 'alpha'); assert.equal(read.runtimeControl, undefined); assert.equal(read.lastHostEventCursor, undefined)
  assert.equal(await exists(checkpointPath(w.stateRoot, 'alpha')), false, 'reading team state has no write side effect')
  const synthesized = await reconcileRecoveryCheckpoint(w.stateRoot, read); assert.equal(synthesized.status, 'valid'); assert.match(synthesized.reason, /legacy team has no checkpoint/); assert.equal(synthesized.checkpoint.generation, 1)
  assert.equal(synthesized.checkpoint.lastConsumedHostEventCursor, null); assert.deepEqual(synthesized.checkpoint.frontier.openAttemptTaskIds, ['t3']); assert.equal(await readFile(teamPath, 'utf8'), before)
})

function coldAgent(id, status, workspace) {
  return { id, status, options: { provider: 'deepseek-official', model: 'deepseek-chat' }, steers: [], canceled: 0,
    session: { header: { cwd: workspace, seedLength: 0 }, events: [], append(type, data) { this.events.push({ type, data }) }, requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }) },
    cancel() { this.canceled += 1; this.status = 'idle' }, steer(message) { this.steers.push(message) }, whenIdle: async () => {},
  }
}
function coldContext(agents, workspace) {
  const warnings = []
  return { warnings, logger: { warn: (m) => warnings.push(m), debug() {}, info() {} }, get: () => undefined, agents: { get: id => agents.find(a => a.id === id), list: () => agents }, sessions: { flush: async () => true } }
}

test('cold resume preserves completed/cancelled work, revives each open attempt once, rotates fences after interrupted resume and replays idempotently', async (t) => {
  const w = await world(t); const f = fixture()
  const raw = structuredClone(f.team)
  raw.runtimeControl = { status: 'running', revision: 7, epoch: 4, ownerId: 'dead-process-before-restart', updatedAt: now }
  delete raw.controlReceipts
  await createTeamDir(w.stateRoot, raw)
  // A brand new process context: only the durable team directory was carried across.
  const captain = coldAgent('captain-1', 'running', w.workspace)
  const alice = coldAgent('child-a', 'idle', w.workspace)
  const bob = coldAgent('child-b', 'idle', w.workspace)
  const ctx = coldContext([captain, alice, bob], w.workspace)
  const events = { cleared: [], parked: [], kicked: [] }
  const scheduler = { clearParkedAttempt: id => events.cleared.push(id), parkAttempt: (id, attemptId) => events.parked.push([id, attemptId]), kickTeam: async (_ws, id) => { events.kicked.push(id) }, kickMember: async () => {} }
  const dispatched = []
  const dispatchMember = async (_cap, teamId, memberName, text, _signal, mode, attemptId) => { dispatched.push({ teamId, memberName, text, mode, attemptId }); return true }
  const firstMap = new Map()
  const first = await resumeTeamWork({ ctx, scheduler, dispatchMember, stateRoot: w.stateRoot, teamId: 'alpha', captain, expectedRevision: 7, requestId: 'resume-after-crash', inFlightResumes: firstMap })
  assert.equal(first.ok, true, JSON.stringify(first)); assert.equal(first.status, 'running'); assert.deepEqual(first.resumedMembers, ['alice'])
  assert.equal(dispatched.length, 1); assert.equal(dispatched[0].memberName, 'alice'); assert.equal(dispatched[0].attemptId, 'att-live'); assert.equal(dispatched[0].mode, 'queue')
  assert.match(dispatched[0].text, /Continue your open task t3/); assert.match(dispatched[0].text, /in-flight tool effect may have been applied/); assert.match(dispatched[0].text, /fencing_token=/)
  const token1 = dispatched[0].text.match(/fencing_token=([A-Za-z0-9_-]+)/)[1]; assert.notEqual(token1, f.token); assert.ok(token1.length >= 24)
  assert.deepEqual(events.cleared, ['child-a']); assert.deepEqual(events.parked, [['child-a', 'att-live']]); assert.deepEqual(events.kicked, ['alpha']); assert.equal(captain.steers.length, 1); assert.equal(alice.canceled, 0)
  let after1 = await readTeam(w.stateRoot, 'alpha')
  assert.equal(after1.runtimeControl.ownerId, PROCESS_RUNTIME_OWNER_ID); assert.equal(after1.runtimeControl.epoch, 5); assert.deepEqual(after1.runtimeControl.resume.startedMemberNames, ['alice'])
  assert.deepEqual(after1.runtimeControl.resume.taskFencingTokens, { t3: { attemptId: 'att-live', token: token1 } })
  const checkpoint1 = (await readRecoveryCheckpoint(w.stateRoot, 'alpha')); assert.equal(checkpoint1.status, 'valid'); assert.equal(JSON.stringify(checkpoint1.checkpoint).includes(token1), false, 'fence capability is never checkpointed')
  assert.equal(after1.tasks.find(x => x.id === 't1').status, 'completed'); assert.equal(after1.tasks.find(x => x.id === 't1').output, 'SECRET_OUTPUT'); assert.equal(after1.tasks.find(x => x.id === 't1').attemptId, 'att-done')
  assert.equal(after1.tasks.find(x => x.id === 't2').status, 'cancelled'); assert.equal(after1.tasks.find(x => x.id === 't2').attemptId, undefined)
  assert.equal(after1.tasks.find(x => x.id === 't3').attemptId, 'att-live'); assert.equal(after1.tasks.find(x => x.id === 't3').attempt, 2); assert.equal(after1.tasks.find(x => x.id === 't4').status, 'pending')
  // Exact retry and a fresh request are idempotent while running; neither reruns or queues another wake.
  for (const [map, requestId] of [[firstMap, 'resume-after-crash'], [new Map(), 'resume-again-while-running']]) {
    const replay = await resumeTeamWork({ ctx, scheduler, dispatchMember, stateRoot: w.stateRoot, teamId: 'alpha', captain, requestId, inFlightResumes: map })
    assert.equal(replay.ok, true); assert.equal(replay.status, 'already_running'); assert.equal(dispatched.length, 1); assert.equal(events.kicked.length, 1); assert.equal(captain.steers.length, 1)
  }
  // Simulate a second process dying mid-resume after it recorded started receipts but before finalization.
  const interrupted = structuredClone(after1)
  interrupted.runtimeControl = { status: 'resuming', revision: after1.runtimeControl.revision + 1, epoch: after1.runtimeControl.epoch, ownerId: 'dead-process-mid-resume', updatedAt: now + 100, resume: { requestId: 'dead-request', epoch: after1.runtimeControl.epoch, createdAt: now + 100, eligibleMemberNames: ['alice'], startedMemberNames: ['alice'], taskFencingTokens: { t3: { attemptId: 'att-live', token: token1 } } } }
  await writeTeam(w.stateRoot, interrupted)
  const secondMap = new Map()
  const second = await resumeTeamWork({ ctx, scheduler, dispatchMember, stateRoot: w.stateRoot, teamId: 'alpha', captain, requestId: 'resume-interrupted', inFlightResumes: secondMap })
  assert.equal(second.ok, true, JSON.stringify(second)); assert.equal(second.status, 'running'); assert.equal(second.epoch, after1.runtimeControl.epoch, 'interrupted resume keeps its fencing epoch')
  assert.equal(dispatched.length, 2, 'the unfinished attempt is revived exactly once by the new process'); assert.equal(dispatched[1].memberName, 'alice'); assert.equal(dispatched[1].attemptId, 'att-live'); assert.equal(dispatched[1].mode, 'queue')
  const token2 = dispatched[1].text.match(/fencing_token=([A-Za-z0-9_-]+)/)[1]; assert.notEqual(token2, token1, 'old turns receive a superseded capability')
  assert.equal(events.kicked.length, 2); assert.equal(captain.steers.length, 2)
  const after2 = await readTeam(w.stateRoot, 'alpha')
  assert.deepEqual(after2.runtimeControl.resume.taskFencingTokens, { t3: { attemptId: 'att-live', token: token2 } }); assert.equal(after2.runtimeControl.status, 'running')
  assert.equal(after2.tasks.find(x => x.id === 't3').attempt, 2); assert.equal(after2.tasks.find(x => x.id === 't3').attemptId, 'att-live'); assert.equal(after2.tasks.find(x => x.id === 't3').status, 'in_progress')
  for (const id of ['t1', 't2']) assert.deepEqual(after2.tasks.find(x => x.id === id), after1.tasks.find(x => x.id === id))
  const replay2 = await resumeTeamWork({ ctx, scheduler, dispatchMember, stateRoot: w.stateRoot, teamId: 'alpha', captain, requestId: 'resume-interrupted', inFlightResumes: secondMap })
  assert.equal(replay2.ok, true); assert.equal(replay2.status, 'already_running'); assert.equal(dispatched.length, 2); assert.equal(events.kicked.length, 2)
})
