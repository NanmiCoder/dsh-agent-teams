// t34: unlocked readers must never accept torn bytes from the degraded Windows
// in-place commit, while genuine power-loss zero-filling and corruption still fail closed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fsPromises, { mkdtemp, readFile as readRaw, readdir, rm, writeFile as writeRaw } from 'node:fs/promises'
import fsBuiltin, { realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  ZeroFilledTeamStateError, createTeamDir, readTeam, readTeamOrQuarantineZeroFilled, readTeamSync, writeTeam,
} from '../lib/state.js'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const eperm = () => Object.assign(new Error('EPERM: injected rename denial for degraded-write test'), { code: 'EPERM' })
const fenceNames = names => names.filter(name => name.endsWith('.tmp') || name.includes('.degraded-write-') || name.endsWith('.fence'))

function makeTeam(status = 'working') {
  const now = Date.now()
  return { id: 'test', name: 'State Race Test', captainSessionId: 'captain-session', createdAt: now, taskSeq: 0,
    members: [{ id: 'member-session', name: 'alpha', status, joinedAt: now }], tasks: [] }
}

async function setup(t) {
  const workspace = realpathSync.native(await mkdtemp(join(tmpdir(), 'state-race-')))
  const root = join(workspace, '.agent-teams')
  const team = makeTeam()
  await createTeamDir(root, team)
  const file = join(root, 'test', 'team.json')
  const dir = join(root, 'test')
  t.after(() => rm(workspace, { recursive: true, force: true }))
  return { workspace, root, team, file, dir }
}

// Inject the real Windows degradation: every rename to team.json is refused, so
// atomicWriteText takes its direct-write fallback. The patched direct write
// first commits a deterministic torn prefix, announces it, then waits on a gate.
async function withPausedFallback({ root, team, file }, prefixLength, run) {
  const originalRename = fsPromises.rename
  const originalWriteFile = fsPromises.writeFile
  let releaseGate
  let hit
  const gate = new Promise(resolve => { releaseGate = resolve })
  const reached = new Promise(resolve => { hit = resolve })
  fsPromises.rename = async (from, to) => {
    if (to === file) throw eperm()
    return originalRename(from, to)
  }
  fsPromises.writeFile = async (target, ...args) => {
    if (target === file) {
      const payload = String(args[0])
      const partial = prefixLength === undefined ? payload.slice(0, Math.floor(payload.length / 2)) : payload.slice(0, prefixLength)
      await originalWriteFile(target, partial, 'utf8')
      hit()
      await gate
    }
    return originalWriteFile(target, ...args)
  }
  syncBuiltinESMExports()
  let writing
  let restored = false
  const release = () => releaseGate()
  const restore = () => {
    if (restored) return
    restored = true
    fsPromises.rename = originalRename
    fsPromises.writeFile = originalWriteFile
    syncBuiltinESMExports()
  }
  try {
    return await run({
      reached,
      release,
      start(updated) {
        writing = writeTeam(root, updated)
        return writing.then(() => undefined, error => error)
      },
    })
  } finally {
    restore()
    release()
    await writing?.catch(() => undefined)
  }
}

test('an async unlocked reader waits for a fenced degraded write and returns the new committed state', async t => {
  const fixture = await setup(t)
  const updated = { ...fixture.team, taskSeq: 7, members: [{ ...fixture.team.members[0], status: 'idle' }] }
  await withPausedFallback(fixture, undefined, async ({ reached, release, start }) => {
    const outcome = start(updated)
    await reached
    const torn = await readRaw(fixture.file, 'utf8')
    assert.ok(torn.length > 0 && torn.length < JSON.stringify(updated, null, 2).length, 'the target is observably truncated while the writer is paused')
    let settled = false
    const reading = readTeam(fixture.root, 'test')
    reading.then(() => { settled = true }, () => { settled = true })
    await wait(80)
    assert.equal(settled, false, 'reader must keep waiting while the degraded commit is fenced and unfinished')
    release()
    const observed = await reading
    assert.equal(observed.taskSeq, 7)
    assert.equal(observed.members[0].status, 'idle')
    assert.equal(await outcome, undefined)
  })
  assert.deepEqual(fenceNames(await readdir(fixture.dir)), [], 'fallback fences and temp files are retired after commit')
  const final = JSON.parse(await readRaw(fixture.file, 'utf8'))
  assert.equal(final.taskSeq, 7)
})

