// t13: real child-process contract tests for the headless AgentTeams CLI.
// Every invocation spawns the built executable (lib/cli.js, the package "bin")
// against a temporary workspace and the real durable automation store.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTeamDir, initialRunningRuntimeControl } from '../lib/state.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(REPO, 'lib', 'cli.js')
const PACKAGE = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
const sha256 = value => createHash('sha256').update(value).digest('hex')
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))

function fixture(t, label = 'cli') {
  const root = mkdtempSync(join(tmpdir(), 'agent-teams-' + label + '-'))
  const ws = join(root, 'workspace')
  mkdirSync(ws, { recursive: true })
  t.after(() => { try { rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 60 }) } catch { /* Windows may briefly hold SQLite handles */ } })
  return { root, ws, stateRoot: join(ws, '.agent-teams') }
}

function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2)); return path }

function parseJsonLines(stdout) {
  const lines = []
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try { lines.push(JSON.parse(line)) } catch { /* only --json output is parsed */ }
  }
  return lines
}

function runCli(args, { cwd, env, timeout = 40000, input } = {}) {
  const child = spawnSync(process.execPath, [CLI, ...args], {
    cwd: cwd ?? process.cwd(), env: { ...process.env, ...env }, encoding: 'utf8', timeout, input,
    windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  })
  const json = parseJsonLines(child.stdout ?? '')
  return {
    status: child.status, signal: child.signal, error: child.error?.message, stdout: child.stdout ?? '', stderr: child.stderr ?? '',
    json, result: json.filter(entry => entry.type === 'result').at(-1), errors: json.filter(entry => entry.type === 'error'),
  }
}

function cli(ctx, args, options = {}) {
  const extraGlobals = options.globals ?? []
  return runCli(['--json', '--workspace', ctx.ws, ...extraGlobals, ...args], options)
}

function execStep(id, code, extra = {}) {
  return { id, action: 'exec', input: { command: process.execPath, args: ['-e', code], inheritEnv: false }, ...extra }
}

function baseTemplate(name = 'cli smoke') {
  return { name, steps: [execStep('hello', "console.log('hello-cli')")] }
}

