import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BACKGROUND_EXIT, BACKGROUND_SUPERVISOR_FORMAT, BackgroundError, BackgroundSupervisor,
  backgroundLogPath, backgroundLogsDir, backgroundStateDir, backgroundStorePath,
  readBackgroundLog, startWatchdog,
} from '../lib/background-supervisor.js'
import { openDurableStateStore } from '../lib/durable-state.js'

const MODULE_ENTRY = fileURLToPath(new URL('../lib/background-supervisor.js', import.meta.url))
const EXECUTOR = fileURLToPath(new URL('./fixtures/background-supervisor-executor.mjs', import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(check, label, timeoutMs = 10000, pollMs = 20) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
    await sleep(pollMs)
  }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

function readLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0)
}

// run status becomes terminal immediately before the worker unwinds its finally block; wait for that real process cleanup before counting dispose calls.
async function waitForDisposeLines(supervisor, count, timeoutMs = 5000) {
  return waitFor(() => {
    const lines = readLines(dirname(supervisor.storeFile) + '/dispose.log')
    return lines.length >= count ? lines : undefined
  }, 'at least ' + String(count) + ' worker dispose record(s)', timeoutMs)
}

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-bg-'))
  const supervisor = new BackgroundSupervisor({ stateRoot: root, ...options })
  const pids = new Set()
  t.after(async () => {
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ } }
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let alive = false
      try {
        for (const run of supervisor.listRuns()) { if (run.lease?.active === true && run.lease.pid !== process.pid && processAlive(run.lease.pid)) { alive = true; try { process.kill(run.lease.pid, 'SIGKILL') } catch { /* raced */ } } }
      } catch { break }
      if (!alive) break
      await sleep(20)
    }
    try { supervisor.close() } catch { /* already closed */ }
    await sleep(80)
    try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows may briefly retain an exited worker handle */ }
  })
  return { root, supervisor, pids }
}

function approve(overrides = {}) {
  return { approvalId: 'apr_test_001', approvedBy: 'human:alice', scope: 'test plan rev 1', approvedAt: Date.now(), ...overrides }
}

function baseInput(root, steps, overrides = {}) {
  return {
    teamId: 'team-bg-test', title: 'Detached test run', approval: approve(), executor: EXECUTOR,
    steps, heartbeatMs: 60, leaseMs: 900, stallAfterMs: 360, ...overrides,
  }
}

function appendStep(stepId, file, text, extra = {}) {
  return { stepId, payload: { action: 'append', file, text, ...extra } }
}

function sleepStep(stepId, startFile, waitMs, extra = {}) {
  return { stepId, payload: { action: 'sleep', startFile, waitMs, ...extra } }
}

const effectError = (run, predicate) => run instanceof BackgroundError && predicate(run.code)

test('detached worker completes after supervisor closes, persists completion, disposes once, and timer watchdog emits digests', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const effects = join(root, 'effects.txt')
  const steps = [appendStep('first', effects, 'one', { delayMs: 180 }), appendStep('second', effects, 'two')]
  const started = supervisor.startRun(baseInput(root, steps))
  pids.add(started.worker.pid)
  assert.equal(started.worker.detached, true)
  assert.notEqual(started.worker.pid, process.pid)
  assert.equal(started.run.status, 'queued')
  const runId = started.run.runId
  supervisor.close()
  const lines = await waitFor(() => { const value = readLines(effects); return value.length === 2 ? value : undefined }, 'effects after control plane close')
  assert.deepEqual(lines, ['one', 'two'])
  const reopened = new BackgroundSupervisor({ stateRoot: root })
  const done = await reopened.waitForRun(runId, { status: 'completed', timeoutMs: 8000 })
  assert.equal(done.completedSteps, 2)
  assert.equal(done.cursorIndex, 2)
  assert.equal(done.workerStarts, 1)
  assert.equal(done.lease.active, false)
  assert.equal(done.lease.releaseReason, 'completed')
  const recorded = reopened.listSteps(runId)
  assert.deepEqual(recorded.map(step => [step.stepId, step.status, step.attempts]), [['first', 'completed', 1], ['second', 'completed', 1]])
  assert.equal(recorded[0].result.pid, started.worker.pid)
  const eventTypes = reopened.listEvents({ runId }).map(event => event.type)
  for (const expected of ['run_created', 'worker_spawned', 'lease_acquired', 'run_started', 'step_started', 'step_completed', 'lease_released', 'run_completed']) assert.ok(eventTypes.includes(expected), 'missing event ' + expected)
  const disposed = await waitForDisposeLines(reopened, 1)
  assert.equal(disposed.length, 1, 'executor.dispose must run exactly once for one worker')
  assert.ok(disposed[0].startsWith(started.worker.workerId + ' '))
  const log = readBackgroundLog(root, runId, { maxBytes: 65536 })
  assert.ok(log.content.includes('appended effect'))
  assert.equal(log.content.trim().split('\n').length, 2)
  assert.equal(reopened.snapshot().format, BACKGROUND_SUPERVISOR_FORMAT)
  reopened.close()

  const timerRoot = mkdtempSync(join(tmpdir(), 'agentteams-bg-timer-'))
  const timerSupervisor = new BackgroundSupervisor({ stateRoot: timerRoot })
  t.after(() => { try { timerSupervisor.close() } catch { /* closed */ } ; rmSync(timerRoot, { recursive: true, force: true }) })
  const ticks = []
  const errors = []
  const watchdog = startWatchdog(timerSupervisor, { intervalMs: 25, digestIntervalMs: 0, maxTicks: 2, onTick: tick => ticks.push(tick), onError: error => errors.push(error) })
  t.after(() => watchdog.stop())
  await waitFor(() => ticks.length >= 2, 'two timer watchdog ticks', 4000)
  assert.deepEqual(errors, [])
  assert.equal(ticks.length, 2)
  assert.ok(ticks.every(tick => tick.digest && tick.digest.schema === 'agent-teams-background-digest' && tick.digest.totalRuns === 0 && tick.digest.windowEnd === tick.at))
  assert.equal(timerSupervisor.listDigests().length, 2)
})

