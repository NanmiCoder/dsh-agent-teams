// t11 automation core: durable queue, approvals, concurrency, branching,
// lease fencing, schedules and connector-verified GitHub triggers.
// SQLite/files are real; clocks and executors are deterministic test doubles.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, appendFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { AutomationEngine, AutomationError, AUTOMATION_LIMITS } from '../lib/automation.js'
import { DurableStateStore } from '../lib/durable-state.js'
import { parseGitHubWebhook, GitHubTriggerInbox } from '../lib/github-connector.js'

const ROOT = process.cwd()
const CRASH_WORKER = fileURLToPath(new URL('./fixtures/automation-crash-worker.mjs', import.meta.url))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (predicate, message = 'condition', timeoutMs = 4000) => { const end = Date.now() + timeoutMs; while (Date.now() < end) { if (predicate()) return; await wait(8) } throw new Error('timed out waiting for ' + message) }
const step = (id, extra = {}) => ({ id, title: 'Step ' + id, action: 'work', input: { label: id }, ...extra })
const template = (name, steps, extra = {}) => ({ name, steps, ...extra })
const approval = { approvedBy: 'human:reviewer', approvedAt: 1000, note: 'reviewed exact fixture' }
const codeOf = (fn, code, status) => assert.throws(fn, error => { assert.ok(error instanceof AutomationError, 'expected AutomationError, got ' + String(error)); assert.equal(error.code, code); if (status !== undefined) assert.equal(error.status, status); return true })
const rejectsCode = (promise, code, status) => assert.rejects(promise, error => { assert.ok(error instanceof AutomationError, 'expected AutomationError, got ' + String(error)); assert.equal(error.code, code); if (status !== undefined) assert.equal(error.status, status); return true })

function setup(t, startClock = 1000) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-auto-'))
  const engines = new Set(); const clock = { value: startClock }; const opened = []
  const open = (options = {}) => { const engine = new AutomationEngine(root, { now: () => clock.value, ...options }); engines.add(engine); opened.push(engine); return engine }
  t.after(() => { for (const engine of engines) { try { engine.close() } catch { /* already closed */ } } rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) })
  return { root, clock, open, opened }
}

test('durable staged queue, reorder, CAS, idempotent restart replay and ordered event pagination', t => {
  const h = setup(t); let engine = h.open()
  const A = template('alpha', [step('a')]); const B = template('beta', [step('b')])
  const first = engine.createRun({ ...A, staged: true }, { actor: 'human:alice', now: 1000, requestId: 'create-staged' })
  assert.equal(first.status, 'staged'); assert.equal(first.revision, 1); assert.equal(first.replayed, false); assert.equal(first.createdBy, 'human:alice')
  assert.deepEqual(engine.snapshot().queue, []); assert.equal(engine.listRuns().total, 1)
  const front = engine.startRun(first.id, { expectedRevision: 1, front: true, actor: 'human:alice', now: 1001, requestId: 'start-front' })
  assert.equal(front.run.status, 'queued'); assert.equal(front.run.revision, 2); assert.equal(front.replayed, false)
  const a = engine.createRun(A, { actor: 'human:alice', now: 1002 }); const b = engine.createRun(B, { actor: 'human:alice', now: 1003 })
  assert.deepEqual(engine.snapshot().queue, [first.id, a.id, b.id])
  const replayedStart = engine.startRun(first.id, { expectedRevision: 1, front: true, actor: 'human:alice', now: 1004, requestId: 'start-front' })
  assert.equal(replayedStart.replayed, true); assert.equal(replayedStart.run.status, 'queued'); assert.equal(replayedStart.run.revision, 2)
  codeOf(() => engine.startRun(first.id, { expectedRevision: 1, front: false, actor: 'human:alice', now: 1004, requestId: 'start-front' }), 'idempotency_conflict', 409)
  codeOf(() => engine.startRun(a.id, { expectedRevision: 1.5, now: 1005 }), 'invalid_request', 400)
  const reordered = engine.reorderRun(b.id, { expectedRevision: 1, beforeRunId: a.id }, { actor: 'human:alice', now: 1006, requestId: 'move-b' })
  assert.deepEqual(reordered.queue, [first.id, b.id, a.id]); assert.equal(reordered.run.revision, 2); assert.equal(reordered.replayed, false)
  const replayMove = engine.reorderRun(b.id, { expectedRevision: 1, beforeRunId: a.id }, { actor: 'human:alice', now: 1007, requestId: 'move-b' })
  assert.equal(replayMove.replayed, true); assert.deepEqual(replayMove.queue, [first.id, b.id, a.id])
  const paused = engine.pauseRun(a.id, { expectedRevision: 1, reason: 'wait for operator', actor: 'human:alice', now: 1008, requestId: 'pause-a' })
  assert.equal(paused.run.status, 'paused'); assert.equal(paused.run.revision, 2); assert.equal(paused.changed, true)
  assert.deepEqual(engine.snapshot().queue, [first.id, b.id])
  const resumed = engine.resumeRun(a.id, { expectedRevision: 2, front: true, actor: 'human:alice', now: 1009, requestId: 'resume-a' })
  assert.equal(resumed.run.status, 'queued'); assert.equal(resumed.run.revision, 3); assert.equal(resumed.changed, true)
  assert.deepEqual(engine.snapshot().queue, [a.id, first.id, b.id])
  // A config CAS is validated and persisted as its own revisioned resource.
  codeOf(() => engine.setConfig({ maxConcurrentRuns: 3 }, { expectedRevision: 1.5, now: 1010 }), 'invalid_request', 400)
  const cfg = engine.setConfig({ maxConcurrentRuns: 3 }, { expectedRevision: 1, actor: 'human:alice', now: 1010, requestId: 'cfg-1' })
  assert.equal(cfg.revision, 2); assert.equal(cfg.config.maxConcurrentRuns, 3)
  codeOf(() => engine.setConfig({ maxConcurrentRuns: 4 }, { expectedRevision: 1, now: 1011 }), 'revision_conflict', 409)
  const before = engine.listEvents({ limit: 2 }); assert.deepEqual(before.map(e => e.seq), [1, 2], 'cursor pages start at the oldest retained event')
  const next = engine.listEvents({ afterSeq: before.at(-1).seq, limit: 2 }); assert.ok(next.length > 0); assert.ok(next.every(e => e.seq > before.at(-1).seq)); assert.ok(next[0].seq < next.at(-1).seq)
  const allBefore = engine.listEvents({ limit: 500 })
  engine.close(); engine = h.open(); h.clock.value = 5000
  assert.equal(engine.getRun(a.id).status, 'queued'); assert.equal(engine.getRun(a.id).revision, 3); assert.deepEqual(engine.snapshot().queue, [a.id, first.id, b.id]); assert.equal(engine.snapshot().revision, 2)
  const replayCreate = engine.createRun({ ...A, staged: true }, { actor: 'human:alice', now: 9999, requestId: 'create-staged' })
  assert.equal(replayCreate.replayed, true); assert.equal(replayCreate.id, first.id); assert.equal(engine.listRuns().total, 3)
  codeOf(() => engine.createRun(B, { actor: 'human:alice', now: 9999, requestId: 'create-staged' }), 'idempotency_conflict', 409)
  assert.deepEqual(engine.listEvents({ limit: 500 }), allBefore)
  codeOf(() => engine.getRun('missing'), 'not_found', 404)
  engine.close(); codeOf(() => engine.listRuns(), 'state_unavailable', 503)
})

