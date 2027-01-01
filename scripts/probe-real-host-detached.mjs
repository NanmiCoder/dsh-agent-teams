// Real-host probe for AgentTeams detached background execution. Run from the repository root:
//   node scripts/probe-real-host-detached.mjs
// It starts real parent, worker and watchdog processes and prints one JSON evidence report.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { BackgroundSupervisor, readBackgroundLog } from '../lib/background-supervisor.js'

const MODULE_ENTRY = fileURLToPath(new URL('../lib/background-supervisor.js', import.meta.url))
const HOST_PARENT = fileURLToPath(new URL('./fixtures/background-supervisor-host-parent.mjs', import.meta.url))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
function processAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}
async function waitFor(check, label, timeoutMs = 12000, pollMs = 25) {
  const deadline = Date.now() + timeoutMs
  let lastError
  for (;;) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
    await delay(pollMs)
  }
}
function readLines(file) { return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(line => line.length > 0) : [] }
function parseLastJsonLine(text) { const lines = text.trim().split('\n').filter(Boolean); assert.ok(lines.length > 0, 'expected a JSON line'); return JSON.parse(lines[lines.length - 1]) }

const startedAt = Date.now()
const root = mkdtempSync(join(tmpdir(), 'agentteams-bg-probe-'))
const trackedPids = new Set()
let supervisor
const report = {
  ok: false, probe: 'agent-teams-background-supervisor-real-host', startedAt: new Date(startedAt).toISOString(),
  environment: { platform: process.platform, arch: process.arch, node: process.version, osType: os.type(), osRelease: os.release(), osVersion: os.version() },
  notes: [
    'All parent, worker and watchdog processes here are real OS child processes; no clocks or timers are mocked.',
    'The executor fixture is trusted probe code, not a model or a production DSH tool loop.',
    'Scenario D uses Windows taskkill /T /F on the direct host parent. It does not simulate a DSH Desktop shutdown or a Windows Job Object close.',
  ],
}
let cleanup = { removedStateRoot: false }
try {
  supervisor = new BackgroundSupervisor({ stateRoot: root })
  const effectsA = join(root, 'effects-parent-exit.txt')
  const parentA = spawnSync(process.execPath, [HOST_PARENT, 'complete', root, effectsA], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(parentA.status, 0, 'parent A exit status=' + String(parentA.status) + ' stderr=' + parentA.stderr)
  const payloadA = parseLastJsonLine(parentA.stdout)
  trackedPids.add(payloadA.parentPid); trackedPids.add(payloadA.workerPid)
  const effectsAtParentExit = readLines(effectsA)
  assert.equal(effectsAtParentExit.length, 0, 'delayed effects must not exist yet when the approving parent has exited')
  const completedA = await supervisor.waitForRun(payloadA.runId, { status: 'completed', timeoutMs: 12000 })
  const stepsA = supervisor.listSteps(payloadA.runId)
  assert.deepEqual(readLines(effectsA), ['parent-exit-1', 'parent-exit-2'])
  assert.deepEqual(stepsA.map(step => [step.stepId, step.status, step.attempts]), [['parent-exit-1', 'completed', 1], ['parent-exit-2', 'completed', 1]])
  assert.equal(completedA.workerStarts, 1)
  assert.equal(completedA.fenceGeneration, 1)
  assert.equal(completedA.lease.active, false)
  assert.equal(completedA.lease.releaseReason, 'completed')
  assert.equal(completedA.lease.pid, payloadA.workerPid)
  assert.notEqual(payloadA.workerPid, payloadA.parentPid)
  assert.equal(processAlive(payloadA.parentPid), false)
  assert.equal(stepsA[0].result.pid, payloadA.workerPid)
  await delay(120)
  const disposeA = readLines(join(dirname(supervisor.storeFile), 'dispose.log')).filter(line => line.startsWith(payloadA.workerId + ' '))
  assert.equal(disposeA.length, 1, 'detached worker executor disposes exactly once after parent exit')
  assert.ok(readBackgroundLog(root, payloadA.runId, { maxBytes: 65536 }).content.includes('appended effect'))
  report.A_parentExitSurvival = {
    passed: true, runId: payloadA.runId, parentPid: payloadA.parentPid, workerPid: payloadA.workerPid, workerId: payloadA.workerId,
    parentExitStatus: parentA.status, effectsAtParentExit, finalStatus: completedA.status, workerStarts: completedA.workerStarts,
    fenceGeneration: completedA.fenceGeneration, workerPidAliveAtReport: processAlive(payloadA.workerPid),
    effects: readLines(effectsA), stepStatuses: stepsA.map(step => [step.stepId, step.status, step.attempts]),
    disposeLinesForWorker: disposeA.length, events: supervisor.listEvents({ runId: payloadA.runId }).map(event => event.type),
  }

  const effectsB = join(root, 'effects-external-cli.txt')
  const parentB = spawnSync(process.execPath, [HOST_PARENT, 'queued', root, effectsB], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(parentB.status, 0, 'parent B exit status=' + String(parentB.status) + ' stderr=' + parentB.stderr)
  const payloadB = parseLastJsonLine(parentB.stdout)
  trackedPids.add(payloadB.parentPid)
  const queuedB = supervisor.getRun(payloadB.runId)
  assert.equal(queuedB.status, 'queued')
  assert.equal(queuedB.workerStarts, 0)
  const cliWorker = spawn(process.execPath, [MODULE_ENTRY, 'worker', '--state-root', root, '--run-id', payloadB.runId, '--worker-id', 'w_external_probe', '--lock-wait-ms', '1500', '--store-file', supervisor.storeFile], { detached: true, stdio: 'ignore', windowsHide: true, cwd: root })
  cliWorker.unref()
  assert.ok(Number.isInteger(cliWorker.pid) && cliWorker.pid > 0)
  trackedPids.add(cliWorker.pid)
  assert.equal(processAlive(payloadB.parentPid), false)
  const completedB = await supervisor.waitForRun(payloadB.runId, { status: 'completed', timeoutMs: 15000 })
  const stepsB = supervisor.listSteps(payloadB.runId)
  assert.deepEqual(readLines(effectsB), ['external-cli-1', 'external-cli-2'])
  assert.deepEqual(stepsB.map(step => [step.stepId, step.status, step.attempts]), [['external-cli-1', 'completed', 1], ['external-cli-2', 'completed', 1]])
  assert.equal(completedB.workerStarts, 0, 'a direct CLI worker starts without a live host calling startWorker')
  assert.equal(completedB.fenceGeneration, 1)
  assert.equal(completedB.lease.workerId, 'w_external_probe')
  assert.equal(completedB.lease.pid, cliWorker.pid)
  assert.equal(stepsB[0].result.pid, cliWorker.pid)
  assert.equal(supervisor.listEvents({ runId: payloadB.runId, types: ['worker_spawned'] }).length, 0)
  await waitFor(() => !processAlive(cliWorker.pid), 'external CLI worker exit', 5000)
  report.B_externalCliWorkerAfterHostExit = {
    passed: true, runId: payloadB.runId, hostParentPid: payloadB.parentPid, cliWorkerPid: cliWorker.pid, workerId: 'w_external_probe',
    hostExitedBeforeLaunch: true, hostWorkerStartsCounter: completedB.workerStarts, finalStatus: completedB.status, fenceGeneration: completedB.fenceGeneration,
    effects: readLines(effectsB), stepStatuses: stepsB.map(step => [step.stepId, step.status, step.attempts]),
    cliWorkerAliveAfterCompletion: processAlive(cliWorker.pid), events: supervisor.listEvents({ runId: payloadB.runId }).map(event => event.type),
  }

  const effectsC = join(root, 'effects-watchdog.txt')
  const parentC = spawnSync(process.execPath, [HOST_PARENT, 'crash', root, effectsC], { encoding: 'utf8', timeout: 15000, windowsHide: true })
  assert.equal(parentC.status, 0, 'parent C exit status=' + String(parentC.status) + ' stderr=' + parentC.stderr)
  const payloadC = parseLastJsonLine(parentC.stdout)
  trackedPids.add(payloadC.parentPid); trackedPids.add(payloadC.workerPid)
  await waitFor(() => { const run = supervisor.getRun(payloadC.runId); return run.lease !== undefined ? run : undefined }, 'crashed run initial lease', 5000)
  assert.equal(processAlive(payloadC.parentPid), false)
  assert.equal(payloadC.workerPid !== payloadC.parentPid, true)
  const wdArgs = [MODULE_ENTRY, 'watchdog', '--state-root', root, '--store-file', supervisor.storeFile, '--interval-ms', '80', '--digest-interval-ms', '200', '--auto-recover', '--max-ticks', '40']
  const watchdog = spawn(process.execPath, wdArgs, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd: root })
  trackedPids.add(watchdog.pid)
  let wdStdout = ''; let wdStderr = ''
  watchdog.stdout.setEncoding('utf8'); watchdog.stderr.setEncoding('utf8')
  watchdog.stdout.on('data', chunk => { wdStdout += chunk }); watchdog.stderr.on('data', chunk => { wdStderr += chunk })
  const wdExitPromise = new Promise((resolve, reject) => { watchdog.once('exit', (code, signal) => resolve({ code, signal })); watchdog.once('error', reject) })
  const completedC = await supervisor.waitForRun(payloadC.runId, { status: ['completed', 'blocked', 'failed'], timeoutMs: 20000 })
  const wdExit = await Promise.race([wdExitPromise, delay(8000).then(() => null)])
  assert.ok(wdExit !== null, 'detached watchdog CLI exited by maxTicks; stdout bytes=' + String(wdStdout.length) + ' stderr=' + wdStderr)
  assert.equal(wdExit.code, 0, 'watchdog exit=' + String(wdExit.code) + ' stderr=' + wdStderr)
  const wdTicks = wdStdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const launchedTicks = wdTicks.filter(tick => tick.recovered?.launched?.length > 0)
  const pendingSkips = wdTicks.filter(tick => tick.recovered?.skipped?.some(entry => entry.runId === payloadC.runId && entry.reason === 'recovery_pending'))
  assert.equal(wdTicks.length, 40, 'watchdog performed the requested bounded ticks')
  assert.equal(launchedTicks.length, 1, 'exactly one real watchdog tick launched a replacement across the reservation window')
  assert.equal(completedC.status, 'completed', 'crash recovery completed; status=' + completedC.status + ' blockedReason=' + String(completedC.blockedReason))
  const stepsC = supervisor.listSteps(payloadC.runId)
  assert.deepEqual(stepsC.map(step => [step.stepId, step.status, step.attempts]), [['watch-1', 'completed', 1], ['watch-2', 'completed', 2], ['watch-3', 'completed', 1]])
  assert.deepEqual(readLines(effectsC), ['watch-1', 'watch-2', 'watch-2', 'watch-3'], 'the retry-safe step replayed once after SIGKILL; later steps ran once')
  assert.equal(completedC.workerStarts, 2)
  assert.equal(completedC.fenceGeneration, 2)
  assert.equal(completedC.lease.active, false)
  assert.equal(completedC.lease.releaseReason, 'completed')
  assert.notEqual(completedC.lease.pid, payloadC.workerPid)
  assert.equal(processAlive(payloadC.workerPid), false)
  const eventsC = supervisor.listEvents({ runId: payloadC.runId })
  assert.ok(eventsC.some(event => event.type === 'step_reset_retry_safe' && event.data.stepId === 'watch-2'))
  assert.equal(supervisor.listEvents({ runId: payloadC.runId, types: ['lease_rejected'] }).length, 0, 'watchdog reservation prevented rejected stampede children')
  const alertsC = supervisor.listAlerts({ runId: payloadC.runId })
  assert.ok(alertsC.some(alert => alert.kind === 'lease_expired_takeover' && alert.severity === 'warning'))
  assert.ok(alertsC.some(alert => alert.kind === 'worker_lease_expired' && alert.severity === 'critical'))
  const digestsC = supervisor.listDigests({ limit: 100 })
  assert.ok(digestsC.length >= 1)
  await delay(100)
  const disposeC = readLines(join(dirname(supervisor.storeFile), 'dispose.log'))
  assert.equal(disposeC.filter(line => line.startsWith(payloadC.workerId + ' ')).length, 0, 'the SIGKILLed worker cannot run dispose')
  assert.equal(disposeC.filter(line => line.startsWith(completedC.lease.workerId + ' ')).length, 1, 'replacement worker disposes exactly once')
  report.C_detachedWatchdogCrashRecovery = {
    passed: true, runId: payloadC.runId, hostParentPid: payloadC.parentPid, originalWorkerPid: payloadC.workerPid, originalWorkerId: payloadC.workerId,
    watchdogCommand: ['node', 'lib/background-supervisor.js', ...wdArgs.slice(1)].map((part, index) => index >= 4 && part === root ? '<stateRoot>' : part),
    watchdogPid: watchdog.pid, watchdogDetached: true, watchdogExit: wdExit, watchdogStdoutBytes: Buffer.byteLength(wdStdout), watchdogStderr: wdStderr,
    watchdogTickCount: wdTicks.length, launchingTickCount: launchedTicks.length, recoveryPendingSkipTicks: pendingSkips.length, finalStatus: completedC.status,
    workerStarts: completedC.workerStarts, fenceGeneration: completedC.fenceGeneration, replacementWorkerPid: completedC.lease.pid, replacementWorkerId: completedC.lease.workerId,
    effects: readLines(effectsC), stepStatuses: stepsC.map(step => [step.stepId, step.status, step.attempts]),
    events: eventsC.map(event => event.type), alerts: alertsC.map(alert => ({ kind: alert.kind, severity: alert.severity, status: alert.status, occurrences: alert.occurrences })),
    digestCount: digestsC.length, retrySafeReplayObserved: true, disposeOriginal: 0, disposeReplacement: 1,
  }

  assert.equal(process.platform, 'win32', 'scenario D uses Windows taskkill /T /F')
  const effectsD = join(root, 'effects-tree-kill.txt')
  const startFileD = join(root, 'tree-sleep-start.json')
  const treeParent = spawn(process.execPath, [HOST_PARENT, 'tree', root, effectsD, startFileD], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  trackedPids.add(treeParent.pid)
  let treeOut = ''; let treeErr = ''
  treeParent.stdout.setEncoding('utf8'); treeParent.stderr.setEncoding('utf8')
  treeParent.stdout.on('data', chunk => { treeOut += chunk }); treeParent.stderr.on('data', chunk => { treeErr += chunk })
  const payloadD = await waitFor(() => { const newline = treeOut.indexOf('\n'); return newline >= 0 ? JSON.parse(treeOut.slice(0, newline)) : undefined }, 'tree parent startup payload', 10000)
  trackedPids.add(payloadD.workerPid)
  assert.equal(payloadD.parentPid, treeParent.pid)
  assert.notEqual(payloadD.workerPid, payloadD.parentPid)
  await waitFor(() => existsSync(startFileD), 'tree worker entered long sleep', 10000)
  const sleepStartD = JSON.parse(readFileSync(startFileD, 'utf8'))
  assert.equal(sleepStartD.pid, payloadD.workerPid)
  const beforeTreeKill = supervisor.getRun(payloadD.runId)
  assert.equal(beforeTreeKill.status, 'running')
  assert.equal(beforeTreeKill.lease.pid, payloadD.workerPid)
  assert.equal(beforeTreeKill.lease.generation, 1)
  const taskkill = spawnSync('taskkill', ['/PID', String(payloadD.parentPid), '/T', '/F'], { encoding: 'utf8', timeout: 10000, windowsHide: true })
  assert.equal(taskkill.status, 0, 'taskkill status=' + String(taskkill.status) + ' stdout=' + taskkill.stdout + ' stderr=' + taskkill.stderr)
  await waitFor(() => !processAlive(payloadD.parentPid), 'tree parent killed', 5000)
  await delay(600)
  const workerSurvivedTreeKill = processAlive(payloadD.workerPid)
  let probeForceKilledWorker = false
  if (workerSurvivedTreeKill) {
    process.kill(payloadD.workerPid, 'SIGKILL'); probeForceKilledWorker = true
    await waitFor(() => !processAlive(payloadD.workerPid), 'surviving tree worker force-cleaned by probe', 5000)
  }
  const afterTreeKill = supervisor.getRun(payloadD.runId)
  assert.equal(afterTreeKill.status, 'running', 'an externally killed worker leaves the durable run for reconciliation')
  assert.equal(afterTreeKill.fenceGeneration, 1)
  assert.equal(afterTreeKill.lease.active, true, 'the old lease is not released by an external process kill')
  assert.ok(existsSync(effectsD) === false)
  await delay(Math.max(0, afterTreeKill.lease.expiresAt - Date.now() + 40))
  const tickD = supervisor.tickWatchdog({ autoRecover: true })
  assert.equal(tickD.recovered.launched.length, 1, 'expired lease after tree kill is recovered once')
  const replacementD = tickD.recovered.launched[0]
  trackedPids.add(replacementD.pid)
  const blockedD = await supervisor.waitForRun(payloadD.runId, { status: 'blocked', timeoutMs: 10000 })
  const stepsD = supervisor.listSteps(payloadD.runId)
  assert.equal(blockedD.blockedReason, 'effect_outcome_unknown')
  assert.equal(blockedD.workerStarts, 2)
  assert.equal(blockedD.fenceGeneration, 2)
  assert.equal(blockedD.lease.active, false)
  assert.equal(blockedD.lease.releaseReason, 'effect_outcome_unknown')
  assert.deepEqual(stepsD.map(step => [step.stepId, step.status, step.attempts]), [['tree-sleep', 'unknown', 1], ['tree-after', 'pending', 0]])
  assert.equal(existsSync(effectsD), false, 'the unreconciled non-retry-safe plan never advanced to tree-after')
  assert.ok(supervisor.listAlerts({ runId: payloadD.runId }).some(alert => alert.kind === 'effect_outcome_unknown' && alert.severity === 'critical'))
  await delay(120)
  const disposeD = readLines(join(dirname(supervisor.storeFile), 'dispose.log'))
  assert.equal(disposeD.filter(line => line.startsWith(payloadD.workerId + ' ')).length, 0)
  assert.equal(disposeD.filter(line => line.startsWith(blockedD.lease.workerId + ' ')).length, 1)
  report.D_windowsTaskkillTreeBehavior = {
    passed: true, hostParentPid: payloadD.parentPid, originalWorkerPid: payloadD.workerPid, originalWorkerId: payloadD.workerId,
    taskkillCommand: 'taskkill /PID ' + String(payloadD.parentPid) + ' /T /F', taskkillExitCode: taskkill.status,
    taskkillOutput: (taskkill.stdout || '').trim(), parentExited: !processAlive(payloadD.parentPid), workerAliveAfterTreeKill: workerSurvivedTreeKill,
    observedBehavior: workerSurvivedTreeKill
      ? 'Windows taskkill /T /F killed the host parent but the detached worker remained alive; the probe then force-killed the worker for cleanup before recovery testing.'
      : 'Windows taskkill /T /F killed the host parent and the detached worker together; the expired durable lease was recovered by a fresh worker.',
    probeForceKilledWorkerForCleanup: probeForceKilledWorker,
    afterTreeKill: { status: afterTreeKill.status, fenceGeneration: afterTreeKill.fenceGeneration, leaseActive: afterTreeKill.lease.active, leaseExpiresAt: afterTreeKill.lease.expiresAt },
    recoveredStatus: blockedD.status, blockedReason: blockedD.blockedReason, workerStarts: blockedD.workerStarts, fenceGeneration: blockedD.fenceGeneration,
    replacementWorkerPid: replacementD.pid, stepStatuses: stepsD.map(step => [step.stepId, step.status, step.attempts]), effects: readLines(effectsD),
    alerts: supervisor.listAlerts({ runId: payloadD.runId }).map(alert => ({ kind: alert.kind, severity: alert.severity })),
    semantics: 'A forced process-tree termination is treated as an interrupted non-retry-safe effect: the replacement worker records effect_outcome_unknown and blocks instead of repeating or advancing.',
  }
  report.summary = { runs: supervisor.snapshot().runs?.length ?? supervisor.listRuns().length, allScenariosPassed: true }
  report.ok = true
} catch (error) {
  report.ok = false
  report.error = { name: error.name, message: error.message, stack: error.stack }
} finally {
  for (const pid of trackedPids) { if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processAlive(pid)) { try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } } }
  await delay(300)
  try { supervisor?.close() } catch (error) { cleanup.closeError = error.message }
  await delay(120)
  try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); cleanup.removedStateRoot = !existsSync(root) } catch (error) { cleanup.removeError = error.message }
  cleanup.trackedProcessCount = trackedPids.size
  cleanup.remainingTrackedProcesses = [...trackedPids].filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid && processAlive(pid))
  cleanup.processesStillAlive = cleanup.remainingTrackedProcesses.length
  report.cleanup = cleanup
  report.finishedAt = new Date().toISOString()
  report.durationMs = Date.now() - startedAt
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = report.ok && cleanup.removedStateRoot && cleanup.processesStillAlive === 0 ? 0 : 1
}