test('pause finishes the in-flight step, releases the lease, and resume starts a fresh worker without repeating completed effects', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const effects = join(root, 'effects.txt')
  const startFile = join(root, 'step-started.json')
  const firstPid = supervisor.startRun(baseInput(root, [
    sleepStep('slow-but-retry-free', startFile, 520), appendStep('after-pause', effects, 'after-pause'),
  ])).worker.pid
  pids.add(firstPid)
  const runId = supervisor.listRuns()[0].runId
  await waitFor(() => existsSync(startFile), 'step start marker')
  const requested = supervisor.pauseRun(runId, { by: 'human:alice', reason: 'pause for inspection' })
  assert.equal(requested.status, 'running')
  assert.equal(requested.control.pauseRequested, true)
  const paused = await supervisor.waitForRun(runId, { status: 'paused', timeoutMs: 6000 })
  assert.equal(paused.cursorIndex, 1)
  assert.equal(paused.completedSteps, 1)
  assert.equal(paused.lease.active, false)
  assert.equal(paused.lease.releaseReason, 'paused')
  assert.equal(paused.workerStarts, 1)
  await waitFor(() => !processAlive(firstPid), 'first worker exit after pause')
  assert.deepEqual(readLines(effects), [])
  assert.deepEqual(supervisor.listSteps(runId).map(step => step.status), ['completed', 'pending'])
  assert.equal(supervisor.pauseRun(runId).status, 'paused', 'pause is idempotent')
  const resumed = supervisor.resumeRun(runId, { by: 'human:alice' })
  assert.equal(resumed.run.status, 'queued')
  assert.ok(resumed.worker)
  pids.add(resumed.worker.pid)
  const done = await supervisor.waitForRun(runId, { status: 'completed', timeoutMs: 8000 })
  assert.equal(done.workerStarts, 2)
  assert.notEqual(resumed.worker.pid, firstPid)
  assert.deepEqual(readLines(effects), ['after-pause'])
  const steps = supervisor.listSteps(runId)
  assert.deepEqual(steps.map(step => [step.status, step.attempts]), [['completed', 1], ['completed', 1]])
  assert.equal((await waitForDisposeLines(supervisor, 2)).length, 2, 'each normally exiting worker disposes its executor exactly once')
  const events = supervisor.listEvents({ runId }).map(event => event.type)
  for (const expected of ['run_pause_requested', 'lease_released', 'run_paused', 'run_resumed', 'worker_spawned', 'run_completed']) assert.ok(events.includes(expected), 'missing ' + expected)

  const queued = supervisor.createRun(baseInput(root, [appendStep('never', effects, 'never')]))
  assert.equal(supervisor.pauseRun(queued.runId).status, 'paused')
  const unlaunched = supervisor.resumeRun(queued.runId, { launch: false })
  assert.equal(unlaunched.run.status, 'queued')
  assert.equal(unlaunched.worker, undefined)
  const cancelled = supervisor.cancelRun(queued.runId, { by: 'human:alice', reason: 'no longer needed' })
  assert.equal(cancelled.status, 'cancelled')
  assert.deepEqual(readLines(effects), ['after-pause'])
})

test('cancelRun aborts a running step through the real worker signal and records a terminal cancellation', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const effects = join(root, 'effects.txt')
  const startFile = join(root, 'sleep-started.json')
  const worker = supervisor.startRun(baseInput(root, [
    sleepStep('long-sleep', startFile, 10000), appendStep('must-not-run', effects, 'forbidden'),
  ])).worker
  pids.add(worker.pid)
  const runId = supervisor.listRuns()[0].runId
  await waitFor(() => existsSync(startFile), 'long sleep started')
  const requested = supervisor.cancelRun(runId, { by: 'human:alice', reason: 'stop this plan' })
  assert.equal(requested.status, 'cancelling')
  assert.equal(requested.control.cancelRequested, true)
  const cancelled = await supervisor.waitForRun(runId, { status: 'cancelled', timeoutMs: 6000 })
  assert.equal(cancelled.control.cancelRequested, true)
  assert.equal(cancelled.lease.active, false)
  assert.equal(typeof cancelled.finishedAt, 'number')
  await waitFor(() => !processAlive(worker.pid), 'cancelled worker exit')
  const steps = supervisor.listSteps(runId)
  assert.deepEqual(steps.map(step => step.status), ['cancelled', 'pending'])
  assert.equal(existsSync(effects), false)
  const events = supervisor.listEvents({ runId })
  assert.ok(events.some(event => event.type === 'run_cancel_requested'))
  assert.ok(events.some(event => event.type === 'step_cancelled'))
  const terminal = events.find(event => event.type === 'run_cancelled')
  assert.equal(terminal.data.immediate, true)
  assert.deepEqual(terminal.data.cancelledSteps, ['long-sleep'])
  assert.equal((await waitForDisposeLines(supervisor, 1)).length, 1, 'cancelled worker disposes exactly once')
  assert.throws(() => supervisor.cancelRun(runId), error => effectError(error, code => code === 'BACKGROUND_RUN_TERMINAL'))
})