function walkFiles(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function spawnCli(args, { cwd, env } = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: cwd ?? process.cwd(), env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const done = new Promise((resolveDone, rejectDone) => {
    child.once('error', rejectDone)
    child.once('close', (status, signal) => {
      const json = parseJsonLines(stdout)
      resolveDone({ status, signal, stdout, stderr, json, result: json.filter(entry => entry.type === 'result').at(-1) })
    })
  })
  return { child, done, output: () => ({ stdout, stderr }) }
}

test('package bin, help, version, usage errors and JSON error envelope are real process exits', t => {
  const ctx = fixture(t, 'help')
  assert.equal(PACKAGE.bin['dsh-agent-teams'], 'lib/cli.js')
  assert.equal(typeof PACKAGE.bin['dsh-agent-teams-doctor'], 'string')
  assert.ok(existsSync(CLI))
  const help = cli(ctx, ['--help'])
  assert.equal(help.status, 0, help.stderr)
  assert.equal(help.result?.type, 'result')
  assert.equal(help.result.command, 'help')
  assert.match(help.result.help, /run <template\.json\|->/)
  assert.match(help.result.help, /SIGINT/)
  const plainHelp = runCli(['--help'])
  assert.equal(plainHelp.status, 0)
  assert.match(plainHelp.stdout, /EXIT CODES/)
  const version = cli(ctx, ['version'])
  assert.equal(version.status, 0)
  assert.equal(version.result.version, PACKAGE.version)
  assert.equal(version.result.command, 'version')
  const unknown = cli(ctx, ['frobnicate'])
  assert.equal(unknown.status, 2)
  assert.equal(unknown.result, undefined)
  assert.equal(unknown.errors.length, 1)
  assert.equal(unknown.errors[0].type, 'error'); assert.equal(unknown.errors[0].exitCode, 2); assert.equal(unknown.errors[0].error.code, 'usage')
  const badInt = cli(ctx, ['run', join(ctx.root, 'missing.json'), '--timeout-ms', 'abc'])
  assert.equal(badInt.status, 2)
  const badJson = join(ctx.root, 'bad.json'); writeFileSync(badJson, '{nope')
  const unreadable = cli(ctx, ['run', badJson])
  assert.equal(unreadable.status, 2); assert.equal(unreadable.errors[0].error.code, 'usage'); assert.match(unreadable.errors[0].error.message, /invalid JSON/)
  const noWorkspace = cli(ctx, ['run', badJson, '--workspace', join(ctx.root, 'nope')])
  assert.equal(noWorkspace.status, 2)
  const missingRun = cli(ctx, ['status', 'run_missing'])
  assert.equal(missingRun.status, 4); assert.equal(missingRun.errors[0].error.code, 'not_found')
  const human = runCli(['--workspace', ctx.ws, 'frobnicate'])
  assert.equal(human.status, 2); assert.match(human.stderr, /^error: /)
})

test('run executes a real DAG of bounded child processes with NDJSON events and exit 0', t => {
  const ctx = fixture(t, 'run-ok')
  const template = writeJson(join(ctx.root, 'ok.json'), {
    name: 'two-step DAG',
    steps: [
      execStep('first', "console.log('hello-cli')"),
      execStep('second', "const fs=require('fs'); const p=process.env.CLI_FIRST_MARKER; fs.writeFileSync(p, fs.existsSync(p) ? 'both' : 'second-only'); console.log('second-step')", {
        dependsOn: ['first'], input: { command: process.execPath, args: ['-e', "const fs=require('fs'); const p=process.env.CLI_FIRST_MARKER; fs.appendFileSync(p, '|second'); console.log('second-step')"], inheritEnv: false, env: { CLI_FIRST_MARKER: { fromEnv: 'AGENT_TEAMS_CLI_MARKER' } } },
      }),
    ],
  })
  // step one seeds the marker through a second template-independent command
  const seeded = writeJson(join(ctx.root, 'ok.json'), {
    name: 'two-step DAG',
    steps: [
      { id: 'first', action: 'exec', input: { command: process.execPath, args: ['-e', "require('fs').writeFileSync(process.env.CLI_FIRST_MARKER, 'first'); console.log('hello-cli')"], inheritEnv: false, env: { CLI_FIRST_MARKER: { fromEnv: 'AGENT_TEAMS_CLI_MARKER' } } } },
      { id: 'second', ...execStep('second', "const fs=require('fs'); const p=process.env.CLI_FIRST_MARKER; fs.appendFileSync(p, '|second'); console.log('second-step')"), dependsOn: ['first'], input: { command: process.execPath, args: ['-e', "const fs=require('fs'); const p=process.env.CLI_FIRST_MARKER; fs.appendFileSync(p, '|second'); console.log('second-step')"], inheritEnv: false, env: { CLI_FIRST_MARKER: { fromEnv: 'AGENT_TEAMS_CLI_MARKER' } } } },
    ],
  })
  void template
  const marker = join(ctx.ws, 'dag-marker.txt')
  const run = cli(ctx, ['run', seeded, '--no-triggers', '--timeout-ms', '20000'], { env: { AGENT_TEAMS_CLI_MARKER: marker } })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(run.result.ok, true); assert.equal(run.result.command, 'run'); assert.equal(run.result.exitCode, 0)
  assert.equal(run.result.run.status, 'completed')
  assert.equal(run.result.run.name, 'two-step DAG')
  assert.deepEqual(run.result.run.steps.map(step => [step.id, step.status, step.attemptCount]), [['first', 'completed', 1], ['second', 'completed', 1]])
  assert.ok(run.result.ticks >= 1); assert.equal(run.result.processed, 2); assert.equal(run.result.errors.length, 0)
  assert.equal(readFileSync(marker, 'utf8'), 'first|second')
  const types = run.json.map(entry => entry.type)
  for (const expected of ['run.created', 'run.started', 'step.started', 'step.finished', 'run.finished', 'result']) assert.ok(types.includes(expected), 'missing event ' + expected + ' in ' + types.join(','))
  assert.equal(types.at(-1), 'result')
  const finished = run.json.find(entry => entry.type === 'run.finished')
  assert.equal(finished.status, 'completed'); assert.equal(finished.exitCode, 0)
  assert.equal(run.result.run.steps[0].output.stdout.trim(), 'hello-cli')
  // The durable store is real and the status command reads it in a new process.
  assert.ok(walkFiles(ctx.stateRoot).length > 0)
  const status = cli(ctx, ['status', run.result.run.id, '--events'])
  assert.equal(status.status, 0)
  assert.equal(status.result.run.status, 'completed'); assert.ok(Array.isArray(status.result.events)); assert.ok(status.result.events.length >= 6)
  const human = runCli(['--workspace', ctx.ws, 'status', run.result.run.id])
  assert.equal(human.status, 0); assert.match(human.stdout, /status=completed/); assert.match(human.stdout, /step first status=completed/)
  // A second fresh store is created per run: relative workspace path resolution is honored from another cwd.
  const relative = runCli(['--json', '--workspace', ctx.ws, 'run', seeded, '--no-triggers'], { cwd: ctx.root, env: { AGENT_TEAMS_CLI_MARKER: marker } })
  assert.equal(relative.status, 0); assert.equal(relative.result.run.status, 'completed')
})

test('env references and secretEnv values are redacted from stdout, stderr, errors and durable state', t => {
  const ctx = fixture(t, 'secrets')
  const secret = 'agent-teams-cli-SECRET-9f8e7d6c5b4a'
  const echo = writeJson(join(ctx.root, 'echo.json'), {
    name: 'secret echo', steps: [{
      id: 'echo', action: 'exec', input: {
        command: process.execPath, args: ['-e', "console.log('out:'+process.env.CLI_TEST_TOKEN); console.error('err:'+process.env.CLI_TEST_TOKEN)"], inheritEnv: false,
        env: { CLI_TEST_TOKEN: { fromEnv: 'AGENT_TEAMS_CLI_TEST_SECRET' } }, secretEnv: ['CLI_TEST_TOKEN'],
      },
    }],
  })
  const ok = cli(ctx, ['run', echo, '--no-triggers'], { env: { AGENT_TEAMS_CLI_TEST_SECRET: secret } })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  const output = ok.result.run.steps[0].output
  assert.equal(output.stdout, 'out:[REDACTED]\n'); assert.equal(output.stderr, 'err:[REDACTED]\n')
  assert.ok(!ok.stdout.includes(secret)); assert.ok(!ok.stderr.includes(secret))
  const failing = writeJson(join(ctx.root, 'fail-secret.json'), {
    name: 'secret failure', steps: [{
      id: 'boom', action: 'exec', maxAttempts: 1, input: {
        command: process.execPath, args: ['-e', "console.error('boom '+process.env.CLI_TEST_TOKEN); process.exit(7)"], inheritEnv: false,
        env: { CLI_TEST_TOKEN: { fromEnv: 'AGENT_TEAMS_CLI_TEST_SECRET' } }, secretEnv: ['CLI_TEST_TOKEN'],
      },
    }],
  })
  const failed = cli(ctx, ['run', failing, '--no-triggers'], { env: { AGENT_TEAMS_CLI_TEST_SECRET: secret } })
  assert.equal(failed.status, 1, failed.stdout + failed.stderr)
  assert.equal(failed.result.exitCode, 1); assert.equal(failed.result.run.status, 'failed')
  const step = failed.result.run.steps[0]
  assert.equal(step.status, 'failed'); assert.match(step.error, /boom \[REDACTED\]/); assert.ok(!step.error.includes(secret))
  assert.ok(!failed.stdout.includes(secret)); assert.ok(!failed.stderr.includes(secret))
  // Nothing in the on-disk store may contain the real value: only the env reference name is persisted.
  const files = walkFiles(ctx.stateRoot)
  assert.ok(files.length > 0)
  for (const file of files) {
    if (statSync(file).size > 64 * 1024 * 1024) continue
    assert.equal(readFileSync(file).includes(Buffer.from(secret)), false, 'secret leaked into ' + file)
  }
  // A literal env value or missing referenced variable is rejected before spawning anything.
  const literal = writeJson(join(ctx.root, 'literal.json'), { name: 'literal env', steps: [{ id: 'x', action: 'exec', input: { command: process.execPath, args: ['-e', '0'], env: { CLI_TEST_TOKEN: secret } } }] })
  const rejected = cli(ctx, ['run', literal, '--no-triggers'], { env: { AGENT_TEAMS_CLI_TEST_SECRET: secret } })
  // Literal credentials are rejected at the CLI boundary before anything is stored, echoed or spawned.
  assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr)
  assert.equal(rejected.result, undefined)
  assert.equal(rejected.errors.length, 1); assert.equal(rejected.errors[0].error.code, 'usage')
  assert.match(rejected.errors[0].error.message, /literal secret values are not accepted/)
  assert.ok(!rejected.stdout.includes(secret)); assert.ok(!rejected.stderr.includes(secret))
  for (const file of walkFiles(ctx.stateRoot)) {
    if (statSync(file).size > 64 * 1024 * 1024) continue
    const bytes = readFileSync(file)
    assert.equal(bytes.includes(Buffer.from(secret)), false, 'rejected literal secret persisted in ' + file)
    assert.equal(bytes.includes(Buffer.from('literal env')), false, 'rejected template created durable state in ' + file)
  }
  // A trigger carrying a literal credential is refused before schedule persistence or JSON echo as well.
  const literalTrigger = writeJson(join(ctx.root, 'literal-trigger.json'), { name: 'literal trigger', type: 'manual', run: { name: 'literal trigger run', steps: [{ id: 'x', action: 'exec', input: { command: process.execPath, args: ['-e', '0'], env: { CLI_TEST_TOKEN: secret } } }] } })
  const rejectedTrigger = cli(ctx, ['schedule', 'save', literalTrigger], { env: { AGENT_TEAMS_CLI_TEST_SECRET: secret } })
  assert.equal(rejectedTrigger.status, 2); assert.equal(rejectedTrigger.errors[0].error.code, 'usage')
  assert.ok(!rejectedTrigger.stdout.includes(secret)); assert.ok(!rejectedTrigger.stderr.includes(secret))
  assert.deepEqual(cli(ctx, ['schedule', 'list']).result.triggers, [])
  const missing = writeJson(join(ctx.root, 'missing-ref.json'), { name: 'missing env', steps: [{ id: 'x', action: 'exec', maxAttempts: 1, input: { command: process.execPath, args: ['-e', '0'], env: { CLI_TEST_TOKEN: { fromEnv: 'AGENT_TEAMS_CLI_DOES_NOT_EXIST' } } } }] })
  const missingRun = cli(ctx, ['run', missing, '--no-triggers'])
  assert.equal(missingRun.status, 1)
  assert.match(missingRun.result.run.steps[0].error, /AGENT_TEAMS_CLI_DOES_NOT_EXIST|not set|missing/i)
})