test('a fenced zero-filled observation remains fail-closed and bounded when the writer does not finish', async t => {
  const fixture = await setup(t)
  const updated = { ...fixture.team, taskSeq: 8, members: [{ ...fixture.team.members[0], status: 'idle' }] }
  await withPausedFallback(fixture, 0, async ({ reached, release, start }) => {
    const outcome = start(updated)
    await reached
    assert.equal((await readRaw(fixture.file, 'utf8')).length, 0, 'in-place truncation exposes an empty file')
    const started = Date.now()
    const caught = await readTeam(fixture.root, 'test').then(() => undefined, error => error)
    const elapsed = Date.now() - started
    assert.ok(caught instanceof ZeroFilledTeamStateError, 'torn zero-filled bytes are never accepted or downgraded to undefined')
    assert.match(caught.message, /zero-filled or empty AgentTeams state in team "test"/)
    assert.ok(elapsed >= 1800, `reader must wait for the live fence until its bounded budget expires (waited ${elapsed}ms)`)
    assert.ok(elapsed < 5000, `fenced wait must stay bounded (waited ${elapsed}ms)`)
    release()
    assert.equal(await outcome, undefined)
  })
  const recovered = await readTeam(fixture.root, 'test')
  assert.equal(recovered.taskSeq, 8)
  assert.deepEqual(fenceNames(await readdir(fixture.dir)), [])
})

test('genuine power-loss zero-filled and nonblank corrupt files still fail closed without being quarantined as transient', async t => {
  const fixture = await setup(t)
  await writeRaw(fixture.file, '\0\0\0\0\0\0\0\0', 'utf8')
  await assert.rejects(() => readTeam(fixture.root, 'test'), error => error instanceof ZeroFilledTeamStateError && /zero-filled or empty/.test(error.message))
  assert.throws(() => readTeamSync(fixture.root, 'test'), error => error instanceof ZeroFilledTeamStateError && /zero-filled or empty/.test(error.message))
  assert.equal(await readTeamOrQuarantineZeroFilled(fixture.root, 'test'), undefined)
  const quarantined = (await readdir(fixture.dir)).filter(name => name.startsWith('team.json.zero-filled-'))
  assert.equal(quarantined.length, 1, 'a real zero-filled file keeps the existing quarantine evidence path')
  assert.equal(await readTeam(fixture.root, 'test'), undefined)
  await writeRaw(fixture.file, '{"broken": ', 'utf8')
  await assert.rejects(() => readTeam(fixture.root, 'test'), SyntaxError)
  await assert.rejects(() => readTeamOrQuarantineZeroFilled(fixture.root, 'test'), SyntaxError)
  assert.equal(await readRaw(fixture.file, 'utf8'), '{"broken": ', 'non-blank corruption is reported untouched')
})