test('approval gates external effects, retry budgets are durable and exact dispatch keys are recorded', async t => {
  const h = setup(t); const engine = h.open()
  const run = engine.createRun(template('reviewed', [
    step('send', { sideEffect: true, requiresApproval: true }),
    step('transform', { dependsOn: ['send'], maxAttempts: 2 }),
    step('index', { dependsOn: ['transform'] }),
  ]), { actor: 'human:alice', now: 1000, requestId: 'create-reviewed' })
  assert.equal(run.steps[0].status, 'awaiting_approval'); assert.equal(run.steps[1].status, 'pending')
  const calls = []
  const executor = context => {
    calls.push({ key: context.idempotencyKey, action: context.step.input.label, attempt: context.attempt })
    if (context.step.id === 'transform' && context.attempt === 1) return { status: 'failed', error: 'transient parser timeout', retryable: true }
    return { status: 'completed', output: { label: context.step.input.label, attempt: context.attempt } }
  }
  let tick = engine.tick('worker-a', { now: 1010, executor, actor: 'worker:test' }); let approvedDigest = ''
  return tick.then(async result => {
    assert.deepEqual(result.processed, []); assert.deepEqual(calls, [])
    let current = engine.getRun(run.id); assert.equal(current.status, 'waiting_approval'); assert.equal(current.steps[0].status, 'awaiting_approval')
    codeOf(() => engine.approveStep(run.id, 'transform', { expectedRevision: current.revision, ...approval, now: 1011 }), 'step_not_awaiting_approval', 409)
    codeOf(() => engine.approveStep(run.id, 'send', { expectedRevision: current.revision - 1, ...approval, now: 1011 }), 'revision_conflict', 409)
    const approved = engine.approveStep(run.id, 'send', { expectedRevision: current.revision, ...approval, approvalId: 'apr_send_1', actor: 'human:reviewer', now: 1011, requestId: 'approve-send' })
    assert.equal(approved.run.status, 'running'); assert.equal(approved.run.steps[0].status, 'pending'); assert.equal(approved.run.steps[0].approval.approvalId, 'apr_send_1'); assert.equal(approved.run.steps[0].approval.digest.length, 64); approvedDigest = approved.run.steps[0].approval.digest
    const replay = engine.approveStep(run.id, 'send', { expectedRevision: current.revision, ...approval, approvalId: 'apr_send_1', actor: 'human:reviewer', now: 1099, requestId: 'approve-send' })
    assert.equal(replay.replayed, true); assert.equal(engine.getRun(run.id).revision, approved.run.revision)
    return engine.tick('worker-a', { now: 1012, executor, actor: 'worker:test' })
  }).then(async result => {
    assert.deepEqual(result.errors, []); assert.equal(result.processed.length, 4, 'send once, transform twice, index once')
    assert.deepEqual(result.processed.map(p => p.status), ['completed', 'pending', 'completed', 'completed'])
    assert.deepEqual(calls.map(c => c.key), [
      'agent-teams:automation:' + run.id + ':send:1', 'agent-teams:automation:' + run.id + ':transform:1', 'agent-teams:automation:' + run.id + ':transform:2', 'agent-teams:automation:' + run.id + ':index:1',
    ])
    const done = engine.getRun(run.id)
    assert.equal(done.status, 'completed'); assert.deepEqual(done.steps.map(s => s.status), ['completed', 'completed', 'completed']); assert.deepEqual(done.steps.map(s => s.attemptCount), [1, 2, 1])
    assert.equal(done.steps[1].error, undefined); assert.equal(done.steps[0].approval.digest, approvedDigest)
    assert.equal((await engine.tick('worker-b', { now: 1013, executor })).processed.length, 0)
  })
})