test('approval and plan validation fail closed, and a step failure is terminal with a durable alert', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const effects = join(root, 'effects.txt')
  const now = Date.now()
  const valid = baseInput(root, [appendStep('only', effects, 'never')])
  assert.throws(() => supervisor.createRun({ ...valid, approval: undefined }), error => effectError(error, code => code === 'BACKGROUND_APPROVAL_REQUIRED'))
  assert.throws(() => supervisor.createRun({ ...valid, approval: { approvalId: '', approvedBy: 'human', scope: 'x', approvedAt: now } }), error => effectError(error, code => code === 'BACKGROUND_INVALID_ARGUMENT'))
  assert.throws(() => supervisor.createRun({ ...valid, approval: approve({ approvedAt: now - 1000, expiresAt: now - 1 }) }), error => effectError(error, code => code === 'BACKGROUND_APPROVAL_EXPIRED'))
  assert.throws(() => supervisor.createRun({ ...valid, steps: [appendStep('dup', effects, 'a'), appendStep('dup', effects, 'b')] }), error => effectError(error, code => code === 'BACKGROUND_INVALID_ARGUMENT'))
  assert.throws(() => supervisor.createRun({ ...valid, steps: [] }), error => effectError(error, code => code === 'BACKGROUND_INVALID_ARGUMENT'))
  assert.throws(() => supervisor.createRun({ ...valid, executor: './relative.mjs' }), error => effectError(error, code => code === 'BACKGROUND_EXECUTOR_INVALID'))
  assert.throws(() => supervisor.createRun({ ...valid, heartbeatMs: 300, leaseMs: 500, stallAfterMs: 400 }), error => effectError(error, code => code === 'BACKGROUND_INVALID_ARGUMENT'))
  assert.throws(() => supervisor.createRun({ ...valid, steps: [{ stepId: 'bad-payload', payload: { action: 'append', bad: Number.NaN } }] }), error => effectError(error, code => code === 'BACKGROUND_INVALID_ARGUMENT'))
  assert.throws(() => supervisor.getRun('missing-run'), error => effectError(error, code => code === 'BACKGROUND_RUN_NOT_FOUND'))
  const expiring = supervisor.createRun({ ...valid, approval: approve({ expiresAt: now + 5000 }) })
  assert.throws(() => supervisor.startWorker(expiring.runId, { now: now + 5001 }), error => effectError(error, code => code === 'BACKGROUND_APPROVAL_EXPIRED'))

  const failureRun = supervisor.startRun(baseInput(root, [
    sleepStep('warmup', join(root, 'warmup.json'), 40),
    { stepId: 'broken', payload: { action: 'fail', message: 'injected explosive failure' } },
    appendStep('unreached', effects, 'must-not-exist'),
  ]))
  pids.add(failureRun.worker.pid)
  const failed = await supervisor.waitForRun(failureRun.run.runId, { status: 'failed', timeoutMs: 8000 })
  assert.equal(failed.failure.stepId, 'broken')
  assert.equal(failed.failure.code, 'BACKGROUND_STEP_FAILED')
  assert.match(failed.failure.message, /injected explosive failure/)
  assert.equal(failed.lease.active, false)
  assert.equal(failed.lease.releaseReason, 'step_failed')
  assert.deepEqual(supervisor.listSteps(failed.runId).map(step => step.status), ['completed', 'failed', 'pending'])
  assert.equal(existsSync(effects), false)
  const alerts = supervisor.listAlerts({ runId: failed.runId })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'step_failed')
  assert.equal(alerts[0].severity, 'critical')
  assert.equal(alerts[0].status, 'open')
  const types = supervisor.listEvents({ runId: failed.runId }).map(event => event.type)
  for (const expected of ['step_failed', 'lease_released', 'run_failed', 'alert_raised']) assert.ok(types.includes(expected), 'missing ' + expected)
  assert.throws(() => supervisor.resumeRun(failed.runId), error => effectError(error, code => code === 'BACKGROUND_RUN_TERMINAL'))
  assert.equal((await waitForDisposeLines(supervisor, 1)).length, 1, 'failed worker disposes exactly once')

  const expiryWorker = supervisor.startRun(baseInput(root, [sleepStep('past-expiry', join(root, 'expiry-start.json'), 1000)], {
    approval: approve({ expiresAt: Date.now() + 700 }), leaseMs: 1400, heartbeatMs: 60, stallAfterMs: 500,
  }))
  pids.add(expiryWorker.worker.pid)
  const expired = await supervisor.waitForRun(expiryWorker.run.runId, { status: 'failed', timeoutMs: 8000 })
  assert.equal(expired.failure.code, 'BACKGROUND_APPROVAL_EXPIRED')
  const expiryAlerts = supervisor.listAlerts({ runId: expired.runId })
  assert.equal(expiryAlerts[0].kind, 'approval_expired')
  assert.ok(supervisor.listEvents({ runId: expired.runId }).some(event => event.type === 'approval_expired'))
})

