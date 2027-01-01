/** Probe-only host process. It creates or starts one approved run in the real supervisor, prints one JSON line, then exits (or stays alive only in tree-kill mode). */
import { BackgroundSupervisor } from '../../lib/background-supervisor.js'
import { fileURLToPath } from 'node:url'

const [mode, stateRoot, effects, startFile] = process.argv.slice(2)
if (!mode || !stateRoot || !effects) throw new Error('usage: host-parent <complete|queued|crash|tree> <stateRoot> <effects> [startFile]')
const EXECUTOR = fileURLToPath(new URL('./background-supervisor-executor.mjs', import.meta.url))
const approval = { approvalId: 'apr_probe_host_parent', approvedBy: 'probe:parent-host-process', scope: 'real detached background probe; ' + mode, approvedAt: Date.now() }
const base = { teamId: 'team-probe', title: 'Probe host parent ' + mode, approval, executor: EXECUTOR }
let input
if (mode === 'complete') {
  input = { ...base, heartbeatMs: 100, leaseMs: 1500, stallAfterMs: 500, steps: [
    { stepId: 'parent-exit-1', payload: { action: 'append', file: effects, text: 'parent-exit-1', delayMs: 350 } },
    { stepId: 'parent-exit-2', payload: { action: 'append', file: effects, text: 'parent-exit-2', delayMs: 350 } },
  ] }
} else if (mode === 'queued') {
  input = { ...base, heartbeatMs: 100, leaseMs: 1500, stallAfterMs: 500, steps: [
    { stepId: 'external-cli-1', payload: { action: 'append', file: effects, text: 'external-cli-1', delayMs: 40 } },
    { stepId: 'external-cli-2', payload: { action: 'append', file: effects, text: 'external-cli-2', delayMs: 40 } },
  ] }
} else if (mode === 'crash') {
  input = { ...base, heartbeatMs: 80, leaseMs: 900, stallAfterMs: 280, steps: [
    { stepId: 'watch-1', payload: { action: 'append', file: effects, text: 'watch-1', delayMs: 30 } },
    { stepId: 'watch-2', retrySafe: true, payload: { action: 'append', file: effects, text: 'watch-2', crashOnAttempt: 1 } },
    { stepId: 'watch-3', payload: { action: 'append', file: effects, text: 'watch-3', delayMs: 30 } },
  ] }
} else if (mode === 'tree') {
  if (!startFile) throw new Error('tree mode requires startFile')
  input = { ...base, heartbeatMs: 100, leaseMs: 1800, stallAfterMs: 550, steps: [
    { stepId: 'tree-sleep', payload: { action: 'sleep', startFile, waitMs: 20000 } },
    { stepId: 'tree-after', payload: { action: 'append', file: effects, text: 'tree-must-not-run' } },
  ] }
} else throw new Error('unknown mode ' + mode)

const supervisor = new BackgroundSupervisor({ stateRoot })
let created
let worker
if (mode === 'queued') created = supervisor.createRun(input)
else { const started = supervisor.startRun(input); created = started.run; worker = started.worker }
const payload = { mode, runId: created.runId, parentPid: process.pid, workerPid: worker?.pid ?? null, workerId: worker?.workerId ?? null, entry: worker?.entry ?? null, startedAt: Date.now() }
if (mode === 'queued') {
  supervisor.close()
  process.stdout.write(JSON.stringify(payload) + '\n')
} else if (mode === 'tree') {
  // The supervisor handle stays open while the parent is alive; the worker is a separate detached process.
  process.stdout.write(JSON.stringify(payload) + '\n')
  setInterval(() => {}, 1000)
} else {
  // Deliberately drop the control-plane handle and exit while the approved run is still executing.
  supervisor.close()
  process.stdout.write(JSON.stringify(payload) + '\n', () => process.exit(0))
}