// A worker thread has no access to the parent's in-memory fence registry. It
// therefore proves the sibling marker protocol used for cross-process readers.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const fsPromises = require('node:fs/promises');
  const { syncBuiltinESMExports } = require('node:module');
  const originalRename = fsPromises.rename;
  const originalWriteFile = fsPromises.writeFile;
  fsPromises.rename = async (from, to) => {
    if (to === workerData.file) throw Object.assign(new Error('EPERM: injected in worker'), { code: 'EPERM' });
    return originalRename(from, to);
  };
  fsPromises.writeFile = async (target, ...args) => {
    if (target === workerData.file) {
      const partial = String(args[0]).slice(0, workerData.prefixLength);
      await originalWriteFile(target, partial, 'utf8');
      parentPort.postMessage({ type: 'partial' });
      if (workerData.crash) process.exit(0);
      await new Promise(resolve => parentPort.once('message', resolve));
      if (workerData.holdMs > 0) await new Promise(resolve => setTimeout(resolve, workerData.holdMs));
    }
    return originalWriteFile(target, ...args);
  };
  syncBuiltinESMExports();
  const state = await import(workerData.moduleUrl);
  await state.writeTeam(workerData.root, workerData.team);
  parentPort.postMessage({ type: 'done' });
})().catch(error => parentPort.postMessage({ type: 'error', message: String(error), stack: error && error.stack }));
`

function launchDegradedWriter({ root, file, team, prefixLength, holdMs = 0, crash = false }) {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: {
    moduleUrl: new URL('../lib/state.js', import.meta.url).href, root, file, team, prefixLength, holdMs, crash,
  } })
  let resolvePartial, rejectPartial, resolveDone, rejectDone
  let partialSeen = false, doneSeen = false
  const partial = new Promise((resolve, reject) => { resolvePartial = resolve; rejectPartial = reject })
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
  const fail = error => { if (!partialSeen) rejectPartial(error); if (!doneSeen) rejectDone(error) }
  worker.on('message', message => {
    if (message.type === 'partial') { partialSeen = true; resolvePartial() }
    else if (message.type === 'done') { doneSeen = true; resolveDone() }
    else if (message.type === 'error') fail(new Error(message.message + '\n' + message.stack))
  })
  worker.on('error', fail)
  worker.on('exit', code => { if (!doneSeen) fail(new Error('degraded writer exited before completion, code ' + code)) })
  partial.catch(() => undefined)
  done.catch(() => undefined)
  return { worker, partial, done }
}

test('a cross-thread marker fences async readers until the degraded commit finishes', async t => {
  const fixture = await setup(t)
  const updated = { ...fixture.team, taskSeq: 11, members: [{ ...fixture.team.members[0], status: 'idle' }] }
  const { worker, partial, done } = launchDegradedWriter({ root: fixture.root, file: fixture.file, team: updated, prefixLength: 60 })
  try {
    await partial
    let settled = false
    const reading = readTeam(fixture.root, 'test')
    reading.then(() => { settled = true }, () => { settled = true })
    await wait(80)
    assert.equal(settled, false, 'the filesystem marker alone must keep the async reader waiting')
    worker.postMessage('release')
    const observed = await reading
    assert.equal(observed.taskSeq, 11)
    assert.equal(observed.members[0].status, 'idle')
    await done
  } finally { await worker.terminate() }
  assert.deepEqual(fenceNames(await readdir(fixture.dir)), [])
})

test('a cross-thread marker fences synchronous cold reads until the degraded commit finishes', async t => {
  const fixture = await setup(t)
  const updated = { ...fixture.team, taskSeq: 12, members: [{ ...fixture.team.members[0], status: 'idle' }] }
  const { worker, partial, done } = launchDegradedWriter({ root: fixture.root, file: fixture.file, team: updated, prefixLength: 60, holdMs: 110 })
  try {
    await partial
    assert.throws(() => JSON.parse(fsBuiltin.readFileSync(fixture.file, 'utf8'))) // raw target is genuinely torn before release
    worker.postMessage('release')
    // This call blocks the main isolate's event loop. Only the worker thread
    // can finish the in-place write and retire its marker.
    const observed = readTeamSync(fixture.root, 'test')
    assert.equal(observed.taskSeq, 12)
    assert.equal(observed.members[0].status, 'idle')
    await done
  } finally { await worker.terminate() }
  assert.deepEqual(fenceNames(await readdir(fixture.dir)), [])
})

test('a crashed writer leaves a stale marker that only extends a bounded fail-closed wait', async t => {
  const fixture = await setup(t)
  const updated = { ...fixture.team, taskSeq: 13, members: [{ ...fixture.team.members[0], status: 'idle' }] }
  const { worker, partial } = launchDegradedWriter({ root: fixture.root, file: fixture.file, team: updated, prefixLength: 0, crash: true })
  try {
    await partial
    await worker.terminate()
    await wait(20)
    const names = await readdir(fixture.dir)
    assert.ok(names.some(name => name.startsWith('.degraded-write-') && name.endsWith('.fence')), 'crash leaves its marker for bounded-reader evidence')
    assert.equal((await readRaw(fixture.file, 'utf8')).length, 0)
    const started = Date.now()
    const caught = await readTeam(fixture.root, 'test').then(() => undefined, error => error)
    const elapsed = Date.now() - started
    assert.ok(caught instanceof ZeroFilledTeamStateError, 'stale evidence cannot authorize accepting torn bytes')
    assert.ok(elapsed >= 1800 && elapsed < 5000, `stale marker wait is bounded (waited ${elapsed}ms)`)
    const fresh = { ...fixture.team, taskSeq: 14, members: [{ ...fixture.team.members[0], status: 'idle' }] }
    await writeTeam(fixture.root, fresh)
    assert.equal((await readTeam(fixture.root, 'test')).taskSeq, 14, 'valid committed state is readable despite stale evidence')
  } finally { await worker.terminate() }
})

test('guarded degraded fallback applies onCommit once after a complete sync write; abort never commits or fences', async t => {
  const fixture = await setup(t)
  const originalRenameSync = fsBuiltin.renameSync
  let refused = 0
  fsBuiltin.renameSync = (from, to) => {
    if (to === fixture.file) { refused += 1; throw eperm() }
    return originalRenameSync(from, to)
  }
  syncBuiltinESMExports()
  try {
    const updated = { ...fixture.team, taskSeq: 21, members: [{ ...fixture.team.members[0], status: 'idle' }] }
    const controller = new AbortController()
    let effects = 0
    let seenDuringEffect
    await writeTeam(fixture.root, updated, {
      signal: controller.signal,
      onCommit() { effects += 1; seenDuringEffect = readTeamSync(fixture.root, 'test') },
    })
    assert.equal(refused, 4, 'one initial sync rename plus three retries precede the fallback')
    assert.equal(effects, 1, 'the live effect runs exactly once for the direct fallback')
    assert.equal(seenDuringEffect.taskSeq, 21, 'the complete replacement is visible when onCommit runs')
    assert.equal(seenDuringEffect.members[0].status, 'idle')
    assert.deepEqual(fenceNames(await readdir(fixture.dir)), [])

    const aborted = new AbortController()
    aborted.abort()
    const refusedBefore = refused
    let abortedEffects = 0
    await writeTeam(fixture.root, { ...updated, taskSeq: 99 }, {
      signal: aborted.signal,
      onCommit() { abortedEffects += 1 },
    })
    assert.equal(abortedEffects, 0, 'an aborted guarded write never runs onCommit')
    assert.equal(refused, refusedBefore, 'an aborted guarded write does not attempt replacement')
    assert.equal((await readTeam(fixture.root, 'test')).taskSeq, 21)
    assert.deepEqual(fenceNames(await readdir(fixture.dir)), [])

    const boom = new Error('effect failed after commit')
    let throwingEffects = 0
    await assert.rejects(() => writeTeam(fixture.root, { ...updated, taskSeq: 22 }, {
      signal: new AbortController().signal,
      onCommit() { throwingEffects += 1; throw boom },
    }), error => error === boom)
    assert.equal(throwingEffects, 1, 'an effect failure is rethrown without repeating the effect or filesystem fallback')
    assert.equal((await readTeam(fixture.root, 'test')).taskSeq, 22)
    assert.deepEqual(fenceNames(await readdir(fixture.dir)), [], 'fences are retired even when onCommit throws')
  } finally {
    fsBuiltin.renameSync = originalRenameSync
    syncBuiltinESMExports()
  }
})
