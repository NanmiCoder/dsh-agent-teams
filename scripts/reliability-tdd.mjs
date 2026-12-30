// Reliability regressions: bounded transient retries, concurrent-task caps, and
// restart recovery from the durable team.json checkpoint. No real model calls.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_MAX_CONCURRENT_TASKS, DEFAULT_MAX_TASK_RETRIES, DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS, TRANSIENT_MEMBER_FAILURE_CODES, activeTaskCount, isTransientMemberFailure,
  resolveMaxConcurrentTasks, resolveTaskRetryPolicy, retryDelayMs,
} from '../lib/reliability.js'
import { installTeamScheduler } from '../lib/scheduler.js'
import { failMemberOpenAttempt } from '../lib/members.js'
import { createTeamDir, readMailbox, readTeam, withTeamLock, writeTeam } from '../lib/state.js'
import { Config } from '../lib/index.js'

// Polling helpers stay on real wall time even when a test freezes retry timers.
// They still time out on a missing dispatch instead of stalling with fake time.
const nativeSetTimeout = setTimeout
const sleep = ms => new Promise(resolve => nativeSetTimeout(resolve, ms))
async function eventually(predicate, label = 'condition') {
  const deadline = performance.now() + 4000
  while (performance.now() < deadline) {
    if (await predicate()) return
    await sleep(8)
  }
  assert.fail(`timed out waiting for ${label}`)
}
const memberDef = (name, status = 'idle') => ({ id: `member-${name}`, name, status, joinedAt: 100, provider: 'fake', model: 'primary' })
const taskDef = (id, assignee, status = 'pending', extra = {}) => ({
  id, subject: `work ${id}`, assignee, status, dependencies: [], createdAt: 100, updatedAt: 100, ...extra,
})

async function fixture(t, { team, memberNames = ['alpha'], maxConcurrentTasks, policy, workspace: existing, root: existingRoot, cleanup = true } = {}) {
  const workspace = existing ?? await mkdtemp(join(tmpdir(), 'agent-teams-reliability-'))
  const root = existingRoot ?? join(workspace, '.agent-teams')
  const lockKey = `team:${root}:team`
  if (team !== undefined) await createTeamDir(root, team)
  const session = id => ({ id, header: { cwd: workspace, seedLength: 0 }, events: [], append() {} })
  const captain = { id: 'captain', status: 'idle', session: session('captain'), steers: [], steer(message) { this.steers.push(message) } }
  const agents = new Map([[captain.id, captain]])
  for (const name of memberNames) agents.set(`member-${name}`, { id: `member-${name}`, status: 'idle', session: session(`member-${name}`) })
  const listeners = new Map()
  const dispatches = []
  const warnings = []
  const ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    logger: { debug() {}, warn(message) { warnings.push(message) } },
  }
  const scheduler = installTeamScheduler(ctx, {
    stateDir: '.agent-teams', maxConcurrentTasks,
    async dispatch(_captain, _teamId, name, text, _signal, _mode, attemptId) {
      dispatches.push({ name, text, attemptId, at: Date.now() })
      const agent = agents.get(`member-${name}`)
      if (agent !== undefined) agent.status = 'running'
      return true
    },
  })
  if (cleanup) t.after(async () => {
    await rm(workspace, { recursive: true, force: true })
    assert.deepEqual(warnings, [], `scheduler warnings: ${warnings.join('; ')}`)
  })
  const load = () => readTeam(root, 'team')
  const update = change => withTeamLock(lockKey, async () => {
    const state = await load()
    change(state)
    await writeTeam(root, state)
  })
  const fail = async (name, code, message = `simulated ${code}`) => {
    const state = await load()
    const member = state.members.find(candidate => candidate.name === name)
    const task = state.tasks.find(candidate => candidate.assignee === name && (candidate.status === 'claimed' || candidate.status === 'in_progress'))
    assert.ok(member && task, `open attempt for ${name}`)
    // Host emits agent/error while the child works, then recordFailure waits for it to settle.
    // The test models that settlement boundary before invoking the durable classifier.
    agents.get(member.id).status = 'idle'
    return failMemberOpenAttempt(ctx, root, 'team', name, { code, message }, captain.session,
      { captainSessionId: captain.id, memberId: member.id, task }, policy)
  }
  return { workspace, root, lockKey, captain, agents, listeners, dispatches, warnings, scheduler, ctx, load, update, fail,
    kickTeam: () => scheduler.kickTeam(workspace, 'team'),
    kick: name => scheduler.kickMember(workspace, 'team', name),
    mailbox: async () => readMailbox(root, 'team', 'captain'),
  }
}