test('crash after a non-retry-safe effect blocks as unknown, raises/acks alerts, and resumes only after explicit reconciliation without repeating completed effects', { timeout: 40000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const effects = join(root, 'effects.txt')
  const worker = supervisor.startRun(baseInput(root, [
    appendStep('s1', effects, 'effect-1'), appendStep('s2', effects, 'effect-2', { crashAfter: true }), appendStep('s3', effects, 'effect-3'),
  ], { heartbeatMs: 60, leaseMs: 650, stallAfterMs: 260 })).worker
  pids.add(worker.pid)
  const runId = supervisor.listRuns()[0].runId
  await waitFor(() => readLines(effects).length === 2, 'crash after second effect')
  await waitFor(() => !processAlive(worker.pid), 'crashed worker gone')
  const crashed = supervisor.getRun(runId)
  assert.equal(crashed.status, 'running', 'SIGKILL prevented any terminal checkpoint')
  assert.equal(crashed.lease.active, true)
  assert.equal(crashed.lease.pid, worker.pid)
  assert.equal(crashed.fenceGeneration, 1)
  await sleep(Math.max(0, crashed.lease.expiresAt - Date.now() + 35))
  const observedAt = Date.now()
  const firstTick = supervisor.tickWatchdog({ now: observedAt, digestIntervalMs: 60000, forceDigest: true })
  assert.deepEqual(firstTick.staleRunIds, [runId])
  assert.equal(firstTick.alertsCreated, 2)
  assert.equal(firstTick.alertsUpdated, 0)
  assert.ok(firstTick.digest)
  assert.equal(firstTick.digest.totalRuns, 1)
  assert.equal(firstTick.digest.countsByStatus.running, 1)
  assert.deepEqual(firstTick.digest.staleRunIds, [runId])
  assert.ok(firstTick.digest.newAlertIds.length === 2)
  assert.match(firstTick.digest.text, /running/)
  const secondTick = supervisor.tickWatchdog({ now: observedAt + 5, digestIntervalMs: 60000 })
  assert.equal(secondTick.alertsCreated, 0)
  assert.equal(secondTick.alertsUpdated, 2)
  assert.equal(secondTick.digest, undefined)
  const alerts = supervisor.listAlerts({ runId })
  assert.deepEqual(alerts.map(alert => [alert.kind, alert.severity, alert.occurrences]).sort(), [['worker_heartbeat_stale', 'critical', 2], ['worker_lease_expired', 'critical', 2]])
  const leaseAlert = alerts.find(alert => alert.kind === 'worker_lease_expired')
  const acknowledged = supervisor.ackAlert(leaseAlert.alertId, { by: 'human:alice' })
  assert.equal(acknowledged.status, 'acknowledged')
  assert.equal(supervisor.ackAlert(leaseAlert.alertId, { by: 'human:alice' }).status, 'acknowledged', 'ack is idempotent')
  const thirdTick = supervisor.tickWatchdog({ now: observedAt + 10, digestIntervalMs: 60000 })
  assert.equal(thirdTick.alertsCreated, 0)
  assert.equal(thirdTick.alertsUpdated, 1, 'only the still-open heartbeat alert is updated')
  assert.equal(supervisor.listAlerts({ runId }).find(alert => alert.alertId === leaseAlert.alertId).status, 'acknowledged')

  const recovery = supervisor.recoverRuns({ now: Date.now(), launch: true })
  assert.equal(recovery.launchRequested, true)
  assert.equal(recovery.launched.length, 1)
  pids.add(recovery.launched[0].pid)
  assert.notEqual(recovery.launched[0].pid, worker.pid)
  const blocked = await supervisor.waitForRun(runId, { status: 'blocked', timeoutMs: 9000 })
  assert.equal(blocked.blockedReason, 'effect_outcome_unknown')
  assert.equal(blocked.workerStarts, 2)
  assert.equal(blocked.fenceGeneration, 2)
  assert.equal(blocked.lease.active, false)
  assert.equal(blocked.lease.releaseReason, 'effect_outcome_unknown')
  assert.equal(blocked.failure, undefined)
  assert.deepEqual(supervisor.listSteps(runId).map(step => [step.stepId, step.status, step.attempts]), [['s1', 'completed', 1], ['s2', 'unknown', 1], ['s3', 'pending', 0]])
  assert.deepEqual(readLines(effects), ['effect-1', 'effect-2'])
  assert.ok(supervisor.listAlerts({ runId }).some(alert => alert.kind === 'effect_outcome_unknown' && alert.severity === 'critical'))
  assert.ok(supervisor.listAlerts({ runId }).some(alert => alert.kind === 'lease_expired_takeover' && alert.severity === 'warning'))
  const types = supervisor.listEvents({ runId }).map(event => event.type)
  for (const expected of ['lease_acquired', 'run_started', 'step_unknown', 'run_blocked', 'worker_spawned', 'alert_raised']) assert.ok(types.includes(expected), 'missing ' + expected)
  const digestEvents = supervisor.listEvents({ types: ['digest_created'] })
  assert.equal(digestEvents.length, 1)
  assert.equal(digestEvents[0].runId, '*')
  assert.equal(digestEvents[0].data.digestId, firstTick.digest.digestId)
  assert.throws(() => supervisor.resumeRun(runId), error => effectError(error, code => code === 'BACKGROUND_RUN_BLOCKED'))
  assert.throws(() => supervisor.resolveUnknownStep(runId, 's1', { action: 'mark_completed', resolvedBy: 'human:alice' }), error => effectError(error, code => code === 'BACKGROUND_STEP_NOT_UNKNOWN'))

  const resolved = supervisor.resolveUnknownStep(runId, 's2', { action: 'mark_completed', resolvedBy: 'human:alice', note: 'confirmed the external append landed exactly once', result: { confirmed: true } })
  assert.equal(resolved.run.status, 'paused')
  assert.equal(resolved.run.blockedReason, undefined)
  assert.equal(resolved.run.cursorIndex, 2)
  assert.equal(resolved.run.completedSteps, 2)
  assert.equal(resolved.step.status, 'completed')
  assert.equal(resolved.step.attempts, 1)
  assert.equal(resolved.step.resolution.action, 'mark_completed')
  assert.equal(resolved.step.resolution.resolvedBy, 'human:alice')
  const resumed = supervisor.resumeRun(runId, { by: 'human:alice' })
  assert.ok(resumed.worker)
  pids.add(resumed.worker.pid)
  const completed = await supervisor.waitForRun(runId, { status: 'completed', timeoutMs: 9000 })
  assert.equal(completed.workerStarts, 3)
  assert.equal(completed.completedSteps, 3)
  assert.deepEqual(readLines(effects), ['effect-1', 'effect-2', 'effect-3'])
  const finalSteps = supervisor.listSteps(runId)
  assert.deepEqual(finalSteps.map(step => [step.status, step.attempts]), [['completed', 1], ['completed', 1], ['completed', 1]])
  assert.equal((await waitForDisposeLines(supervisor, 2)).length, 2, 'the SIGKILLed worker never disposed; both normal workers did exactly once')

  supervisor.close()
  const reopened = new BackgroundSupervisor({ stateRoot: root })
  t.after(() => reopened.close())
  assert.equal(reopened.getRun(runId).status, 'completed')
  assert.equal(reopened.listDigests().length, 1)
  assert.equal(reopened.listAlerts({ runId }).find(alert => alert.alertId === leaseAlert.alertId).status, 'acknowledged')
  assert.equal(reopened.listSteps(runId)[1].resolution.note, 'confirmed the external append landed exactly once')
})