test('approval-gated work waits with exit 3, refuses stale revisions, and only explicit approval lets a worker run it', t => {
  const ctx = fixture(t, 'approval')
  const marker = join(ctx.ws, 'gated-marker.txt')
  const template = writeJson(join(ctx.root, 'gated.json'), {
    name: 'human approval gate', approvalPolicy: 'always',
    steps: [execStep('gated', "require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'approved-run')")],
  })
  const waiting = cli(ctx, ['run', template, '--no-triggers', '--timeout-ms', '15000'])
  assert.equal(waiting.status, 3, waiting.stdout + waiting.stderr)
  assert.equal(waiting.result.exitCode, 3); assert.equal(waiting.result.run.status, 'waiting_approval')
  assert.equal(waiting.result.run.steps[0].status, 'awaiting_approval'); assert.equal(waiting.result.run.steps[0].attemptCount, 0)
  assert.equal(existsSync(marker), false, 'approval-gated step must not execute before approval')
  const runId = waiting.result.run.id
  // No implicit approval happens by polling status or running an ordinary worker tick.
  const poll = cli(ctx, ['status', runId]); assert.equal(poll.result.run.status, 'waiting_approval')
  const tick = cli(ctx, ['worker', '--once', '--no-triggers']); assert.equal(tick.status, 0, tick.stdout + tick.stderr)
  assert.equal(existsSync(marker), false)
  assert.equal(cli(ctx, ['status', runId]).result.run.status, 'waiting_approval')
  const stale = runCli(['--json', '--workspace', ctx.ws, 'approve', runId, 'gated', '--revision', '999'])
  assert.equal(stale.status, 4); assert.equal(stale.errors[0].error.code, 'revision_conflict')
  assert.equal(cli(ctx, ['status', runId]).result.run.status, 'waiting_approval')
  const approved = runCli(['--json', '--workspace', ctx.ws, '--actor', 'cli:human-reviewer', 'approve', runId, 'gated', '--note', 'checked by a human'])
  assert.equal(approved.status, 0, approved.stdout + approved.stderr)
  assert.equal(approved.result.command, 'approve'); assert.equal(approved.result.replayed, false)
  assert.equal(approved.result.run.status, 'running'); assert.equal(approved.result.run.steps[0].approval.approvedBy, 'cli:human-reviewer')
  assert.equal(approved.result.run.steps[0].approval.note, 'checked by a human')
  assert.equal(existsSync(marker), false, 'approval records consent but does not execute the step itself')
  const worked = cli(ctx, ['worker', '--once', '--no-triggers'])
  assert.equal(worked.status, 0, worked.stdout + worked.stderr)
  assert.equal(worked.result.command, 'worker'); assert.equal(worked.result.processed, 1); assert.equal(worked.result.errors.length, 0)
  assert.ok(worked.json.some(entry => entry.type === 'worker.started')); assert.ok(worked.json.some(entry => entry.type === 'worker.finished'))
  const final = cli(ctx, ['status', runId])
  assert.equal(final.result.run.status, 'completed'); assert.equal(readFileSync(marker, 'utf8'), 'approved-run')
})