test('bounded concurrency, in-flight pause/resume and cooperative cancellation never repeat completed steps', async t => {
  const h = setup(t); const engine = h.open(); const gates = new Map(); const starts = []; const finished = []; let active = 0; let maxActive = 0
  const executor = async context => {
    const label = context.step.input.label
    if (label === 'gate') { active++; maxActive = Math.max(maxActive, active); starts.push(context.runId); await new Promise(resolve => gates.set(context.runId, resolve)); active--; finished.push({ runId: context.runId, stepId: context.stepId, attempt: context.attempt }); return { status: 'completed', output: { label, attempt: context.attempt } } }
    finished.push({ runId: context.runId, stepId: context.stepId, attempt: context.attempt }); return { status: 'completed', output: { label } }
  }
  const runs = ['one', 'two', 'three'].map(name => engine.createRun(template('concurrency ' + name, [step('gate', { input: { label: 'gate' } })]), { actor: 'human:alice', now: 2000 }))
  const p1 = engine.tick('worker-a', { now: 2000, executor }); const p2 = engine.tick('worker-b', { now: 2000, executor })
  await waitFor(() => starts.length === 2, 'two concurrent gates'); assert.equal(active, 2); assert.equal(maxActive, 2)
  const runningIds = engine.listRuns({ status: 'running' }).items.map(r => r.id).sort(); const queuedIds = engine.listRuns({ status: 'queued' }).items.map(r => r.id)
  assert.equal(runningIds.length, 2); assert.equal(queuedIds.length, 1); assert.equal(starts.includes(queuedIds[0]), false)
  const first = starts[0]; gates.get(first)()
  await waitFor(() => starts.length === 3, 'third run admitted after a slot frees'); assert.equal(maxActive, 2); assert.equal(active, 2)
  assert.ok(gates.has(starts[2])); gates.get(starts[1])(); gates.get(starts[2])()
  const results = await Promise.all([p1, p2]); const all = results.flatMap(r => r.processed)
  assert.equal(all.length, 3); assert.equal(new Set(all.map(p => p.runId)).size, 3); assert.equal(finished.length, 3); assert.ok(all.every(p => p.attempt === 1 && p.status === 'completed')); assert.equal(maxActive, 2)
  for (const run of runs) assert.equal(engine.getRun(run.id).status, 'completed')

  // Pause lets the one in-flight step settle; resume dispatches only the pending step.
  const pausing = engine.createRun(template('pausable', [step('gate', { input: { label: 'pause-gate' } }), step('quick', { dependsOn: ['gate'] })]), { actor: 'human:alice', now: 2100 })
  const pExecutor = context => { const label = context.step.input.label; if (label === 'pause-gate' || label === 'cancel-gate') { active++; starts.push(context.runId); return new Promise(resolve => gates.set(context.runId, () => { active--; finished.push({ runId: context.runId, stepId: context.stepId, attempt: context.attempt }); resolve({ status: 'completed', output: { label } }) })) } finished.push({ runId: context.runId, stepId: context.stepId, attempt: context.attempt }); return { status: 'completed', output: { label } } }
  const pTick = engine.tick('worker-p', { now: 2100, executor: pExecutor }); await waitFor(() => gates.has(pausing.id), 'pause gate start')
  let current = engine.getRun(pausing.id); assert.equal(current.status, 'running'); assert.equal(current.steps[0].status, 'running')
  const pause = engine.pauseRun(pausing.id, { expectedRevision: current.revision, reason: 'owner inspecting in-flight effect', actor: 'human:alice', now: 2101 }); assert.equal(pause.run.status, 'paused'); assert.equal(pause.run.steps[0].status, 'running')
  assert.deepEqual((await engine.tick('worker-q', { now: 2102, executor: pExecutor })).processed, [])
  gates.get(pausing.id)(); const pResult = await pTick; assert.equal(pResult.processed.length, 1); assert.equal(pResult.processed[0].stepId, 'gate')
  current = engine.getRun(pausing.id); assert.equal(current.status, 'paused'); assert.deepEqual(current.steps.map(s => s.status), ['completed', 'pending']); assert.equal(finished.filter(f => f.runId === pausing.id).length, 1)
  assert.deepEqual((await engine.tick('worker-q', { now: 2103, executor: pExecutor })).processed, [], 'a paused run remains dormant despite a completed step')
  const resume = engine.resumeRun(pausing.id, { expectedRevision: current.revision, actor: 'human:alice', now: 2104 }); assert.equal(resume.run.status, 'queued'); assert.equal(resume.changed, true)
  const pDone = await engine.tick('worker-q', { now: 2105, executor: pExecutor }); assert.deepEqual(pDone.processed.map(p => [p.stepId, p.attempt]), [['quick', 1]]); assert.equal(engine.getRun(pausing.id).status, 'completed'); assert.deepEqual(finished.filter(f => f.runId === pausing.id).map(f => f.stepId), ['gate', 'quick'])

  // Cancellation of a running safe step records the settled completion but never launches its successor.
  const cancelling = engine.createRun(template('cancellable', [step('gate', { input: { label: 'cancel-gate' } }), step('quick', { dependsOn: ['gate'] })]), { actor: 'human:alice', now: 2200 })
  const cTick = engine.tick('worker-c', { now: 2200, executor: pExecutor }); await waitFor(() => gates.has(cancelling.id), 'cancel gate start')
  current = engine.getRun(cancelling.id); const cancel = engine.cancelRun(cancelling.id, { expectedRevision: current.revision, reason: 'superseded by owner', actor: 'human:alice', now: 2201 }); assert.equal(cancel.run.status, 'cancelling'); assert.equal(cancel.run.steps[0].status, 'running')
  assert.deepEqual((await engine.tick('worker-d', { now: 2202, executor: pExecutor })).processed, [])
  gates.get(cancelling.id)(); const cResult = await cTick; assert.deepEqual(cResult.processed.map(p => [p.stepId, p.status]), [['gate', 'completed']]); assert.equal(cResult.errors.length, 0)
  const cancelled = engine.getRun(cancelling.id); assert.equal(cancelled.status, 'cancelled'); assert.deepEqual(cancelled.steps.map(s => s.status), ['completed', 'cancelled']); assert.equal(cancelled.finishedAt, 2200, 'the pinned worker clock settles the in-flight completion and finalizes cancellation at that instant')
  assert.deepEqual(finished.filter(f => f.runId === cancelling.id).map(f => f.stepId), ['gate'])
  codeOf(() => engine.resumeRun(cancelling.id, { expectedRevision: cancelled.revision, now: 2203 }), 'run_terminal', 409)
  assert.ok(engine.listEvents({ runId: cancelling.id, limit: 500 }).some(e => e.action === 'run_cancelled'))
})