test('retrySafe opts an interrupted step into automatic replay, records the reset, and can duplicate its safe effect', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const effects = join(root, 'effects.txt')
  const worker = supervisor.startRun(baseInput(root, [
    appendStep('s1', effects, 'retry-1'),
    { ...appendStep('s2', effects, 'retry-2', { crashOnAttempt: 1 }), retrySafe: true },
    appendStep('s3', effects, 'retry-3'),
  ], { heartbeatMs: 60, leaseMs: 650, stallAfterMs: 260 })).worker
  pids.add(worker.pid)
  const runId = supervisor.listRuns()[0].runId
  await waitFor(() => readLines(effects).length === 2, 'retry-safe crash effect')
  await waitFor(() => !processAlive(worker.pid), 'first worker killed itself after effect')
  const crashed = supervisor.getRun(runId)
  await sleep(Math.max(0, crashed.lease.expiresAt - Date.now() + 35))
  const report = supervisor.recoverRuns({ now: Date.now(), launch: true })
  assert.equal(report.launched.length, 1)
  pids.add(report.launched[0].pid)
  const completed = await supervisor.waitForRun(runId, { status: 'completed', timeoutMs: 9000 })
  assert.equal(completed.workerStarts, 2)
  assert.equal(completed.fenceGeneration, 2)
  assert.equal(completed.lease.releaseReason, 'completed')
  assert.deepEqual(readLines(effects), ['retry-1', 'retry-2', 'retry-2', 'retry-3'])
  const steps = supervisor.listSteps(runId)
  assert.deepEqual(steps.map(step => [step.status, step.attempts]), [['completed', 1], ['completed', 2], ['completed', 1]])
  assert.equal(steps[0].result.pid, worker.pid)
  assert.equal(steps[2].result.pid, report.launched[0].pid)
  const events = supervisor.listEvents({ runId })
  const reset = events.find(event => event.type === 'step_reset_retry_safe')
  assert.equal(reset.data.stepId, 's2')
  assert.equal(reset.data.attempts, 1)
  assert.ok(events.some(event => event.type === 'lease_acquired' && event.data.generation === 2))
  assert.equal(supervisor.listAlerts({ runId }).filter(alert => alert.kind === 'lease_expired_takeover').length, 1)
  assert.equal((await waitForDisposeLines(supervisor, 1)).length, 1, 'replacement worker disposes exactly once')
})

