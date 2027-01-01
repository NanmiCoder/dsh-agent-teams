/** Real OS-process regression tests for src/os-lock.ts. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { OS_LOCK_SCHEMA, OsLockError, acquireOsLock, inspectOsLockMetadata, osLockPathFor } from '../lib/os-lock.js'

const workerPath = fileURLToPath(new URL('./fixtures/durable-state-worker.mjs', import.meta.url))

function makeTemp(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-os-lock-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))
  return root
}

function spawnWorker(mode, args = []) {
  const child = spawn(process.execPath, [workerPath, mode, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const events = []
  const waiters = []
  let stdoutBuffer = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.on('error', () => { /* process may already be gone */ })
  const exited = new Promise(resolveExit => child.once('exit', (code, signal) => {
    const exit = { code, signal, stderr }
    for (const waiter of waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(new Error('worker ' + mode + ' exited before expected event; exit=' + JSON.stringify(exit) + ' stdout=' + stdoutBuffer)) }
    resolveExit(exit)
  }))
  const onLine = line => {
    if (line.trim() === '') return
    let event
    try { event = JSON.parse(line) } catch { throw new Error('worker emitted non-JSON stdout: ' + line.slice(0, 500)) }
    events.push(event)
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (!waiters[i].predicate(event)) continue
      const waiter = waiters.splice(i, 1)[0]
      clearTimeout(waiter.timer)
      waiter.resolve(event)
    }
  }
  child.stdout.on('data', chunk => {
    stdoutBuffer += chunk
    for (;;) { const idx = stdoutBuffer.indexOf('\n'); if (idx < 0) break; const line = stdoutBuffer.slice(0, idx); stdoutBuffer = stdoutBuffer.slice(idx + 1); onLine(line) }
  })
  return {
    child, events, exited,
    get stderr() { return stderr },
    waitFor(predicate, timeoutMs = 15000) {
      const existing = events.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      return new Promise((resolveEvent, rejectEvent) => {
        const waiter = { predicate, resolve: resolveEvent, reject: rejectEvent, timer: setTimeout(() => { const idx = waiters.indexOf(waiter); if (idx >= 0) waiters.splice(idx, 1); rejectEvent(new Error('Timed out waiting for worker ' + mode + ' event; events=' + JSON.stringify(events) + ' stderr=' + stderr)) }, timeoutMs) }
        waiters.push(waiter)
      })
    },
    send(command) { child.stdin.write(command + '\n') },
  }
}

test('OS lock names, option validation, metadata and idempotent release', async t => {
  const root = makeTemp(t)
  assert.equal(osLockPathFor(root, 'team:write-1'), resolve(root, 'team:write-1.lock.sqlite'))
  for (const bad of ['', '.hidden', 'a/b', 'a b', 'a'.repeat(129), 'name\0x', 'ư']) assert.throws(() => osLockPathFor(root, bad), error => error instanceof OsLockError && error.code === 'OS_LOCK_INVALID_ARGUMENT')
  assert.throws(() => osLockPathFor('', 'valid'), error => error.code === 'OS_LOCK_INVALID_ARGUMENT')
  const lockPath = osLockPathFor(root, 'validation')
  assert.equal(lockPath, resolve(root, 'validation.lock.sqlite'))
  assert.deepEqual(inspectOsLockMetadata(lockPath), { state: 'missing' })
  for (const bad of [{ acquireTimeoutMs: -1 }, { acquireTimeoutMs: 300001 }, { acquireTimeoutMs: '5' }, { pollMinMs: 0 }, { pollMaxMs: 2001 }, { pollMinMs: 50 }, { pollMinMs: 5, pollMaxMs: 4 }, { extra: true }]) {
    await assert.rejects(acquireOsLock(lockPath, bad), error => error instanceof OsLockError && error.code === 'OS_LOCK_INVALID_ARGUMENT', JSON.stringify(bad))
  }
  await assert.rejects(acquireOsLock('', {}), error => error.code === 'OS_LOCK_INVALID_ARGUMENT')
  await assert.rejects(acquireOsLock(join(root, 'bad name.lock.sqlite'), {}), error => error.code === 'OS_LOCK_INVALID_ARGUMENT')
  const handle = await acquireOsLock(lockPath, { acquireTimeoutMs: 0 })
  try {
    const inspection = inspectOsLockMetadata(lockPath)
    assert.equal(inspection.state, 'valid')
    assert.equal(inspection.owner.schema, OS_LOCK_SCHEMA)
    assert.equal(inspection.owner.version, 1)
    assert.equal(inspection.owner.backend, 'sqlite-begin-exclusive')
    assert.equal(inspection.owner.name, 'validation')
    assert.equal(inspection.owner.pid, process.pid)
    assert.match(inspection.owner.token, /^[0-9a-f]{32}$/)
    assert.equal(inspection.owner.token, handle.token)
    assert.equal(handle.lockPath, lockPath)
    assert.equal(handle.metadataPath, lockPath + '.owner.json')
    assert.ok(Number.isFinite(Date.parse(inspection.owner.acquiredAt)))
    assert.equal(handle.isHeldByOwner(), true)
    assert.equal(handle.recoveredStaleOwner, undefined)
    assert.equal(statSync(lockPath).size, 0, 'the empty kernel-locked file is not a data store')
  } finally { handle.releaseSync() }
  assert.equal(handle.isHeldByOwner(), false)
  assert.deepEqual(inspectOsLockMetadata(lockPath), { state: 'missing' })
  assert.equal(existsSync(lockPath), true)
  handle.releaseSync() // idempotent after a successful release
  const next = await acquireOsLock(lockPath, { acquireTimeoutMs: 1000 })
  assert.notEqual(next.token, handle.token)
  await next.release()
  assert.deepEqual(inspectOsLockMetadata(lockPath), { state: 'missing' })
})