test('unknown external outcomes fail closed until explicitly resolved; safe reruns reuse completed effects', async t => {
  const h = setup(t); const engine = h.open(); const calls = []
  const external = engine.createRun(template('external', [step('prepare'), step('charge', { dependsOn: ['prepare'], sideEffect: true }), step('finish', { dependsOn: ['charge'] })]), { actor: 'human:alice', now: 3000 })
  // Policy never still cannot override an explicit step-level approval requirement.
  const strict = engine.createRun(template('strict', [step('guarded', { sideEffect: true, requiresApproval: true })], { approvalPolicy: 'never' }), { actor: 'human:alice', now: 3000 })
  assert.equal(strict.steps[0].status, 'awaiting_approval'); assert.equal(external.steps[1].status, 'awaiting_approval')
  engine.approveStep(external.id, 'charge', { expectedRevision: external.revision, ...approval, approvalId: 'apr_initial_charge', now: 3001 })
  const first = await engine.tick('worker-ext', { now: 3010, executor: context => { calls.push(context.runId + ':' + context.stepId + ':' + context.attempt); if (context.step.id === 'charge') return { status: 'failed', error: 'gateway timeout after request write', retryable: true }; return { status: 'completed', output: { prepared: true } } } })
  assert.deepEqual(calls, [external.id + ':prepare:1', external.id + ':charge:1']); assert.equal(first.errors.length, 0)
  let parent = engine.getRun(external.id); assert.equal(parent.status, 'failed'); assert.deepEqual(parent.steps.map(s => s.status), ['completed', 'unknown', 'pending']); assert.equal(parent.steps[1].attemptCount, 1, 'side-effect failure is never silently retried'); assert.match(parent.steps[1].error, /gateway timeout/)
  assert.ok(engine.listEvents({ runId: external.id, limit: 500 }).some(e => e.action === 'step_unknown'))
  codeOf(() => engine.rerunRun(external.id, { now: 3011 }), 'unsafe_rerun', 409)
  codeOf(() => engine.forkRun(external.id, { mode: 'clone', now: 3011 }), 'unsafe_rerun', 409)
  codeOf(() => engine.forkRun(external.id, { mode: 'rerun_from', fromStepId: 'prepare', now: 3011 }), 'unsafe_rerun', 409)
  codeOf(() => engine.resolveUnknownStep(external.id, 'prepare', { expectedRevision: parent.revision, resolution: 'completed', now: 3012 }), 'step_not_unknown', 409)
  codeOf(() => engine.resolveUnknownStep(external.id, 'charge', { expectedRevision: parent.revision, resolution: 'bogus', now: 3012 }), 'invalid_request', 400)
  let resolved = engine.resolveUnknownStep(external.id, 'charge', { expectedRevision: parent.revision, resolution: 'retry', actor: 'human:operator', note: 'reconcile before retry', now: 3013, requestId: 'resolve-retry' })
  assert.equal(resolved.run.status, 'waiting_approval'); assert.equal(resolved.run.steps[1].status, 'awaiting_approval'); assert.equal(resolved.run.steps[1].approval, undefined); assert.equal(resolved.run.steps[1].attemptCount, 1)
  assert.equal(resolved.run.steps[1].dispatch, undefined)
  parent = engine.getRun(external.id)
  const approved = engine.approveStep(parent.id, 'charge', { expectedRevision: parent.revision, ...approval, approvalId: 'apr_charge', now: 3014 }); assert.equal(approved.run.status, 'running')
  const second = await engine.tick('worker-ext', { now: 3015, executor: context => { calls.push(context.runId + ':' + context.stepId + ':' + context.attempt); return context.step.id === 'charge' ? { status: 'unknown', error: 'operator must inspect ledger' } : { status: 'completed' } } })
  assert.deepEqual(second.processed.map(p => p.status), ['unknown']); parent = engine.getRun(external.id); assert.equal(parent.steps[1].status, 'unknown'); assert.equal(parent.steps[1].attemptCount, 2); assert.equal(parent.status, 'failed')
  resolved = engine.resolveUnknownStep(parent.id, 'charge', { expectedRevision: parent.revision, resolution: 'failed', error: 'ledger confirms no charge', actor: 'human:operator', note: 'confirmed absent', now: 3016 }); parent = resolved.run
  assert.equal(parent.status, 'failed'); assert.equal(parent.steps[1].status, 'failed'); assert.match(parent.steps[1].error, /ledger confirms/)
  // Once the external outcome is explicitly known failed, a new branch may retry it only after a fresh approval.
  const retry = engine.rerunRun(parent.id, { actor: 'human:operator', now: 3020, requestId: 'rerun-after-resolution' }); assert.equal(retry.status, 'queued'); assert.equal(retry.parentRunId, parent.id); assert.equal(retry.branchKind, 'rerun_failed'); assert.equal(retry.branchPointStepId, 'charge')
  assert.deepEqual(retry.steps.map(s => s.status), ['completed', 'awaiting_approval', 'pending']); assert.equal(retry.steps[0].reusedFromRunId, parent.id); assert.equal(retry.steps[1].approval, undefined); assert.equal(retry.steps[1].attemptCount, 0)
  assert.equal(engine.getRun(parent.id).steps[1].status, 'failed', 'branching never rewrites the parent')
  engine.approveStep(retry.id, 'charge', { expectedRevision: retry.revision, ...approval, approvalId: 'apr_charge_fresh', now: 3021 })
  const branchCalls = []
  const retryDone = await engine.tick('worker-retry', { now: 3022, executor: context => { branchCalls.push(context.runId + ':' + context.stepId + ':' + context.attempt); return { status: 'completed', output: context.step.id === 'charge' ? { charged: true } : { finished: true } } } })
  assert.equal(retryDone.errors.length, 0); assert.deepEqual(branchCalls, [retry.id + ':charge:1', retry.id + ':finish:1']); assert.equal(engine.getRun(retry.id).status, 'completed')

  // A failed safe step can be rerun while its completed external predecessor is reused without dispatch.
  const safeParent = engine.createRun(template('safe rerun', [step('publish', { sideEffect: true }), step('render', { dependsOn: ['publish'], maxAttempts: 1 }), step('notify', { dependsOn: ['render'] })], { approvalPolicy: 'never' }), { actor: 'human:alice', now: 3100 })
  // publish needs no approval under policy never; explicit approval is only required when requested or policy external_side_effects/always.
  const failRender = await engine.tick('worker-r', { now: 3101, executor: context => { calls.push(context.runId + ':' + context.stepId + ':' + context.attempt); return context.step.id === 'render' ? { status: 'failed', error: 'template parser crashed', retryable: true } : { status: 'completed', output: { published: true } } } })
  assert.deepEqual(failRender.processed.map(p => [p.stepId, p.status]), [['publish', 'completed'], ['render', 'failed']]); parent = engine.getRun(safeParent.id); assert.equal(parent.status, 'failed'); assert.equal(parent.steps[2].status, 'pending')
  const safeBranch = engine.rerunRun(safeParent.id, { actor: 'human:alice', now: 3102, requestId: 'safe-rerun' }); assert.equal(safeBranch.status, 'queued'); assert.deepEqual(safeBranch.steps.map(s => s.status), ['completed', 'pending', 'pending']); assert.equal(safeBranch.steps[0].reusedFromRunId, safeParent.id); assert.equal(safeBranch.steps[0].output.published, true)
  const before = calls.length; const safeDone = await engine.tick('worker-r', { now: 3103, executor: context => { calls.push(context.runId + ':' + context.stepId + ':' + context.attempt); return { status: 'completed', output: { step: context.step.id, attempt: context.attempt } } } })
  assert.equal(safeDone.errors.length, 0); assert.deepEqual(calls.slice(before), [safeBranch.id + ':render:1', safeBranch.id + ':notify:1']); assert.equal(calls.slice(before).some(key => key.includes(':publish:')), false)
  assert.equal(calls.filter(key => key === safeParent.id + ':publish:1').length, 1, 'the completed external step was dispatched exactly once across parent and branch')
  const child = engine.getRun(safeBranch.id); assert.equal(child.status, 'completed'); assert.equal(child.steps[0].output.published, true); assert.equal(child.steps[0].reusedFromRunId, safeParent.id)
  codeOf(() => engine.forkRun(child.id, { mode: 'rerun_from', fromStepId: 'publish', now: 3110 }), 'unsafe_rerun', 409)
  const forkSafe = engine.forkRun(child.id, { mode: 'rerun_from', fromStepId: 'render', name: 'render alternative', staged: true, actor: 'human:alice', now: 3111, requestId: 'fork-render' }); assert.equal(forkSafe.status, 'staged'); assert.equal(forkSafe.parentRunId, child.id); assert.equal(forkSafe.branchKind, 'rerun_from'); assert.equal(forkSafe.branchPointStepId, 'render'); assert.deepEqual(forkSafe.steps.map(s => s.status), ['completed', 'pending', 'pending']); assert.equal(forkSafe.steps[0].reusedFromRunId, child.id); assert.equal(engine.getRun(child.id).steps[1].status, 'completed')
})