test('stopRun is graceful for a responsive worker and forced revocation kills an unresponsive worker, whose running step then requires reconciliation', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const gracefulEffects = join(root, 'graceful.txt')
  const gracefulStart = join(root, 'graceful-start.json')
  const graceful = supervisor.startRun(baseInput(root, [
    sleepStep('short-sleep', gracefulStart, 320), appendStep('after-stop', gracefulEffects, 'graceful-tail'),
  ]))
  pids.add(graceful.worker.pid)
  await waitFor(() => existsSync(gracefulStart), 'graceful sleep started')
  const gracefulResult = await supervisor.stopRun(graceful.run.runId, { by: 'human:alice', reason: 'cooperative stop', graceMs: 3000 })
  assert.equal(gracefulResult.forced, false)
  assert.equal(gracefulResult.run.status, 'stopped')
  assert.equal(existsSync(gracefulEffects), false)
  assert.deepEqual(supervisor.listSteps(graceful.run.runId).map(step => step.status), ['completed', 'pending'])
  const gracefulEvents = supervisor.listEvents({ runId: graceful.run.runId })
  assert.ok(gracefulEvents.some(event => event.type === 'run_stop_requested'))
  assert.equal(gracefulEvents.find(event => event.type === 'run_stopped').data.forced, false)
  const resumed = supervisor.resumeRun(graceful.run.runId, { by: 'human:alice' })
  assert.ok(resumed.worker)
  pids.add(resumed.worker.pid)
  const gracefulDone = await supervisor.waitForRun(graceful.run.runId, { status: 'completed', timeoutMs: 8000 })
  assert.equal(gracefulDone.workerStarts, 2)
  assert.deepEqual(readLines(gracefulEffects), ['graceful-tail'])
  assert.deepEqual(supervisor.listSteps(graceful.run.runId).map(step => step.attempts), [1, 1])

  const forcedEffects = join(root, 'forced.txt')
  const forcedStart = join(root, 'forced-start.json')
  const forced = supervisor.startRun(baseInput(root, [
    sleepStep('unresponsive-sleep', forcedStart, 10000), appendStep('after-forced-stop', forcedEffects, 'never'),
  ], { leaseMs: 5000, heartbeatMs: 100, stallAfterMs: 1000 }))
  pids.add(forced.worker.pid)
  await waitFor(() => existsSync(forcedStart), 'forced sleep started')
  const startedAt = Date.now()
  const forcedResult = await supervisor.stopRun(forced.run.runId, { by: 'human:alice', reason: 'operator emergency stop', graceMs: 90 })
  const elapsed = Date.now() - startedAt
  assert.equal(forcedResult.forced, true)
  assert.equal(forcedResult.workerPid, forced.worker.pid)
  assert.equal(forcedResult.workerTerminated, true)
  assert.ok(elapsed < 5000, 'forced stop is bounded, elapsed ' + elapsed)
  assert.equal(forcedResult.run.status, 'stopped')
  assert.equal(forcedResult.run.lease.active, false)
  assert.equal(forcedResult.run.lease.releaseReason, 'forced_stop')
  assert.deepEqual(supervisor.listSteps(forced.run.runId).map(step => step.status), ['running', 'pending'], 'forced stop does not pretend the in-flight step failed or completed')
  await waitFor(() => !processAlive(forced.worker.pid), 'forced worker dead')
  assert.equal(existsSync(forcedEffects), false)
  const forcedEvents = supervisor.listEvents({ runId: forced.run.runId })
  assert.ok(forcedEvents.some(event => event.type === 'lease_revoked'))
  assert.equal(forcedEvents.find(event => event.type === 'run_stopped').data.forced, true)
  const afterForced = supervisor.resumeRun(forced.run.runId, { by: 'human:alice', worker: { workerId: 'w_after_forced' } })
  assert.ok(afterForced.worker)
  pids.add(afterForced.worker.pid)
  const blocked = await supervisor.waitForRun(forced.run.runId, { status: 'blocked', timeoutMs: 9000 })
  assert.equal(blocked.blockedReason, 'effect_outcome_unknown')
  assert.deepEqual(supervisor.listSteps(forced.run.runId).map(step => step.status), ['unknown', 'pending'])
  assert.equal(existsSync(forcedEffects), false)
  assert.ok(supervisor.listAlerts({ runId: forced.run.runId }).some(alert => alert.kind === 'effect_outcome_unknown'))
  await waitFor(() => readLines(dirname(supervisor.storeFile) + '/dispose.log').some(line => line.startsWith('w_after_forced ')), 'forced successor worker dispose')
  const afterForcedDispose = readLines(dirname(supervisor.storeFile) + '/dispose.log')
  assert.equal(afterForcedDispose.filter(line => line.includes(forced.worker.workerId + ' ')).length, 0, 'killed forced worker did not dispose')
  assert.equal(afterForcedDispose.filter(line => line.startsWith('w_after_forced ')).length, 1)
})