test('retry and concurrency defaults are backward compatible and invalid values fail fast', () => {
  const defaults = Config({})
  assert.equal(defaults.maxTaskRetries, 2)
  assert.equal(defaults.retryBaseDelayMs, 1000)
  assert.equal(defaults.retryMaxDelayMs, 30000)
  assert.equal(defaults.maxConcurrentTasks, 8)
  assert.equal(Config({ maxTaskRetries: 0, maxConcurrentTasks: 0 }).maxTaskRetries, 0, 'schema accepts explicitly disabled retries')
  assert.equal(Config({ maxConcurrentTasks: 0 }).maxConcurrentTasks, 0, 'schema accepts explicitly unlimited concurrency')
  for (const invalid of [{ maxTaskRetries: -1 }, { maxTaskRetries: 101 }, { maxTaskRetries: 1.5 }, { retryBaseDelayMs: 0 }, { retryMaxDelayMs: 0 }, { maxConcurrentTasks: -1 }, { maxConcurrentTasks: 1.5 }]) {
    assert.throws(() => Config(invalid), `schema rejects ${JSON.stringify(invalid)}`)
  }
  assert.equal(DEFAULT_MAX_TASK_RETRIES, 2)
  assert.equal(DEFAULT_RETRY_BASE_DELAY_MS, 1000)
  assert.equal(DEFAULT_RETRY_MAX_DELAY_MS, 30000)
  assert.equal(DEFAULT_MAX_CONCURRENT_TASKS, 8)
  assert.deepEqual(resolveTaskRetryPolicy({}), { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 30000 })
  assert.equal(resolveMaxConcurrentTasks(undefined), 8)
  assert.equal(resolveMaxConcurrentTasks(0), 0)
  assert.equal(resolveMaxConcurrentTasks(3), 3)
  for (const invalid of [-1, 1.5, Number.NaN]) assert.throws(() => resolveMaxConcurrentTasks(invalid), /maxConcurrentTasks/)
  assert.throws(() => resolveTaskRetryPolicy({ maxTaskRetries: -1 }), /maxTaskRetries/)
  assert.throws(() => resolveTaskRetryPolicy({ maxTaskRetries: 101 }), /maxTaskRetries/)
  assert.throws(() => resolveTaskRetryPolicy({ retryBaseDelayMs: 0 }), /retryBaseDelayMs/)
  assert.throws(() => resolveTaskRetryPolicy({ retryBaseDelayMs: 200, retryMaxDelayMs: 100 }), /retryMaxDelayMs/)
  const policy = { maxRetries: 4, baseDelayMs: 25, maxDelayMs: 90 }
  assert.deepEqual([1, 2, 3, 4, 5].map(n => retryDelayMs(n, policy)), [25, 50, 90, 90, 90])
  assert.throws(() => retryDelayMs(0, policy), /ordinal/)
  for (const code of ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED']) {
    assert.ok(TRANSIENT_MEMBER_FAILURE_CODES.has(code))
    assert.equal(isTransientMemberFailure(code), true, code)
  }
  for (const code of ['AUTH', 'QUOTA', 'ACCOUNT_SUSPENDED', 'MISSING_CREDENTIAL', 'CONTEXT_WINDOW_EXCEEDED', 'MAX_TOKENS', 'UNKNOWN']) {
    assert.equal(isTransientMemberFailure(code), false, code)
  }
  assert.equal(isTransientMemberFailure(undefined), false)
  assert.equal(activeTaskCount([
    { status: 'pending' }, { status: 'claimed' }, { status: 'in_progress' }, { status: 'completed' }, { status: 'failed' }, { status: 'cancelled' },
  ]), 2)
})