test('a live owner is exclusive, stale-looking metadata never steals the lock, and token loss refuses unsafe release', async t => {
  const root = makeTemp(t)
  const lockPath = osLockPathFor(root, 'owner-check')
  const first = await acquireOsLock(lockPath, { acquireTimeoutMs: 500 })
  try {
    const t0 = Date.now()
    const denied = await acquireOsLock(lockPath, { acquireTimeoutMs: 140, pollMinMs: 2, pollMaxMs: 8 }).then(() => undefined, error => error)
    const elapsed = Date.now() - t0
    assert.ok(denied instanceof OsLockError)
    assert.equal(denied.code, 'OS_LOCK_TIMEOUT')
    assert.equal(denied.lockPath, lockPath)
    assert.equal(denied.holder.token, first.token)
    assert.equal(denied.holder.pid, process.pid)
    assert.ok(elapsed >= 100 && elapsed < 3000, 'contention is bounded, elapsed=' + elapsed)
    // Simulate an ancient wall-clock in the diagnostic sidecar while this process still owns the kernel lock.
    const old = { ...JSON.parse(readFileSync(first.metadataPath, 'utf8')), acquiredAt: '2000-01-01T00:00:00.000Z', acquiredAtMs: 946684800000 }
    writeFileSync(first.metadataPath, JSON.stringify(old) + '\n', 'utf8')
    const still = await acquireOsLock(lockPath, { acquireTimeoutMs: 110, pollMinMs: 2, pollMaxMs: 6 }).then(() => undefined, error => error)
    assert.equal(still.code, 'OS_LOCK_TIMEOUT', 'old sidecar age must never authorize stealing a live kernel lock')
    assert.equal(still.holder.acquiredAtMs, 946684800000)
    assert.equal(first.isHeldByOwner(), true, 'same token remains owner even when diagnostic timestamps changed')
  } finally { first.releaseSync() }
  assert.equal(existsSync(first.metadataPath), false)

  const second = await acquireOsLock(lockPath, { acquireTimeoutMs: 500 })
  writeFileSync(second.metadataPath, '{"schema":"truncated', 'utf8')
  const corrupt = inspectOsLockMetadata(lockPath)
  assert.equal(corrupt.state, 'corrupt')
  assert.equal(corrupt.owner, undefined)
  assert.ok(corrupt.reason.length > 0 && corrupt.reason.length < 300)
  assert.equal(second.isHeldByOwner(), false)
  const deniedByKernel = await acquireOsLock(lockPath, { acquireTimeoutMs: 100, pollMinMs: 2, pollMaxMs: 6 }).then(() => undefined, error => error)
  assert.equal(deniedByKernel.code, 'OS_LOCK_TIMEOUT', 'corrupt sidecar is not a reason to ignore the kernel lock')
  assert.equal(deniedByKernel.holder, undefined)
  assert.throws(() => second.releaseSync(), error => error instanceof OsLockError && error.code === 'OS_LOCK_LOST' && error.lockPath === lockPath)
  second.releaseSync() // the handle already released its kernel lock on the failed-token path
  const third = await acquireOsLock(lockPath, { acquireTimeoutMs: 500 })
  assert.equal(third.recoveredStaleOwner, undefined, 'unparseable metadata is overwritten but not reported as a valid prior owner')
  assert.equal(inspectOsLockMetadata(lockPath).owner.token, third.token)
  await third.release()
})