test('a live worker excludes duplicate workers through the durable lease and kernel OS lock, including a separate CLI process', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const startFile = join(root, 'single-owner-start.json')
  const worker = supervisor.startRun(baseInput(root, [sleepStep('single-owner', startFile, 850)], { leaseMs: 1800, heartbeatMs: 80, stallAfterMs: 500 })).worker
  pids.add(worker.pid)
  const runId = supervisor.listRuns()[0].runId
  await waitFor(() => existsSync(startFile), 'first worker owns step')
  const owner = supervisor.getRun(runId)
  assert.equal(owner.status, 'running')
  assert.equal(owner.lease.workerId, worker.workerId)
  assert.equal(owner.lease.active, true)
  assert.throws(() => supervisor.startWorker(runId, { workerId: 'w_host_duplicate' }), error => effectError(error, code => code === 'BACKGROUND_LEASE_HELD'))
  const duplicate = spawnSync(process.execPath, [MODULE_ENTRY, 'worker', '--state-root', root, '--run-id', runId, '--worker-id', 'w_cli_duplicate', '--lock-wait-ms', '60', '--store-file', supervisor.storeFile], { encoding: 'utf8', timeout: 10000, windowsHide: true })
  assert.equal(duplicate.status, BACKGROUND_EXIT.leaseRejected, 'duplicate CLI worker exit: ' + String(duplicate.status) + ' stderr=' + duplicate.stderr)
  const completed = await supervisor.waitForRun(runId, { status: 'completed', timeoutMs: 9000 })
  assert.equal(completed.workerStarts, 1)
  assert.equal(completed.fenceGeneration, 1)
  const steps = supervisor.listSteps(runId)
  assert.equal(steps[0].attempts, 1)
  assert.equal(steps[0].result.pid, worker.pid)
  const rejected = supervisor.listEvents({ runId, types: ['lease_rejected'] })
  assert.ok(rejected.some(event => event.data.workerId === 'w_cli_duplicate' && event.data.reason === 'os_lock_held_by_live_worker'))
  assert.equal(supervisor.listEvents({ runId, types: ['run_completed'] }).length, 1)
})

test('a revoked lease fences a still-running worker so its resolved step effect and completion cannot commit', { timeout: 30000 }, async t => {
  const { root, supervisor } = setup(t)
  const effects = join(root, 'effects.txt')
  const startFile = join(root, 'fenced-start.json')
  const run = supervisor.createRun(baseInput(root, [
    sleepStep('fenced-step', startFile, 15000), appendStep('after-fence', effects, 'must-not-exist'),
  ], { leaseMs: 2000, heartbeatMs: 50, stallAfterMs: 500 }))
  const child = spawn(process.execPath, [MODULE_ENTRY, 'worker', '--state-root', root, '--run-id', run.runId, '--worker-id', 'w_to_be_fenced', '--lock-wait-ms', '1000', '--store-file', supervisor.storeFile], { stdio: 'ignore', windowsHide: true })
  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } ; reject(new Error('fenced worker did not exit promptly')) }, 10000)
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) })
    child.once('error', error => { clearTimeout(timer); reject(error) })
  })
  t.after(() => { try { child.kill('SIGKILL') } catch { /* exited */ } })
  await waitFor(() => existsSync(startFile), 'fenced worker started step')
  const before = supervisor.getRun(run.runId)
  assert.equal(before.status, 'running')
  assert.equal(before.lease.workerId, 'w_to_be_fenced')
  assert.equal(before.fenceGeneration, 1)
  const raw = openDurableStateStore(supervisor.storeFile, { busyTimeoutMs: 5000 })
  try {
    raw.transact('test-fault-injector', tx => {
      const record = tx.get('background-runs', run.runId)
      const current = record.value
      tx.put('background-runs', run.runId, { ...current, lease: { ...current.lease, active: false, revokedAt: Date.now(), releaseReason: 'test_fence_revoked' } })
    })
  } finally { raw.close() }
  const exited = await exitPromise
  assert.equal(exited.code, BACKGROUND_EXIT.fenceLost, 'a fenced worker exits with fenceLost; signal=' + String(exited.signal))
  await sleep(120)
  const stuck = supervisor.getRun(run.runId)
  assert.equal(stuck.status, 'running')
  assert.equal(stuck.cursorIndex, 0)
  assert.equal(stuck.completedSteps, 0)
  assert.equal(stuck.lease.active, false)
  assert.equal(stuck.lease.releaseReason, 'test_fence_revoked')
  const steps = supervisor.listSteps(run.runId)
  assert.deepEqual(steps.map(step => [step.status, step.completedAt]), [['running', undefined], ['pending', undefined]])
  assert.equal(existsSync(effects), false)
  assert.equal(supervisor.listEvents({ runId: run.runId, types: ['step_completed'] }).length, 0)
  assert.equal(supervisor.listEvents({ runId: run.runId, types: ['run_completed'] }).length, 0)
  assert.deepEqual(readLines(dirname(supervisor.storeFile) + '/dispose.log'), ['w_to_be_fenced ' + String(child.pid)])
  const tick = supervisor.tickWatchdog({ now: Date.now() + 1, digestIntervalMs: 60000 })
  assert.equal(tick.alertsCreated, 1)
  assert.equal(supervisor.listAlerts({ runId: run.runId })[0].kind, 'worker_missing')
})