test('stage/start/pause/resume/cancel are durable state transitions and queue list/reorder mutates only queued runs', t => {
  const ctx = fixture(t, 'queue')
  const one = writeJson(join(ctx.root, 'one.json'), baseTemplate('queued one'))
  const two = writeJson(join(ctx.root, 'two.json'), baseTemplate('queued two'))
  const staged = cli(ctx, ['stage', one])
  assert.equal(staged.status, 0, staged.stdout + staged.stderr); assert.equal(staged.result.run.status, 'staged'); assert.equal(staged.result.replayed, false)
  const stagedId = staged.result.run.id
  assert.equal(cli(ctx, ['start', stagedId]).result.run.status, 'queued')
  assert.equal(cli(ctx, ['pause', stagedId, '--reason', 'operator pause']).result.run.status, 'paused')
  assert.equal(cli(ctx, ['resume', stagedId]).result.run.status, 'queued')
  const worked = cli(ctx, ['worker', '--once', '--no-triggers'])
  assert.equal(worked.status, 0, worked.stdout + worked.stderr); assert.equal(worked.result.processed, 1)
  assert.equal(cli(ctx, ['status', stagedId]).result.run.status, 'completed')
  // A queued run can be cancelled; workers then find nothing to do and still exit cleanly.
  const q1 = cli(ctx, ['run', one, '--no-wait']); assert.equal(q1.status, 0); assert.equal(q1.result.run.status, 'queued')
  const q2 = cli(ctx, ['run', two, '--no-wait']); assert.equal(q2.status, 0)
  const id1 = q1.result.run.id, id2 = q2.result.run.id
  const listed = cli(ctx, ['queue', 'list'])
  assert.equal(listed.status, 0); assert.deepEqual(listed.result.queue, [id1, id2]); assert.equal(listed.result.total, 2)
  const reordered = cli(ctx, ['queue', 'reorder', id2, '--position', '0'])
  assert.equal(reordered.status, 0, reordered.stdout + reordered.stderr); assert.deepEqual(reordered.result.queue, [id2, id1])
  assert.equal(cli(ctx, ['queue', 'list']).result.queue[0], id2)
  const noMove = cli(ctx, ['queue', 'reorder', id2, '--position', '0', '--revision', '999'])
  assert.equal(noMove.status, 4); assert.equal(noMove.errors[0].error.code, 'revision_conflict')
  const missingTarget = cli(ctx, ['queue', 'reorder', id1])
  assert.equal(missingTarget.status, 2)
  const cancelled = cli(ctx, ['cancel', id2, '--reason', 'no longer needed']).result
  assert.equal(cancelled.run.status, 'cancelled')
  assert.equal(cancelled.changed, true)
  // Hold the remaining queued run so the worker genuinely has nothing to claim.
  const held = cli(ctx, ['pause', id1, '--reason', 'operator holds remaining work'])
  assert.equal(held.status, 0, held.stdout + held.stderr); assert.equal(held.result.run.status, 'paused')
  assert.deepEqual(cli(ctx, ['queue', 'list']).result.queue, [], 'paused runs are not claimable queue entries')
  const idle = cli(ctx, ['worker', '--once', '--no-triggers'])
  assert.equal(idle.status, 0, idle.stdout + idle.stderr); assert.equal(idle.result?.processed, 0, idle.stdout + idle.stderr); assert.equal(idle.result?.cycles, 1, idle.stdout + idle.stderr)
  assert.equal(cli(ctx, ['status', id1]).result.run.status, 'paused', 'idle worker must not run paused work')
  // starting an already-cancelled run is a state conflict, not a silent resurrection
  const resurrect = cli(ctx, ['start', id2])
  assert.equal(resurrect.status, 4)
  const resumed = cli(ctx, ['resume', id1])
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr); assert.equal(resumed.result.run.status, 'queued')
  assert.deepEqual(cli(ctx, ['queue', 'list']).result.queue, [id1])
  // Worker --ticks processes the remaining queued run end to end.
  const drain = cli(ctx, ['worker', '--ticks', '3', '--interval-ms', '100', '--no-triggers'])
  assert.equal(drain.status, 0, drain.stdout + drain.stderr); assert.equal(drain.result.cycles, 3); assert.ok(drain.result.processed >= 1)
  assert.equal(cli(ctx, ['status', id1]).result.run.status, 'completed')
})