test('real child process holds the kernel lock across parent and contender; release hands off without overlap', async t => {
  const root = makeTemp(t)
  const lockPath = osLockPathFor(root, 'handoff')
  const holder = spawnWorker('os-hold', [lockPath, '4000'])
  t.after(() => { try { holder.child.kill('SIGKILL') } catch {} })
  const acquired = await holder.waitFor(e => e.event === 'acquired')
  assert.equal(acquired.pid, holder.child.pid)
  assert.equal(acquired.recoveredToken, null)
  const owner = inspectOsLockMetadata(lockPath).owner
  assert.equal(owner.pid, holder.child.pid)
  assert.equal(owner.token, acquired.token)
  assert.notEqual(owner.pid, process.pid)

  const startWait = Date.now()
  const parentDenied = await acquireOsLock(lockPath, { acquireTimeoutMs: 160, pollMinMs: 2, pollMaxMs: 8 }).then(() => undefined, error => error)
  assert.equal(parentDenied.code, 'OS_LOCK_TIMEOUT')
  assert.equal(parentDenied.holder.pid, holder.child.pid, 'timeout diagnostics name the real child PID')
  assert.equal(parentDenied.holder.token, acquired.token)
  assert.ok(Date.now() - startWait >= 110)

  const contender = spawnWorker('os-try', [lockPath, '6000'])
  t.after(() => { try { contender.child.kill('SIGKILL') } catch {} })
  await delay(280)
  assert.equal(contender.child.exitCode, null, 'second process must remain blocked while the first holds the lock')
  assert.equal(contender.events.length, 0, 'contender has not acquired while holder is alive')
  holder.send('release')
  const released = await holder.waitFor(e => e.event === 'released')
  assert.equal(released.token, acquired.token)
  const holderExit = await holder.exited
  assert.equal(holderExit.code, 0)
  const contenderAcquired = await contender.waitFor(e => e.event === 'acquired', 8000)
  assert.notEqual(contenderAcquired.token, acquired.token)
  assert.equal(contenderAcquired.pid, contender.child.pid)
  assert.equal(contenderAcquired.recoveredToken, null, 'clean release removes diagnostic metadata before the kernel lock is freed')
  assert.ok(contenderAcquired.waitedMs >= 150, 'contender actually waited for the holder, waitedMs=' + contenderAcquired.waitedMs)
  const contenderExit = await contender.exited
  assert.equal(contenderExit.code, 0, contender.stderr)
  assert.deepEqual(inspectOsLockMetadata(lockPath), { state: 'missing' })
})

test('SIGKILL of a lock holder is released by the OS; leftover owner metadata is reported and replaced, never trusted as a lease', async t => {
  const root = makeTemp(t)
  const lockPath = osLockPathFor(root, 'crash-release')
  const doomed = spawnWorker('os-hold', [lockPath, '4000'])
  t.after(() => { try { doomed.child.kill('SIGKILL') } catch {} })
  const acquired = await doomed.waitFor(e => e.event === 'acquired')
  assert.equal(acquired.pid, doomed.child.pid)
  const killedAt = Date.now()
  doomed.child.kill('SIGKILL')
  const exit = await doomed.exited
  assert.ok(exit.code !== 0 || exit.signal !== null, 'holder was terminated abruptly: ' + JSON.stringify(exit))
  // No release ran: the diagnostic sidecar still names the dead child.
  const leftover = inspectOsLockMetadata(lockPath)
  assert.equal(leftover.state, 'valid')
  assert.equal(leftover.owner.pid, doomed.child.pid)
  assert.equal(leftover.owner.token, acquired.token)
  const successor = spawnWorker('os-try', [lockPath, '4000'])
  t.after(() => { try { successor.child.kill('SIGKILL') } catch {} })
  const next = await successor.waitFor(e => e.event === 'acquired', 8000)
  assert.equal(next.recoveredToken, acquired.token, 'stale metadata from the crashed PID is reported after the kernel lock is acquired')
  assert.equal(next.recoveredPid, doomed.child.pid)
  assert.notEqual(next.token, acquired.token)
  assert.notEqual(next.pid, doomed.child.pid)
  assert.ok(Date.now() - killedAt < 3000)
  const successorExit = await successor.exited
  assert.equal(successorExit.code, 0, successor.stderr)
  assert.deepEqual(inspectOsLockMetadata(lockPath), { state: 'missing' })
  // The dead holder cannot block or corrupt later acquisitions.
  const again = await acquireOsLock(lockPath, { acquireTimeoutMs: 1000 })
  assert.equal(again.recoveredStaleOwner, undefined)
  await again.release()
})

test('four independent processes contend with bounded retries and strictly serialized critical sections', async t => {
  const root = makeTemp(t)
  const lockPath = osLockPathFor(root, 'contended')
  const logPath = join(root, 'critical-section.log')
  const workers = [0, 1, 2, 3].map(index => spawnWorker('os-contend', [lockPath, '8000', logPath, String(24 + index * 7)]))
  t.after(() => { for (const worker of workers) { try { worker.child.kill('SIGKILL') } catch {} } })
  const acquired = await Promise.all(workers.map(worker => worker.waitFor(e => e.event === 'acquired', 15000)))
  assert.equal(new Set(acquired.map(event => event.token)).size, 4)
  assert.deepEqual(acquired.map(event => event.pid).sort((a, b) => a - b), workers.map(worker => worker.child.pid).sort((a, b) => a - b))
  for (const worker of workers) { const exit = await worker.exited; assert.equal(exit.code, 0, worker.stderr) }
  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(entries.length, 8)
  let depth = 0
  let active = null
  for (const entry of entries) {
    if (entry.event === 'begin') {
      assert.equal(depth, 0, 'a second process entered the critical section while another held the lock: ' + JSON.stringify(entries))
      depth = 1; active = entry
    } else {
      assert.equal(entry.event, 'end')
      assert.equal(depth, 1)
      assert.equal(entry.pid, active.pid)
      assert.equal(entry.token, active.token)
      depth = 0; active = null
    }
  }
  assert.equal(depth, 0)
  assert.deepEqual(inspectOsLockMetadata(lockPath), { state: 'missing' })
})