test('per-run logs rotate at a strict byte bound, keep only current and one predecessor, and tail reads are bounded', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const run = supervisor.startRun(baseInput(root, [{ stepId: 'flood', payload: { action: 'log_flood', count: 80, size: 500 } }], { maxLogBytes: 600 }))
  pids.add(run.worker.pid)
  const completed = await supervisor.waitForRun(run.run.runId, { status: 'completed', timeoutMs: 8000 })
  assert.equal(completed.completedSteps, 1)
  const path = backgroundLogPath(root, run.run.runId)
  const previous = path + '.1'
  assert.ok(existsSync(path))
  assert.ok(existsSync(previous))
  assert.ok(statSync(path).size <= 600)
  assert.ok(statSync(previous).size <= 600)
  assert.ok(statSync(path).size > 0)
  assert.deepEqual(readdirSync(backgroundLogsDir(root)).sort(), [run.run.runId + '.log', run.run.runId + '.log.1'].sort())
  const current = readFileSync(path, 'utf8')
  const predecessor = readFileSync(previous, 'utf8')
  assert.match(current, /00079:/)
  assert.match(predecessor, /00078:/)
  assert.equal(current.trim().split('\n').length, 1)
  assert.equal(predecessor.trim().split('\n').length, 1)
  const tail = readBackgroundLog(root, run.run.runId, { maxBytes: 256 })
  assert.equal(tail.truncated, true)
  assert.ok(Buffer.byteLength(tail.content, 'utf8') <= 256)
  assert.equal(tail.bytes, statSync(path).size)
  assert.equal(tail.path, path)
  assert.equal(readBackgroundLog(root, run.run.runId, { maxBytes: 600 }).truncated, false)
})

test('absolute path helpers and worker missing-run handling are explicit', async () => {
  const root = join(tmpdir(), 'agentteams-bg-path-shape')
  assert.equal(backgroundStateDir(root), join(root, 'background'))
  assert.equal(backgroundStorePath(root), join(root, 'background', 'supervisor.sqlite'))
  assert.equal(backgroundLogsDir(root), join(root, 'background', 'logs'))
  assert.throws(() => backgroundLogPath(root, '../escape'), error => effectError(error, code => code === 'BACKGROUND_INVALID_ARGUMENT'))
  await assert.rejects(() => import('../lib/background-supervisor.js').then(module => module.runBackgroundWorker({ stateRoot: root, runId: 'missing-run' })), error => effectError(error, code => code === 'BACKGROUND_RUN_NOT_FOUND'))
})

test('repeated watchdog recovery ticks reserve one replacement and never spawn a stampede', { timeout: 30000 }, async t => {
  const { root, supervisor, pids } = setup(t)
  const startFile = join(root, 'recovery-stampede-start.json')
  const effects = join(root, 'recovery-stampede-effects.txt')
  const started = supervisor.startRun(baseInput(root, [
    sleepStep('interrupted-sleep', startFile, 15000),
    appendStep('must-not-run-unreconciled', effects, 'unexpected'),
  ], { leaseMs: 1000, heartbeatMs: 80, stallAfterMs: 400 }))
  pids.add(started.worker.pid)
  const runId = started.run.runId
  await waitFor(() => existsSync(startFile), 'original worker entered its step')
  const crashed = supervisor.getRun(runId)
  assert.equal(crashed.status, 'running')
  assert.equal(crashed.lease.generation, 1)
  process.kill(started.worker.pid, 'SIGKILL')
  await waitFor(() => { try { process.kill(started.worker.pid, 0); return false } catch { return true } }, 'original worker died')
  await sleep(Math.max(0, crashed.lease.expiresAt - Date.now() + 30))
  const now = Date.now()
  const first = supervisor.recoverRuns({ now, launch: true, worker: { workerId: 'w_recovery_once' } })
  assert.equal(first.launched.length, 1, 'first expired tick launches one replacement')
  assert.equal(first.launched[0].workerId, 'w_recovery_once')
  pids.add(first.launched[0].pid)
  const pending = supervisor.getRun(runId)
  assert.equal(pending.status, 'running')
  assert.equal(pending.recoveryPending.requestedAt, now)
  assert.ok(pending.recoveryPending.notBefore > now)
  for (let index = 1; index <= 8; index += 1) {
    const tick = supervisor.recoverRuns({ now: now + index, launch: true, worker: { workerId: 'w_stampede_' + String(index) } })
    assert.equal(tick.launched.length, 0, 'tick within the reservation window must not spawn')
    assert.deepEqual(tick.skipped, [{ runId, reason: 'recovery_pending' }])
  }
  const { supervisor: observer } = { supervisor }
  assert.equal(observer.tickWatchdog({ now: now + 20, digestIntervalMs: 60000, autoRecover: true }).recovered.launched.length, 0, 'watchdog auto-recovery also honors the pending reservation')
  const blocked = await supervisor.waitForRun(runId, { status: 'blocked', timeoutMs: 9000 })
  assert.equal(blocked.workerStarts, 2)
  assert.equal(blocked.fenceGeneration, 2)
  assert.equal(blocked.recoveryPending, undefined, 'claiming the replacement lease clears the reservation')
  assert.equal(blocked.lease.active, false)
  assert.equal(blocked.lease.releaseReason, 'effect_outcome_unknown')
  assert.equal(blocked.lease.workerId, 'w_recovery_once')
  assert.equal(blocked.blockedReason, 'effect_outcome_unknown')
  const steps = supervisor.listSteps(runId)
  assert.deepEqual(steps.map(step => [step.status, step.attempts]), [['unknown', 1], ['pending', 0]])
  assert.equal(existsSync(effects), false)
  assert.equal(supervisor.listEvents({ runId, types: ['lease_rejected'] }).length, 0, 'no extra child was started only to be rejected')
  assert.equal(supervisor.listEvents({ runId, types: ['worker_spawned'] }).length, 2)
  const takeoverAlerts = supervisor.listAlerts({ runId }).filter(alert => alert.kind === 'lease_expired_takeover')
  assert.equal(takeoverAlerts.length, 1)
  assert.equal(takeoverAlerts[0].occurrences, 1)
})