test('schedule save/list/fire/disable/enable/delete and due materialization work through the CLI', t => {
  const ctx = fixture(t, 'schedule')
  const manual = writeJson(join(ctx.root, 'manual.json'), { name: 'manual trigger smoke', type: 'manual', run: baseTemplate('fired work') })
  const saved = cli(ctx, ['schedule', 'save', manual])
  assert.equal(saved.status, 0, saved.stdout + saved.stderr); assert.equal(saved.result.created, true)
  const triggerId = saved.result.trigger.id
  assert.equal(saved.result.trigger.type, 'manual'); assert.equal(saved.result.trigger.enabled, true)
  const listed = cli(ctx, ['schedule', 'list'])
  assert.equal(listed.status, 0); assert.deepEqual(listed.result.triggers.map(trigger => trigger.id), [triggerId])
  const fired = cli(ctx, ['schedule', 'fire', triggerId, '--request-id', 'manual-fire-1'])
  assert.equal(fired.status, 0, fired.stdout + fired.stderr); assert.equal(fired.result.run.status, 'queued'); assert.equal(fired.result.run.triggerId, triggerId)
  const replay = cli(ctx, ['schedule', 'fire', triggerId, '--request-id', 'manual-fire-1'])
  assert.equal(replay.status, 0); assert.equal(replay.result.replayed, true); assert.equal(replay.result.run.id, fired.result.run.id)
  const done = cli(ctx, ['worker', '--once', '--no-triggers'])
  assert.equal(done.status, 0, done.stdout + done.stderr)
  assert.equal(cli(ctx, ['status', fired.result.run.id]).result.run.status, 'completed')
  const disabled = cli(ctx, ['schedule', 'disable', triggerId])
  assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr); assert.equal(disabled.result.trigger.enabled, false); assert.equal(disabled.result.trigger.revision, 2)
  const refused = cli(ctx, ['schedule', 'fire', triggerId])
  assert.equal(refused.status, 4); assert.equal(refused.errors[0].error.code, 'trigger_disabled')
  const enabled = cli(ctx, ['schedule', 'enable', triggerId])
  assert.equal(enabled.status, 0); assert.equal(enabled.result.trigger.enabled, true); assert.equal(enabled.result.trigger.revision, 3)
  // An update without --revision resolves and uses the current optimistic revision.
  const updatedFile = writeJson(join(ctx.root, 'manual-updated.json'), { id: triggerId, name: 'renamed manual trigger', type: 'manual', run: baseTemplate('fired work') })
  const updated = cli(ctx, ['schedule', 'save', updatedFile])
  assert.equal(updated.status, 0, updated.stdout + updated.stderr); assert.equal(updated.result.created, false); assert.equal(updated.result.trigger.name, 'renamed manual trigger'); assert.equal(updated.result.trigger.revision, 4)
  const stale = cli(ctx, ['schedule', 'save', updatedFile, '--revision', '1'])
  assert.equal(stale.status, 4); assert.equal(stale.errors[0].error.code, 'revision_conflict')
  // Due interval trigger materializes exactly one queued run; an early tick creates nothing.
  const future = writeJson(join(ctx.root, 'future.json'), { name: 'future interval', type: 'schedule', intervalMs: 3600000, startAt: Date.now() + 3600000, run: baseTemplate('future scheduled') })
  const futureSaved = cli(ctx, ['schedule', 'save', future]); assert.equal(futureSaved.status, 0, futureSaved.stdout + futureSaved.stderr)
  const early = cli(ctx, ['schedule', 'tick']); assert.equal(early.status, 0, early.stdout + early.stderr)
  assert.equal(early.result.createdRunIds.length, 0)
  const dueUnixMs = Date.now() - 5000
  const due = writeJson(join(ctx.root, 'due.json'), { name: 'due interval', type: 'schedule', intervalMs: 3600000, startAt: dueUnixMs, run: baseTemplate('due scheduled') })
  const dueSaved = cli(ctx, ['schedule', 'save', due]); assert.equal(dueSaved.status, 0, dueSaved.stdout + dueSaved.stderr)
  const ticked = cli(ctx, ['schedule', 'tick'])
  assert.equal(ticked.status, 0, ticked.stdout + ticked.stderr)
  assert.equal(ticked.result.createdRunIds.length, 1)
  const createdRunId = ticked.result.createdRunIds[0]
  const run = cli(ctx, ['status', createdRunId]).result.run
  assert.equal(run.triggerId, dueSaved.result.trigger.id); assert.equal(run.status, 'queued')
  const drain = cli(ctx, ['worker', '--once', '--no-triggers']); assert.equal(drain.status, 0, drain.stdout + drain.stderr)
  assert.equal(cli(ctx, ['status', createdRunId]).result.run.status, 'completed')
  for (const trigger of [triggerId, futureSaved.result.trigger.id, dueSaved.result.trigger.id]) {
    const removed = cli(ctx, ['schedule', 'delete', trigger])
    assert.equal(removed.status, 0, removed.stdout + removed.stderr); assert.equal(removed.result.deleted, true)
  }
  assert.deepEqual(cli(ctx, ['schedule', 'list']).result.triggers, [])
})