test('transient failure retries the same task with exponential backoff, then stops at the budget', async t => {
  // Backoff is durable wall-clock state. Freeze Date and timers so real lock/
  // fsync latency on a loaded Windows runner cannot legitimately consume the
  // short test backoff before the duplicate-dispatch assertions run. A retry
  // wake fires only when this test explicitly advances the clock with tick().
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const policy = resolveTaskRetryPolicy({ maxTaskRetries: 2, retryBaseDelayMs: 40, retryMaxDelayMs: 60 })
  const now = Date.now()
  const f = await fixture(t, {
    policy, maxConcurrentTasks: 1, memberNames: ['alpha'],
    team: { id: 'team', name: 'Reliability', captainSessionId: 'captain', createdAt: now, taskSeq: 2,
      members: [memberDef('alpha')], tasks: [taskDef('t1', 'alpha')] },
  })
  await f.kick('alpha')
  assert.equal(f.dispatches.length, 1)
  const first = (await f.load()).tasks[0]
  assert.equal(first.status, 'claimed')
  assert.equal(first.attempt, 1)
  assert.ok(first.attemptId)
  assert.equal(f.dispatches[0].attemptId, first.attemptId)
  assert.equal(f.captain.steers.length, 0)

  const beforeFirst = Date.now()
  assert.equal(await f.fail('alpha', 'RATE_LIMIT', 'provider busy'), true)
  const afterFirst = Date.now()
  const pending1 = (await f.load()).tasks[0]
  assert.equal(pending1.status, 'pending')
  assert.equal(pending1.assignee, 'alpha')
  assert.equal(pending1.attempt, 1, 'retry preserves the attempt counter and history')
  assert.equal(pending1.attemptId, undefined)
  assert.equal(pending1.output, undefined)
  assert.equal(pending1.retryCount, 1)
  assert.equal(pending1.retryCode, 'RATE_LIMIT')
  assert.match(pending1.retryReason, /provider busy.*RATE_LIMIT/)
  assert.ok(pending1.retryAfter >= beforeFirst + 40 && pending1.retryAfter <= afterFirst + 40, 'first backoff is 40ms')
  const member1 = (await f.load()).members[0]
  assert.equal(member1.status, 'idle')
  assert.match(member1.lastError, /RATE_LIMIT/)
  assert.equal((await f.mailbox()).length, 0, 'a scheduled retry is not a terminal captain failure')
  const disk1 = JSON.parse(await readFile(join(f.root, 'team', 'team.json'), 'utf8'))
  assert.equal(disk1.tasks[0].retryAfter, pending1.retryAfter)
  assert.equal(disk1.tasks[0].retryCount, 1)

  await Promise.all([f.kick('alpha'), f.kick('alpha'), f.kick('alpha')])
  assert.equal(f.dispatches.length, 1, 'a not-yet-due retry is never dispatched twice')
  t.mock.timers.tick(39)
  await f.kick('alpha') // serialize behind any wake that fired prematurely
  assert.equal(f.dispatches.length, 1, 'no retry dispatch before its durable due time')
  t.mock.timers.tick(1)
  await eventually(() => f.dispatches.length === 2, 'first automatic retry')
  const secondDispatch = f.dispatches[1]
  assert.equal(secondDispatch.name, 'alpha')
  assert.ok(secondDispatch.at >= pending1.retryAfter, 'first retry waits for its durable due time')
  assert.match(secondDispatch.text, /Automatic retry 1 \(RATE_LIMIT\)/)
  assert.match(secondDispatch.text, /same task/i)
  assert.ok(secondDispatch.text.includes('Task: t1'))
  const second = (await f.load()).tasks[0]
  assert.equal(second.status, 'claimed')
  assert.equal(second.attempt, 2)
  assert.equal(second.retryCount, 1)
  assert.equal(second.retryAfter, undefined, 'starting the retry consumes its timer marker')
  assert.ok(second.attemptId && second.attemptId !== first.attemptId)
  assert.equal(secondDispatch.attemptId, second.attemptId)
  t.mock.timers.tick(75)
  await f.kick('alpha') // drain any retry wake a duplicate timer could have queued
  assert.equal(f.dispatches.length, 2, 'a dispatched retry does not re-fire')

  const beforeSecond = Date.now()
  assert.equal(await f.fail('alpha', 'SERVER', 'upstream 503'), true)
  const afterSecond = Date.now()
  const pending2 = (await f.load()).tasks[0]
  assert.equal(pending2.status, 'pending')
  assert.equal(pending2.attempt, 2)
  assert.equal(pending2.retryCount, 2)
  assert.equal(pending2.retryCode, 'SERVER')
  assert.ok(pending2.retryAfter >= beforeSecond + 60 && pending2.retryAfter <= afterSecond + 60, 'second backoff grows and is capped at 60ms')
  assert.equal((await f.mailbox()).length, 0)
  await f.kick('alpha')
  assert.equal(f.dispatches.length, 2, 'the second retry wait does not dispatch early')
  t.mock.timers.tick(59)
  await f.kick('alpha')
  assert.equal(f.dispatches.length, 2, 'no second retry dispatch before its durable due time')
  t.mock.timers.tick(1)
  await eventually(() => f.dispatches.length === 3, 'second automatic retry')
  assert.ok(f.dispatches[2].at >= pending2.retryAfter)
  assert.match(f.dispatches[2].text, /Automatic retry 2 \(SERVER\)/)
  const third = (await f.load()).tasks[0]
  assert.equal(third.attempt, 3)
  assert.equal(third.retryCount, 2)
  assert.equal(third.retryAfter, undefined)

  assert.equal(await f.fail('alpha', 'TIMEOUT', 'still unavailable'), true)
  const exhausted = (await f.load()).tasks[0]
  assert.equal(exhausted.status, 'failed')
  assert.equal(exhausted.attempt, 3)
  assert.equal(exhausted.retryCount, 2, 'the retry budget is retained on the terminal record')
  assert.equal(exhausted.retryAfter, undefined)
  assert.match(exhausted.output, /still unavailable.*TIMEOUT/)
  const terminalMail = await f.mailbox()
  assert.equal(terminalMail.length, 1, 'only an exhausted failure reaches the captain terminal inbox')
  assert.equal(terminalMail[0].from, 'alpha')
  assert.ok(terminalMail[0].content.includes('TIMEOUT'))
  t.mock.timers.tick(1000) // advance well past both backoffs so a stray timer would fire
  await f.kickTeam()
  assert.equal(f.dispatches.length, 3, 'no retry after exhaustion')
  assert.equal((await f.load()).tasks.length, 1, 'retries reuse the durable task')
  assert.equal((await f.load()).members.length, 1, 'retries reuse the durable member')
  t.mock.timers.reset()
  assert.deepEqual(f.warnings, [])
})