test('run comparison distinguishes absent output from JSON null and reports reused versus changed steps', async t => {
  const h = setup(t); const engine = h.open(); let outputKind = 'absent'
  const executor = () => outputKind === 'null' ? { status: 'completed', output: null } : outputKind === 'object' ? { status: 'completed', output: { ok: true } } : { status: 'completed' }
  const make = async (name, kind) => { outputKind = kind; const run = engine.createRun(template(name, [step('a')]), { actor: 'human:alice', now: 4000 }); const result = await engine.tick('worker-cmp', { now: 4001, executor }); assert.equal(result.errors.length, 0); return engine.getRun(run.id) }
  const absent = await make('absent', 'absent'); const nil = await make('null', 'null'); const otherAbsent = await make('absent again', 'absent'); const object = await make('object', 'object')
  assert.equal(absent.steps[0].output, undefined); assert.equal(nil.steps[0].output, null)
  let cmp = engine.compareRuns(absent.id, otherAbsent.id, { now: 4002 }); assert.equal(cmp.sameStatus, true); assert.equal(cmp.sameOutcome, true); assert.equal(cmp.steps[0].outputChanged, false); assert.deepEqual(cmp.changedSteps, [])
  cmp = engine.compareRuns(absent.id, nil.id, { now: 4002 }); assert.equal(cmp.sameStatus, true); assert.equal(cmp.sameOutcome, false); assert.equal(cmp.steps[0].outputChanged, true); assert.equal(cmp.steps[0].sameOutcome, false); assert.deepEqual(cmp.changedSteps, ['a'])
  cmp = engine.compareRuns(nil.id, object.id, { now: 4002 }); assert.equal(cmp.sameOutcome, false); assert.equal(cmp.steps[0].outputChanged, true); assert.equal(cmp.completedBase, 1); assert.equal(cmp.completedCandidate, 1)
  const branched = engine.forkRun(absent.id, { mode: 'clone', staged: true, now: 4003 }); cmp = engine.compareRuns(absent.id, branched.id, { now: 4004 }); assert.deepEqual(cmp.reusedStepsCandidate, ['a']); assert.equal(cmp.steps[0].candidateReused, true); assert.equal(cmp.steps[0].candidateStatus, 'completed'); assert.equal(cmp.sameStatus, false)
})

test('dispatch lease is fenced by completion wall time, heartbeat ownership and explicit recovery', async t => {
  const h = setup(t, 5000); const engine = h.open(); const gates = []
  const side = engine.createRun(template('lease side effect', [step('send', { sideEffect: true })], { approvalPolicy: 'never' }), { actor: 'human:alice', now: 5000 })
  const executor = context => new Promise(resolve => gates.push({ context, resolve }))
  const stale = engine.tick('worker-old', { leaseMs: 1000, executor, processTriggers: false }); await waitFor(() => gates.length === 1, 'old worker claimed')
  const old = gates[0]; assert.equal(old.context.runId, side.id); assert.equal(old.context.attempt, 1)
  assert.equal(engine.heartbeat(old.context.dispatchToken, 'worker-old', { now: 5200, leaseMs: 1000 }).leaseExpiresAt, 6200, 'heartbeat renews the current owner lease')
  codeOf(() => engine.heartbeat(old.context.dispatchToken, 'worker-intruder', { now: 5250 }), 'lease_lost', 409)
  // A competing worker cannot claim the same run while its step is in flight.
  const busy = await engine.tick('worker-other', { now: 5260, leaseMs: 1000, executor: context => { throw new Error('must not run ' + context.runId) }, processTriggers: false }); assert.deepEqual(busy.processed, []); assert.equal(gates.length, 1)
  h.clock.value = 6300; old.resolve({ status: 'completed', output: { sent: true } })
  const staleResult = await stale; assert.equal(staleResult.processed.length, 0); assert.equal(staleResult.errors.length, 1); assert.equal(staleResult.errors[0].code, 'lease_expired')
  let current = engine.getRun(side.id); assert.equal(current.status, 'running'); assert.equal(current.steps[0].status, 'running', 'stale worker completion is not recorded'); assert.equal(current.steps[0].output, undefined)
  const recovered = engine.recover({ now: 6300 }); assert.deepEqual(recovered.recoveredSteps.map(s => [s.stepId, s.status]), [['send', 'unknown']]); assert.deepEqual(recovered.finalizedRuns, [])
  current = engine.getRun(side.id); assert.equal(current.status, 'failed'); assert.equal(current.steps[0].status, 'unknown'); assert.equal(current.steps[0].dispatch, undefined); assert.match(current.steps[0].error, /outcome unknown/)
  codeOf(() => engine.completeStep(old.context.dispatchToken, { status: 'completed', output: { late: true } }, { workerId: 'worker-old', now: 6301 }), 'lease_lost', 409)

  // A safe step with one allowed attempt fails at its budget rather than looping forever.
  const safe = engine.createRun(template('lease safe budget', [step('compute', { maxAttempts: 1 })]), { actor: 'human:alice', now: 7000 })
  const safeTick = engine.tick('worker-safe', { now: 7000, leaseMs: 1000, executor, processTriggers: false }); await waitFor(() => gates.length === 2, 'safe worker claimed'); gates[1].resolve({ status: 'completed', output: { late: true } }); const staleSafe = await safeTick
  // Explicit now:7000 pins completion time in the fake-clock test above; expire it using recovery at expiry.
  assert.equal(staleSafe.processed.length, 1, 'explicit fake-clock completion is deterministic before expiry')
  assert.equal(engine.getRun(safe.id).status, 'completed')
  const safe2 = engine.createRun(template('lease safe exhausted', [step('compute', { maxAttempts: 1 })]), { actor: 'human:alice', now: 8000 })
  let releaseSafe; const pending = engine.tick('worker-safe2', { leaseMs: 1000, executor: () => new Promise(resolve => { releaseSafe = resolve }), processTriggers: false }); await waitFor(() => releaseSafe !== undefined, 'safe2 claimed')
  h.clock.value = 9500; releaseSafe({ status: 'completed', output: { late: true } }); const stale2 = await pending; assert.equal(stale2.errors[0].code, 'lease_expired'); assert.equal(stale2.processed.length, 0)
  assert.deepEqual(engine.recover({ now: 9500 }).recoveredSteps.map(s => [s.runId, s.stepId, s.status]), [[safe2.id, 'compute', 'failed']]); current = engine.getRun(safe2.id); assert.equal(current.status, 'failed'); assert.equal(current.steps[0].status, 'failed'); assert.match(current.steps[0].error, /maximum number of attempts/)
  // No configured default lease is accidentally infinite or below the validation floor.
  await rejectsCode(engine.tick('worker-bad', { leaseMs: 999 }), 'invalid_request', 400); await rejectsCode(engine.tick('', {}), 'invalid_request', 400)
})