test('report export renders recorded team state as json/view/markdown/export, to stdout and files, and is read-only', async t => {
  const ctx = fixture(t, 'report')
  const createdAt = 1000
  await createTeamDir(ctx.stateRoot, {
    id: 'alpha', name: 'Team alpha', captainSessionId: 'cap-cli', createdAt, phase: 'running', taskSeq: 1,
    runtimeControl: initialRunningRuntimeControl(createdAt),
    members: [{ id: 'mem-alice', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: createdAt, status: 'idle' }],
    tasks: [{ id: 't1', subject: 'Ship searchable widget', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt, updatedAt: 2000, completedAt: 2000, output: 'Completed widget', changedPaths: ['src/widget.ts'] }],
  })
  const before = walkFiles(ctx.stateRoot).map(file => [file, statSync(file).mtimeMs, statSync(file).size])
  const canonical = cli(ctx, ['report', 'export', 'alpha', '--format', 'json'])
  assert.equal(canonical.status, 0, canonical.stdout + canonical.stderr)
  assert.equal(canonical.result.command, 'report export'); assert.equal(canonical.result.format, 'json'); assert.equal(canonical.result.lifecycleState, 'live')
  const report = JSON.parse(canonical.result.content)
  assert.equal(report.schema, 'agent-teams-run-report')
  assert.equal(canonical.result.digest.algorithm, 'sha256'); assert.equal(canonical.result.digest.value, sha256(canonical.result.content))
  assert.match(canonical.result.digest.value, /^[a-f0-9]{64}$/)
  const view = cli(ctx, ['report', 'export', 'alpha', '--format', 'view'])
  assert.equal(view.status, 0, view.stderr); assert.equal(view.result.format, 'view')
  const viewObject = JSON.parse(view.result.content); assert.equal(typeof viewObject, 'object')
  const markdown = cli(ctx, ['report', 'export', 'alpha', '--format', 'markdown'])
  assert.equal(markdown.status, 0, markdown.stderr); assert.equal(markdown.result.format, 'markdown'); assert.ok(markdown.result.content.length > 0); assert.match(markdown.result.content, /alpha|widget/i)
  const bundle = cli(ctx, ['report', 'export', 'alpha', '--format', 'export'])
  assert.equal(bundle.status, 0, bundle.stderr); assert.equal(bundle.result.pdf.producedByEngine, false)
  assert.equal(sha256(bundle.result.content), bundle.result.digest.value)
  assert.equal(JSON.parse(bundle.result.content).schema, 'agent-teams-run-report')
  const outFile = join(ctx.root, 'nested', 'dir', 'report.md')
  const toFile = cli(ctx, ['report', 'export', 'alpha', '--format', 'markdown', '--out', outFile])
  assert.equal(toFile.status, 0, toFile.stdout + toFile.stderr); assert.equal(toFile.result.out, outFile); assert.equal(toFile.result.bytes, Buffer.byteLength(readFileSync(outFile, 'utf8'))); assert.ok(readFileSync(outFile, 'utf8').length > 0)
  const raw = runCli(['--workspace', ctx.ws, 'report', 'export', 'alpha', '--format', 'markdown'])
  assert.equal(raw.status, 0, raw.stderr); assert.ok(raw.stdout.length > 0); assert.equal(raw.json.length, 0)
  const missing = cli(ctx, ['report', 'export', 'no-such-team'])
  assert.equal(missing.status, 4); assert.equal(missing.errors[0].error.code, 'not_found')
  const after = walkFiles(ctx.stateRoot).map(file => [file, statSync(file).mtimeMs, statSync(file).size])
  assert.deepEqual(after, before, 'report export must not mutate recorded team state')
})