test('permanent failures are not retried even when retries are configured', async t => {
  const policy = resolveTaskRetryPolicy({ maxTaskRetries: 3, retryBaseDelayMs: 25, retryMaxDelayMs: 50 })
  const now = Date.now()
  const f = await fixture(t, {
    policy, memberNames: ['alpha'],
    team: { id: 'team', name: 'Permanent', captainSessionId: 'captain', createdAt: now, taskSeq: 2,
      members: [memberDef('alpha')], tasks: [taskDef('t1', 'alpha')] },
  })
  await f.kick('alpha')
  assert.equal(f.dispatches.length, 1)
  assert.equal(await f.fail('alpha', 'AUTH', 'invalid credentials'), true)
  const failed = (await f.load()).tasks[0]
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryCount, undefined)
  assert.equal(failed.retryAfter, undefined)
  assert.equal(failed.attempt, 1)
  assert.match(failed.output, /AUTH/)
  const mail = await f.mailbox()
  assert.equal(mail.length, 1)
  assert.ok(mail[0].content.includes('AUTH'))
  await sleep(70)
  await f.kickTeam()
  assert.equal(f.dispatches.length, 1, 'permanent authentication failure never schedules a retry')
  assert.deepEqual(f.warnings, [])
})

test('maxConcurrentTasks bounds active tasks and an idle completion releases the next queued member', async t => {
  for (const [maxConcurrentTasks, expectedFirst] of [[1, 1], [2, 2], [0, 3]]) {
    const now = Date.now()
    const names = ['alpha', 'beta', 'gamma']
    const f = await fixture(t, {
      maxConcurrentTasks, memberNames: names,
      team: { id: 'team', name: 'Concurrency', captainSessionId: 'captain', createdAt: now, taskSeq: 4,
        members: names.map(name => memberDef(name)), tasks: names.map((name, i) => taskDef(`t${i + 1}`, name)) },
    })
    await f.kickTeam()
    assert.equal(f.dispatches.length, expectedFirst, `cap ${maxConcurrentTasks} dispatches only available slots`)
    assert.deepEqual(f.dispatches.map(d => d.name), names.slice(0, expectedFirst))
    let state = await f.load()
    for (let i = 0; i < 3; i += 1) {
      const task = state.tasks[i]
      if (i < expectedFirst) {
        assert.equal(task.status, 'claimed', `t${i + 1} claimed inside cap`)
        assert.equal(task.attempt, 1)
        assert.equal(state.members[i].status, 'working')
      } else {
        assert.equal(task.status, 'pending', `t${i + 1} stays pending above cap`)
        assert.equal(task.attempt, undefined)
        assert.equal(task.attemptId, undefined)
        assert.equal(state.members[i].status, 'idle')
      }
    }
    assert.equal(activeTaskCount(state.tasks), expectedFirst === 3 ? 3 : expectedFirst)
    if (expectedFirst < 3) {
      await f.kickTeam()
      assert.equal(f.dispatches.length, expectedFirst, 'a full scheduler does not over-dispatch on a new kick')
      // Complete the first in-flight task and publish the host's idle edge. The
      // scheduler must wake other queued members, not just the member that finished.
      const finishedAt = Date.now() + 5
      await f.update(team => {
        const task = team.tasks[0]
        task.status = 'completed'
        task.output = 'alpha deliverable'
        task.updatedAt = finishedAt
      })
      const alpha = f.agents.get('member-alpha')
      alpha.status = 'idle'
      f.listeners.get('agent/status')({ agent: alpha, status: 'idle' })
      // Releasing one slot starts only the next queued member when cap=1;
      // with cap=2 the second running task still leaves room for gamma.
      try {
        await eventually(() => f.dispatches.length === expectedFirst + 1, `cap ${maxConcurrentTasks} completion wake`)
      } catch (error) {
        assert.fail(`${error.message}; warnings=${JSON.stringify(f.warnings)}; dispatches=${JSON.stringify(f.dispatches.map(d => d.name))}; members=${JSON.stringify((await f.load()).members.map(m => [m.name, m.status]))}; tasks=${JSON.stringify((await f.load()).tasks.map(t => [t.id, t.status]))}`)
      }
      const completions = [{ name: 'alpha', output: 'alpha deliverable', updatedAt: finishedAt }]
      while (f.dispatches.length < names.length) {
        const index = f.dispatches.length - 1
        const name = names[index]
        const finished = { name, output: `${name} deliverable`, updatedAt: Date.now() + 11 }
        await f.update(team => {
          const task = team.tasks[index]
          assert.equal(task.assignee, name)
          task.status = 'completed'
          task.output = finished.output
          task.updatedAt = finished.updatedAt
        })
        completions.push(finished)
        const agent = f.agents.get(`member-${name}`)
        agent.status = 'idle'
        f.listeners.get('agent/status')({ agent, status: 'idle' })
        await eventually(() => f.dispatches.length === index + 2, `cap ${maxConcurrentTasks} next queued member after ${name}`)
      }
      assert.deepEqual(f.dispatches.map(d => d.name), names)
      state = await f.load()
      for (const { name, output, updatedAt } of completions) {
        const index = names.indexOf(name)
        const task = state.tasks[index]
        assert.equal(task.status, 'completed', `${name}'s finished task stays completed`)
        assert.equal(task.output, output, 'completed work is not replayed when capacity frees')
        assert.equal(task.attempt, 1)
        assert.equal(task.updatedAt, updatedAt)
      }
      assert.equal(state.tasks[2].status, 'claimed')
      assert.equal(state.tasks[2].assignee, 'gamma')
      assert.equal(state.tasks[2].attempt, 1)
      assert.equal(activeTaskCount(state.tasks), names.length - completions.length)
    }
    assert.deepEqual(f.warnings, [])
  }
})