test('restart with a real crashed worker recovers safe retries and never replays an unknown external effect', async t => {
  const h = setup(t, 100000); let engine = h.open(); const leaseAt = 100000; const leaseMs = 2000; const crashLog = join(h.root, 'crash-executions.log')
  const side = engine.createRun(template('crash external', [step('charge', { sideEffect: true, maxAttempts: 3 }), step('after', { dependsOn: ['charge'] })], { approvalPolicy: 'never' }), { actor: 'human:alice', now: leaseAt - 10 })
  const safe = engine.createRun(template('crash safe', [step('compute', { maxAttempts: 2 })]), { actor: 'human:alice', now: leaseAt - 9 })
  engine.close()
  const child = spawn(process.execPath, [CRASH_WORKER, h.root, leaseAt, leaseMs, crashLog], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] }); let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk })
  const exit = await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('crash worker did not die; stderr=' + stderr)), 10000); child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }) }); child.once('error', reject) })
  assert.ok(exit.signal !== null || exit.code !== 0, 'child was forcibly terminated: ' + JSON.stringify(exit)); assert.equal(stderr, '')
  const lines = readFileSync(crashLog, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)); assert.equal(lines.length, 2, 'both steps started once before the process was killed'); assert.deepEqual(lines.map(x => x.stepId).sort(), ['charge', 'compute']); assert.ok(lines.every(x => x.attempt === 1 && x.pid === child.pid))
  engine = h.open();
  // Before lease expiry another worker cannot steal the crashed dispatches.
  assert.deepEqual(engine.recover({ now: leaseAt + leaseMs - 1 }).recoveredSteps, [])
  const recovered = engine.recover({ now: leaseAt + leaseMs }); assert.deepEqual(recovered.recoveredSteps.map(s => [s.runId, s.stepId, s.status]).sort(), [[safe.id, 'compute', 'pending'], [side.id, 'charge', 'unknown']].sort())
  let sideRun = engine.getRun(side.id); assert.equal(sideRun.status, 'failed'); assert.equal(sideRun.steps[0].status, 'unknown'); assert.equal(sideRun.steps[0].attemptCount, 1); assert.equal(sideRun.steps[1].status, 'pending')
  let safeRun = engine.getRun(safe.id); assert.equal(safeRun.status, 'running'); assert.equal(safeRun.steps[0].status, 'pending'); assert.equal(safeRun.steps[0].attemptCount, 1)
  const executed = []
  const done = await engine.tick('worker-successor', { now: leaseAt + leaseMs + 10, leaseMs, processTriggers: false, executor: context => { executed.push({ runId: context.runId, stepId: context.stepId, attempt: context.attempt }); return { status: 'completed', output: { attempt: context.attempt } } } })
  assert.equal(done.errors.length, 0); assert.deepEqual(executed.map(x => [x.runId, x.stepId, x.attempt]), [[safe.id, 'compute', 2]]); assert.equal(executed.some(x => x.runId === side.id), false, 'unknown external effect is never automatically re-executed')
  safeRun = engine.getRun(safe.id); assert.equal(safeRun.status, 'completed'); assert.equal(safeRun.steps[0].status, 'completed'); assert.equal(safeRun.steps[0].attemptCount, 2)
  sideRun = engine.getRun(side.id); assert.equal(sideRun.status, 'failed'); assert.equal(sideRun.steps[0].output, undefined)
  // The audit trail keeps both the reclaim and the unknown outcome after the reopen.
  const events = engine.listEvents({ limit: 500 }); const leaseRecovery = events.find(e => e.runId === side.id && e.action === 'leases_recovered'); assert.ok(leaseRecovery, 'lease recovery is audited against the affected run'); assert.equal(leaseRecovery.details.recovered, 1); assert.equal(leaseRecovery.details.status, 'failed'); assert.equal(events.some(e => e.runId === side.id && e.action === 'step_completed'), false); assert.ok(events.some(e => e.runId === safe.id && e.action === 'step_claimed' && e.details?.attempt === 2))
})