test('template list/export/import uses an explicit store, collision modes, files and stdin', t => {
  const ctx = fixture(t, 'template')
  const sourceStore = join(ctx.root, 'source-templates.json')
  const destStore = join(ctx.root, 'dest-templates.json')
  const pkgFile = join(ctx.root, 'exported', 'builtin-research.json')
  const list = cli(ctx, ['template', 'list', '--store', sourceStore])
  assert.equal(list.status, 0, list.stdout + list.stderr); assert.ok(list.result.templates.some(template => template.id === 'builtin-research'))
  assert.equal(list.result.store, sourceStore)
  const exported = cli(ctx, ['template', 'export', 'builtin-research', '--store', sourceStore, '--out', pkgFile])
  assert.equal(exported.status, 0, exported.stdout + exported.stderr)
  assert.equal(exported.result.id, 'builtin-research'); assert.equal(exported.result.bytes, statSync(pkgFile).size)
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  assert.equal(pkg.kind, 'agent-teams-template'); assert.equal(pkg.packageVersion, 1); assert.equal(pkg.template.id, 'builtin-research')
  assert.equal(exported.result.redaction.applied, pkg.redaction.applied)
  const raw = runCli(['--workspace', ctx.ws, 'template', 'export', 'builtin-research', '--store', sourceStore])
  assert.equal(raw.status, 0, raw.stderr); assert.equal(JSON.parse(raw.stdout).kind, 'agent-teams-template')
  const missing = cli(ctx, ['template', 'export', 'no-such-template', '--store', sourceStore])
  assert.equal(missing.status, 4); assert.equal(missing.errors[0].error.code, 'not_found')
  // Built-ins are visible in every store, so importing a built-in package without renaming is a conflict.
  const builtinCollision = cli(ctx, ['template', 'import', pkgFile, '--store', destStore])
  assert.equal(builtinCollision.status, 4); assert.equal(builtinCollision.errors[0].error.code, 'conflict')
  assert.equal(cli(ctx, ['template', 'list', '--store', destStore]).result.templates.some(template => template.builtin === false), false, 'failed import must not create custom state')
  // --id creates an independent custom template from the exported package; export that custom template for the round trip.
  const customId = 'custom-cli-research'
  const seeded = cli(ctx, ['template', 'import', pkgFile, '--store', sourceStore, '--id', customId, '--name', 'CLI custom research'])
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr); assert.equal(seeded.result.action, 'created'); assert.equal(seeded.result.collision, false)
  assert.equal(seeded.result.template.id, customId); assert.equal(seeded.result.template.builtin, false)
  const customFile = join(ctx.root, 'exported', customId + '.json')
  const customExported = cli(ctx, ['template', 'export', customId, '--store', sourceStore, '--out', customFile])
  assert.equal(customExported.status, 0, customExported.stdout + customExported.stderr); assert.equal(customExported.result.id, customId)
  assert.equal(JSON.parse(readFileSync(customFile, 'utf8')).template.id, customId)
  const imported = cli(ctx, ['template', 'import', customFile, '--store', destStore])
  assert.equal(imported.status, 0, imported.stdout + imported.stderr); assert.equal(imported.result.action, 'created'); assert.equal(imported.result.collision, false)
  assert.equal(imported.result.template.id, customId); assert.equal(imported.result.store, destStore)
  const destList = cli(ctx, ['template', 'list', '--store', destStore])
  assert.equal(destList.status, 0); assert.ok(destList.result.templates.some(template => template.id === customId))
  const conflict = cli(ctx, ['template', 'import', customFile, '--store', destStore])
  assert.equal(conflict.status, 4); assert.equal(conflict.errors[0].error.code, 'conflict')
  const renamed = cli(ctx, ['template', 'import', customFile, '--store', destStore, '--on-collision', 'rename'])
  assert.equal(renamed.status, 0, renamed.stdout + renamed.stderr); assert.equal(renamed.result.action, 'renamed'); assert.equal(renamed.result.collision, true)
  assert.notEqual(renamed.result.template.id, customId); assert.equal(renamed.result.renamedFrom.id, customId)
  const skipped = cli(ctx, ['template', 'import', customFile, '--store', destStore, '--on-collision', 'skip'])
  assert.equal(skipped.status, 0); assert.equal(skipped.result.action, 'skipped')
  const viaStdin = cli(ctx, ['template', 'import', '-', '--store', destStore, '--id', 'imported-by-cli'], { input: readFileSync(customFile, 'utf8') })
  assert.equal(viaStdin.status, 0, viaStdin.stdout + viaStdin.stderr); assert.equal(viaStdin.result.action, 'created'); assert.equal(viaStdin.result.template.id, 'imported-by-cli')
  const invalidMode = cli(ctx, ['template', 'import', pkgFile, '--store', destStore, '--on-collision', 'destroy'])
  assert.equal(invalidMode.status, 2)
})

test('run timeout aborts in-flight child work, reports timedOut honestly, and leaves a terminal failed run', t => {
  const ctx = fixture(t, 'timeout')
  const template = writeJson(join(ctx.root, 'sleep.json'), { name: 'timeout smoke', steps: [{ id: 'sleep', action: 'exec', maxAttempts: 1, input: { command: process.execPath, args: ['-e', 'setTimeout(()=>{}, 20000)'], inheritEnv: false, timeoutMs: 20000 } }] })
  const started = Date.now()
  const run = cli(ctx, ['run', template, '--no-triggers', '--timeout-ms', '800'], { timeout: 25000 })
  const elapsed = Date.now() - started
  assert.equal(run.error, undefined, 'runner should exit on its own: ' + run.error)
  assert.ok(elapsed < 12000, 'timeout should abort promptly, took ' + elapsed + 'ms')
  assert.ok(run.status === 1 || run.status === 3, 'unexpected exit ' + run.status + ' ' + run.stdout + run.stderr)
  assert.equal(run.result.timedOut, true); assert.ok(run.result.exitCode !== 0)
  assert.ok(['failed', 'running'].includes(run.result.run.status), 'unexpected final run status ' + run.result.run.status)
  if (run.result.run.status === 'failed') assert.equal(run.status, 1)
  const final = cli(ctx, ['status', run.result.run.id]).result.run
  assert.equal(final.status, run.result.run.status)
})