test('restart resumes the persisted retry budget on the same task and member without recreating completed work', async t => {
  const policy = resolveTaskRetryPolicy({ maxTaskRetries: 1, retryBaseDelayMs: 200, retryMaxDelayMs: 250 })
  const now = Date.now()
  const f = await fixture(t, {
    policy, maxConcurrentTasks: 2, memberNames: ['alpha', 'beta'],
    team: { id: 'team', name: 'Checkpoint', captainSessionId: 'captain', createdAt: now, taskSeq: 3,
      members: [memberDef('alpha'), memberDef('beta')],
      tasks: [
        taskDef('t0', 'alpha', 'completed', { attempt: 1, attemptId: 'done-attempt', output: 'alpha deliverable', updatedAt: now + 7 }),
        taskDef('t1', 'beta', 'in_progress', { attempt: 1, attemptId: 'beta-first' }),
      ] },
  })
  const before = Date.now()
  assert.equal(await f.fail('beta', 'TRANSPORT', 'connection reset'), true)
  const after = Date.now()
  const diskPath = join(f.root, 'team', 'team.json')
  const checkpointBefore = JSON.parse(await readFile(diskPath, 'utf8'))
  assert.equal(checkpointBefore.tasks[0].status, 'completed')
  assert.equal(checkpointBefore.tasks[0].output, 'alpha deliverable')
  assert.equal(checkpointBefore.tasks[1].status, 'pending')
  assert.equal(checkpointBefore.tasks[1].attempt, 1)
  assert.equal(checkpointBefore.tasks[1].attemptId, undefined)
  assert.equal(checkpointBefore.tasks[1].retryCount, 1)
  assert.equal(checkpointBefore.tasks[1].retryCode, 'TRANSPORT')
  assert.ok(checkpointBefore.tasks[1].retryAfter >= before + 200 && checkpointBefore.tasks[1].retryAfter <= after + 200)
  assert.equal(checkpointBefore.members.length, 2)
  assert.equal(f.dispatches.length, 0)

  // Abandon the first runtime (no kick, so no timer was armed). This is the
  // durable state a fresh process sees: the main checkpoint is team.json.
  const restarted = await fixture(t, { workspace: f.workspace, root: f.root, memberNames: ['alpha', 'beta'], policy, maxConcurrentTasks: 2, cleanup: false })
  await restarted.kickTeam()
  assert.equal(restarted.dispatches.length, 0, 'restart respects the checkpointed backoff deadline')
  assert.equal(activeTaskCount((await restarted.load()).tasks), 0)
  await eventually(() => restarted.dispatches.length === 1, 'restarted retry dispatch')
  assert.equal(restarted.dispatches[0].name, 'beta')
  assert.ok(restarted.dispatches[0].at >= checkpointBefore.tasks[1].retryAfter)
  assert.match(restarted.dispatches[0].text, /Automatic retry 1 \(TRANSPORT\)/)
  assert.ok(restarted.dispatches[0].text.includes('Task: t1'))
  assert.ok(!restarted.dispatches[0].text.includes('Task: t0'), 'completed task is never handed out again')
  const resumed = await restarted.load()
  assert.deepEqual(resumed.members.map(m => ({ id: m.id, name: m.name, joinedAt: m.joinedAt })), checkpointBefore.members.map(m => ({ id: m.id, name: m.name, joinedAt: m.joinedAt })))
  assert.equal(resumed.tasks.length, 2)
  assert.deepEqual(resumed.tasks[0], checkpointBefore.tasks[0], 'completed task checkpoint is untouched by restart')
  assert.equal(resumed.tasks[1].status, 'claimed')
  assert.equal(resumed.tasks[1].assignee, 'beta')
  assert.equal(resumed.tasks[1].attempt, 2, 'the same durable task advances to its next attempt')
  assert.notEqual(resumed.tasks[1].attemptId, 'beta-first')
  assert.equal(restarted.dispatches[0].attemptId, resumed.tasks[1].attemptId)
  assert.equal(resumed.tasks[1].retryCount, 1, 'restart retains consumed retries')
  assert.equal(resumed.tasks[1].retryCode, 'TRANSPORT')
  assert.equal(resumed.tasks[1].retryAfter, undefined)
  assert.equal((await restarted.mailbox()).length, 0)

  // Budget was one retry in total, not one per process. The retry now fails
  // terminally and must not be re-armed after another restart.
  assert.equal(await restarted.fail('beta', 'TRANSPORT', 'connection reset again'), true)
  const exhausted = await restarted.load()
  assert.equal(exhausted.tasks[1].status, 'failed')
  assert.equal(exhausted.tasks[1].attempt, 2)
  assert.equal(exhausted.tasks[1].retryCount, 1)
  assert.equal(exhausted.tasks[1].retryAfter, undefined)
  assert.equal((await restarted.mailbox()).length, 1)
  await sleep(240)
  await restarted.kickTeam()
  assert.equal(restarted.dispatches.length, 1, 'restart does not reset the bounded retry budget')
  assert.equal((await restarted.load()).tasks[0].status, 'completed')
  assert.deepEqual(restarted.warnings, [])
  assert.deepEqual(f.warnings, [])
})