test('manual, recurring and verified GitHub triggers dedupe durably, bind bot identity and bound catch-up', async t => {
  const h = setup(t, 0); let engine = h.open(); const trivial = template('triggered', [step('work')])
  // Supplied ids are preserved on create and guarded by expectedRevision on update/delete.
  const manual = engine.saveTrigger({ id: 'trg_manual_fixture', name: 'manual', type: 'manual', run: trivial }, { expectedRevision: 0, actor: 'human:alice', now: 100, requestId: 'save-manual' })
  assert.equal(manual.id, 'trg_manual_fixture'); assert.equal(manual.created, true); assert.equal(manual.revision, 1); assert.equal(manual.schedule, undefined)
  const fired = engine.fireTrigger(manual.id, { actor: 'human:alice', now: 101, requestId: 'fire-1' }); assert.equal(fired.status, 'queued'); assert.equal(fired.triggerId, manual.id); assert.match(fired.triggerOccurrence, /^manual:/); assert.equal(fired.requestId, 'fire-1')
  const replay = engine.fireTrigger(manual.id, { actor: 'human:alice', now: 102, requestId: 'fire-1' }); assert.equal(replay.replayed, true); assert.equal(replay.id, fired.id); assert.equal(engine.listRuns().total, 1)
  codeOf(() => engine.fireTrigger(manual.id, { expectedRevision: 1.5, now: 102 }), 'invalid_request', 400)
  const disabled = engine.saveTrigger({ id: manual.id, name: 'manual disabled', type: 'manual', enabled: false, run: trivial }, { expectedRevision: 1, actor: 'human:alice', now: 103 }); assert.equal(disabled.created, false); assert.equal(disabled.revision, 2); assert.equal(disabled.enabled, false)
  codeOf(() => engine.fireTrigger(manual.id, { now: 104 }), 'trigger_disabled', 409); codeOf(() => engine.saveTrigger({ id: manual.id, name: 'changed', type: 'schedule', intervalMs: 1000, run: trivial }, { expectedRevision: 2, now: 104 }), 'invalid_request', 400)
  codeOf(() => engine.deleteTrigger(manual.id, { expectedRevision: 1 }, { now: 105 }), 'revision_conflict', 409); assert.equal(engine.deleteTrigger(manual.id, { expectedRevision: 2 }, { actor: 'human:alice', now: 105, requestId: 'del-manual' }).deleted, true); codeOf(() => engine.getTrigger(manual.id), 'not_found', 404)

  const cfg = engine.setConfig({ maxConcurrentRuns: 3, maxCatchUpOccurrences: 3, defaultLeaseMs: 5000 }, { expectedRevision: 1, now: 500, actor: 'human:alice' }); assert.equal(cfg.revision, 2)
  const recurring = engine.saveTrigger({ name: 'every second', type: 'schedule', intervalMs: 1000, startAt: 1000, run: trivial }, { expectedRevision: 0, actor: 'human:alice', now: 500 })
  assert.equal(recurring.id.startsWith('trg_'), true); assert.deepEqual(recurring.schedule, { intervalMs: 1000, nextRunAt: 1000 })
  let due = engine.materializeDueSchedules({ now: 999 }); assert.deepEqual(due.createdRunIds, []); assert.deepEqual(due.processed, []); assert.deepEqual(due.skippedOccurrences, [])
  due = engine.materializeDueSchedules({ now: 1000 }); assert.equal(due.createdRunIds.length, 1); assert.deepEqual(due.processed, [{ triggerId: recurring.id, count: 1, nextRunAt: 2000 }]); assert.deepEqual(due.skippedOccurrences, [])
  const occ = engine.getRun(due.createdRunIds[0]); assert.equal(occ.triggerId, recurring.id); assert.equal(occ.triggerOccurrence, '1000'); assert.equal(occ.status, 'queued')
  assert.deepEqual(engine.materializeDueSchedules({ now: 1000 }).createdRunIds, [], 'same instant delivery is idempotent')
  due = engine.materializeDueSchedules({ now: 10000 }); assert.equal(due.createdRunIds.length, 3, 'catch-up allowance bounds newly materialized runs'); assert.deepEqual(due.skippedOccurrences, [{ triggerId: recurring.id, skipped: 6, nextRunAt: 8000 }], 'skip result names the first retained occurrence'); assert.deepEqual(due.processed, [{ triggerId: recurring.id, count: 3, nextRunAt: 11000 }])
  assert.deepEqual(due.createdRunIds.map(id => engine.getRun(id).triggerOccurrence), ['8000', '9000', '10000']); assert.equal(engine.getTrigger(recurring.id).schedule.nextRunAt, 11000)
  assert.equal(engine.listEvents({ limit: 500 }).filter(e => e.action === 'schedule_occurrences_skipped').length, 1); assert.equal(engine.listEvents({ limit: 500 }).find(e => e.action === 'schedule_occurrences_skipped').details.skipped, 6)
  assert.deepEqual(engine.materializeDueSchedules({ now: 10000 }).createdRunIds, [])
  // Internal delivery witnesses are distinct from public idempotency receipts and survive reopen.
  const auditStore = new DurableStateStore(engine.file); const keys = auditStore.transact('test-inspect', tx => tx.list('receipts').map(r => r.key)); auditStore.close(); assert.ok(keys.includes('req:del-manual')); assert.ok(keys.some(k => k.startsWith('delivery:schedule:' + recurring.id + ':1000')))
  engine.close(); engine = h.open(); assert.equal(engine.getTrigger(recurring.id).schedule.nextRunAt, 11000); assert.deepEqual(engine.materializeDueSchedules({ now: 10000 }).createdRunIds, []); assert.equal(engine.materializeDueSchedules({ now: 12000 }).createdRunIds.length, 2, '11000 and 12000 after restart, never older skipped occurrences')

  // Real connector verification (synthetic HMAC secret) is the only producer of trusted events in this test.
  const secret = 'whsec_automation_unit_only'; const botLogin = 'Agent-Bot'; const repository = { owner: 'octo', name: 'demo' }; const issue = { number: 42, title: 'Fix parser', body: 'Details', state: 'open', assignees: [{ login: botLogin }], updated_at: '2026-12-01T10:00:00Z' }; const repoPayload = { name: 'demo', owner: { login: 'octo' } }
  const make = (event, delivery, payload) => { const raw = JSON.stringify(payload); return { rawBody: raw, headers: { 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'), 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery } } }
  const gate = { secret, allowedActors: ['alice'], expectedRepository: 'octo/demo', botLogin }
  const assigned = parseGitHubWebhook({ ...gate, ...make('issues', 'delivery-a1', { action: 'assigned', repository: repoPayload, issue, assignee: { login: botLogin }, sender: { login: 'alice' } }) })
  const comment = parseGitHubWebhook({ ...gate, ...make('issue_comment', 'delivery-c1', { action: 'created', repository: repoPayload, issue, comment: { id: 9001, body: '  /agent-teams inspect this\nsecond line', user: { login: 'alice' }, created_at: '2026-12-01T12:00:00Z' } }) })
  assert.equal(assigned.trust, 'github-webhook-hmac-sha256'); assert.equal(comment.trust, 'github-webhook-hmac-sha256')
  // Filters are validated: missing bot identity is refused and human actors may not include that bot.
  codeOf(() => engine.saveTrigger({ name: 'bad github', type: 'github', run: trivial, github: { event: 'issue_assigned' } }, { now: 13000 }), 'invalid_request', 400)
  codeOf(() => engine.saveTrigger({ name: 'bad github', type: 'github', run: trivial, github: { event: 'issue_assigned', botLogin: 'Agent-Bot', actors: ['alice', 'agent-bot'] } }, { now: 13000 }), 'invalid_request', 400)
  codeOf(() => engine.saveTrigger({ name: 'bad github', type: 'github', run: trivial, github: { event: 'issue_assigned', botLogin: 'Agent-Bot', assignedTo: 'someone-else' } }, { now: 13000 }), 'invalid_request', 400)
  const ghIssue = engine.saveTrigger({ id: 'trg_github_issue', name: 'assigned issue', type: 'github', run: trivial, github: { event: 'issue_assigned', repository: 'OCTO/DEMO', actors: ['Alice'], botLogin: 'agent-bot' } }, { expectedRevision: 0, actor: 'human:alice', now: 13000 })
  assert.equal(ghIssue.github.assignedTo, 'agent-bot'); assert.equal(ghIssue.github.repository, 'OCTO/DEMO')
  const ghComment = engine.saveTrigger({ id: 'trg_github_comment', name: 'command comment', type: 'github', run: trivial, github: { event: 'issue_comment', repository: 'octo/demo', actors: ['ALICE'], botLogin: 'agent-bot', commandPrefix: '/agent-teams' } }, { expectedRevision: 0, actor: 'human:alice', now: 13001 })
  const inbox = new GitHubTriggerInbox(join(h.root, 'connector-inbox')); const accepted = inbox.ingest([assigned, comment], '2026-12-01T12:00:01Z'); assert.equal(accepted.accepted.length, 2); assert.equal(accepted.duplicates, 0)
  const beforeGhRuns = engine.listRuns().total
  let ingested = engine.ingestGitHubEvent(accepted.accepted[0], { now: 13010, actor: 'github-connector' }); assert.equal(ingested.accepted, 1); assert.equal(ingested.duplicates, 0); assert.equal(ingested.runIds.length, 1)
  const ghRun = engine.getRun(ingested.runIds[0]); assert.equal(ghRun.createdBy, 'github-trigger:alice'); assert.equal(ghRun.triggerId, ghIssue.id); assert.equal(ghRun.triggerOccurrence, 'webhook:delivery-a1'); assert.deepEqual(ghRun.github, { eventId: 'webhook:delivery-a1', kind: 'issue_assigned', repository: 'octo/demo', issueNumber: 42, actor: 'alice', assignedTo: 'Agent-Bot' })
  const dup = engine.ingestGitHubEvent(accepted.accepted[0], { now: 13011, actor: 'github-connector' }); assert.equal(dup.accepted, 0); assert.equal(dup.duplicates, 1); assert.deepEqual(dup.runIds, ingested.runIds); assert.equal(engine.listRuns().total, beforeGhRuns + 1)
  ingested = engine.ingestGitHubEvent(accepted.accepted[1], { now: 13012, actor: 'github-connector' }); assert.equal(ingested.accepted, 1); const cmdRun = engine.getRun(ingested.runIds[0]); assert.equal(cmdRun.triggerId, ghComment.id); assert.equal(cmdRun.github.kind, 'issue_comment'); assert.equal(cmdRun.triggerOccurrence, 'webhook:delivery-c1:comment:9001'); assert.equal(cmdRun.github.eventId, 'webhook:delivery-c1:comment:9001')
  const totalGhRuns = engine.listRuns().total
  // The runtime adapter independently enforces human/bot identity, repository and command prefix, even if a caller fabricates trust labels.
  const forgedTrust = { ...assigned, eventId: 'poll:test-forged-identity', trust: 'github-authenticated-poll', assignedTo: 'some-other-app' }; const otherBot = engine.ingestGitHubEvent(forgedTrust, { now: 13013 }); assert.equal(otherBot.accepted, 0); assert.equal(otherBot.runIds.length, 0)
  assert.equal(engine.ingestGitHubEvent({ ...forgedTrust, eventId: 'poll:test-bot-actor', assignedTo: 'agent-bot', actor: 'AGENT-BOT' }, { now: 13013 }).accepted, 0)
  assert.equal(engine.ingestGitHubEvent({ ...forgedTrust, eventId: 'poll:test-mallory', assignedTo: 'agent-bot', actor: 'mallory' }, { now: 13013 }).accepted, 0)
  assert.equal(engine.ingestGitHubEvent({ ...forgedTrust, eventId: 'poll:test-repo', assignedTo: 'agent-bot', repository: 'octo/other' }, { now: 13013 }).accepted, 0)
  const cmd = { ...comment, eventId: 'poll:test-comment', trust: 'github-authenticated-poll', assignedTo: 'agent-bot', actor: 'ALICE' }
  assert.equal(engine.ingestGitHubEvent({ ...cmd, body: 'please do something without the command prefix' }, { now: 13013 }).accepted, 0)
  codeOf(() => engine.ingestGitHubEvent({ ...forgedTrust, untrustedContent: false }, { now: 13013 }), 'untrusted_event', 400)
  codeOf(() => engine.ingestGitHubEvent({ ...forgedTrust, trust: 'human-typed' }, { now: 13013 }), 'untrusted_event', 400)
  codeOf(() => engine.ingestGitHubEvent({ ...forgedTrust, createdAt: 'yesterday' }, { now: 13013 }), 'untrusted_event', 400)
  codeOf(() => engine.ingestGitHubEvent({ ...forgedTrust, issueTitle: 'bad\u0000title' }, { now: 13013 }), 'untrusted_event', 400)
  assert.equal(engine.listRuns().total, totalGhRuns, 'ignored or malformed events never create runs')
  // Duplicate survives a fresh process/store handle, and the run remains a normal approval-capable automation.
  engine.close(); engine = h.open(); const afterRestart = engine.ingestGitHubEvent(accepted.accepted[1], { now: 14000 }); assert.equal(afterRestart.duplicates, 1); assert.equal(afterRestart.accepted, 0); assert.equal(engine.listRuns().total, totalGhRuns)
  assert.ok(engine.listEvents({ limit: 500 }).some(e => e.action === 'github_event_ingested')); assert.equal(JSON.stringify(engine.snapshot()).includes('whsec_automation_unit_only'), false)
})