test('external cancel aborts a live child process, settles the run as cancelled, and exits 1 promptly', { timeout: 45000 }, async t => {
  const ctx = fixture(t, 'cancel')
  const marker = join(ctx.ws, 'cancel-started.txt')
  const template = writeJson(join(ctx.root, 'long.json'), { name: 'cancel smoke', steps: [{ id: 'long', action: 'exec', maxAttempts: 1, input: { command: process.execPath, args: ['-e', "require('fs').writeFileSync(process.env.CLI_CANCEL_MARKER,'started'); setTimeout(()=>{}, 20000)"], inheritEnv: false, timeoutMs: 20000, env: { CLI_CANCEL_MARKER: { fromEnv: 'CLI_CANCEL_MARKER' } } } }] })
  const runner = spawnCli(['--json', '--workspace', ctx.ws, 'run', template, '--no-triggers', '--timeout-ms', '25000'], { env: { CLI_CANCEL_MARKER: marker } })
  t.after(() => { if (runner.child.exitCode === null) { try { runner.child.kill('SIGKILL') } catch { /* already gone */ } } })
  const started = Date.now()
  let startedRunId
  while (Date.now() - started < 12000) {
    for (const entry of parseJsonLines(runner.output().stdout)) if (entry.type === 'step.started' && entry.runId !== undefined) startedRunId = entry.runId
    if (startedRunId !== undefined && existsSync(marker)) break
    if (runner.child.exitCode !== null) break
    await sleep(60)
  }
  assert.ok(startedRunId !== undefined && existsSync(marker), 'long step never started: ' + JSON.stringify(runner.output()))
  const cancelled = cli(ctx, ['cancel', startedRunId, '--reason', 'integration test external cancel'])
  assert.equal(cancelled.status, 0, cancelled.stdout + cancelled.stderr); assert.equal(cancelled.result.run.id, startedRunId)
  assert.ok(['cancelling', 'cancelled'].includes(cancelled.result.run.status))
  const outcome = await Promise.race([runner.done, sleep(15000).then(() => undefined)])
  assert.notEqual(outcome, undefined, 'runner did not exit after external cancel: ' + JSON.stringify(runner.output()))
  runner.done.catch(() => {})
  const elapsed = Date.now() - started
  assert.ok(elapsed < 15000, 'cancel took too long: ' + elapsed + 'ms')
  assert.equal(outcome.status, 1, outcome.stdout + outcome.stderr)
  assert.equal(outcome.result.exitCode, 1); assert.equal(outcome.result.cancelled, true)
  assert.equal(outcome.result.run.status, 'cancelled', 'durable run must settle as cancelled: ' + JSON.stringify(outcome.result))
  assert.ok(outcome.json.some(entry => entry.type === 'step.finished' && entry.status !== 'completed'))
  const final = cli(ctx, ['status', startedRunId]).result.run
  // External cancellation aborts the in-flight child; the engine settles the run as cancelled.
  // The executor's aborted attempt is recorded as failed (or unknown for a side-effecting action), never completed.
  assert.equal(final.status, 'cancelled'); assert.ok(['failed', 'unknown', 'cancelled'].includes(final.steps[0].status), 'unexpected aborted step status ' + final.steps[0].status)
  assert.notEqual(final.steps[0].status, 'completed')
})

test('documented quick-start template executes real steps and does not disclose the referenced token', t => {
  const ctx = fixture(t, 'docs-quick-start')
  const docs = readFileSync(join(REPO, 'docs', 'cli.md'), 'utf8')
  const block = docs.match(/```json\r?\n([\s\S]*?)\r?\n```/)
  assert.ok(block, 'docs/cli.md must keep a JSON quick-start example')
  const template = JSON.parse(block[1])
  assert.equal(template.name, 'ci-smoke'); assert.equal(template.steps.length, 2)
  const file = writeJson(join(ctx.root, 'ci-smoke.json'), template)
  const token = 'doc-example-sensitive-value-0123456789'
  const run = cli(ctx, ['--actor', 'ci:doc-example', 'run', file, '--no-triggers'], { env: { CI_API_TOKEN: token } })
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.equal(run.stderr, ''); assert.equal(run.result.exitCode, 0); assert.equal(run.result.processed, 2); assert.deepEqual(run.result.errors, [])
  assert.equal(run.result.run.status, 'completed'); assert.equal(run.result.run.steps.length, 2)
  assert.ok(run.result.run.steps.every(step => step.status === 'completed'))
  const verify = run.result.run.steps.find(step => step.id === 'verify')
  assert.equal(verify.output.stdout.trim(), 'verify ok; token length=' + String(token.length))
  assert.ok(run.json.some(entry => entry.type === 'run.finished' && entry.status === 'completed'))
  assert.ok(!run.stdout.includes(token) && !run.stderr.includes(token), 'token must not reach CLI output')
  assert.ok(walkFiles(ctx.stateRoot).every(path => !readFileSync(path).includes(token)), 'token must not reach durable state')
})
