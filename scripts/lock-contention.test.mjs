// t38: bounded, ownership-safe lock contention. Real stores are exercised with
// deterministic filesystem faults injected at the Node fs/promises boundary.
import test from 'node:test'
import assert from 'node:assert/strict'
import fsPromises, { mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { retryLockFilesystemOperation, reclaimStaleLockFile } from '../src/file-lock.ts'
import { UsageBudgetLedger, UsageBudgetLedgerError } from '../src/usage-budget-ledger.ts'
import { InsightsStore, buildTeamInsights } from '../src/team-insights.ts'
import { TraceStore } from '../src/trace-store.ts'
import { TeamTemplateError, createTemplate } from '../src/team-templates.ts'
import { RepositoryLockError, acquireRepositoryLock } from '../src/worktree-isolation.ts'

const T0 = 1_700_000_000_000
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && resolve(a).toLowerCase() === resolve(b).toLowerCase()
const errno = (code, op) => Object.assign(new Error(code + ': injected ' + op + ' contention'), { code })
const delay = (ms) => new Promise((done) => setTimeout(done, ms))

async function captureError(promise) {
  try { await promise } catch (error) { return error }
  assert.fail('expected the operation to reject')
}
function within(elapsed, minimum, maximum, label) {
  assert.ok(elapsed >= minimum && elapsed < maximum, label + ' must be bounded: ' + elapsed + 'ms (expected ' + minimum + '..' + maximum + ')')
}
async function freshDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-teams-lock-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}
async function entries(dir) { return (await readdir(dir)).sort() }

// Each wrapper replaces one method on the default fs/promises object, then
// synchronizes builtin named-export bindings. Returns an explicit restore.
function faults(t, replacements) {
  const originals = new Map()
  for (const [name, wrap] of Object.entries(replacements)) {
    const original = fsPromises[name]
    originals.set(name, original)
    fsPromises[name] = wrap(original)
  }
  syncBuiltinESMExports()
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    for (const [name, original] of originals) fsPromises[name] = original
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
}
function usageEvent(requestId, tokens = 10) {
  return { requestId, source: 'actual', model: 'model-a', atMs: T0, tokens: { input: tokens, output: 1 }, teamId: 'team-a', projectId: 'proj-a' }
}
function insightsReport() { return buildTeamInsights({ snapshots: [], generatedAtMs: T0, minSamples: 1 }) }
function templateInput() { return { name: 'Lock recovery', goal: 'Prove lock ownership and bounded contention.', members: [{ name: 'solo' }], tasks: [] } }
function repoPolicy(extra = {}) {
  return { acquireTimeoutMs: 1000, staleAfterMs: 60_000, heartbeatMs: 5000, pollMinMs: 5, pollMaxMs: 15, ...extra }
}

test('shared retry helper handles only transient contention and gives up with the original error', async (t) => {
  const sequence = ['EPERM', 'EACCES', 'EBUSY', 'EAGAIN', 'EWOULDBLOCK']
  let calls = 0
  const value = await retryLockFilesystemOperation(async () => {
    const code = sequence[calls++]
    if (code !== undefined) throw errno(code, 'open')
    return 'acquired'
  }, { maxAttempts: 12, baseDelayMs: 1, maxDelayMs: 3 })
  assert.equal(value, 'acquired')
  assert.equal(calls, 6)
  // Backoff is wall-clock policy. Freeze Date and timers for this assertion so
  // host scheduling or coverage overhead cannot change the observed delay.
  // The expected pauses follow min(maxDelayMs, baseDelayMs * failedAttempt):
  // 2, 4, 4 (capped from 6), 4 (capped from 8). No pause follows attempt 5.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  try {
    // Node versions exposing tickAsync can drive async timer callbacks directly;
    // on versions with only tick(), drain the resulting promise reactions on a
    // real setImmediate (Date and setTimeout stay fully mocked).
    const advanceTimers = async (ms) => {
      if (typeof t.mock.timers.tickAsync === 'function') return t.mock.timers.tickAsync(ms)
      t.mock.timers.tick(ms)
      await new Promise((done) => setImmediate(done))
    }
    const permanent = errno('EPERM', 'permanent-open')
    const started = Date.now()
    let attempts = 0
    let settled = false
    let failure
    const pending = retryLockFilesystemOperation(async () => { attempts++; throw permanent }, { maxAttempts: 5, baseDelayMs: 2, maxDelayMs: 4 }).then(
      (resolved) => { settled = true; return { status: 'fulfilled', resolved } },
      (error) => { settled = true; failure = error; return { status: 'rejected', error } },
    )
    await advanceTimers(0)
    assert.equal(attempts, 1, 'the first attempt runs without waiting')
    assert.equal(settled, false, 'contention schedules a retry instead of rejecting')
    assert.equal(Date.now(), started, 'nothing has elapsed before a timer is advanced')
    const expectedDelays = [2, 4, 4, 4]
    let elapsed = 0
    for (const [index, expectedDelay] of expectedDelays.entries()) {
      const finalAttempt = index === expectedDelays.length - 1
      // One millisecond early the retry must still be pending: this catches a
      // too-short pause as well as an early settlement without relying on host timing.
      await advanceTimers(expectedDelay - 1)
      assert.equal(settled, false, 'retry ' + (index + 1) + ' must not settle before its full delay')
      assert.equal(attempts, index + 1, 'no extra attempt is made before retry ' + (index + 1) + ' is due')
      assert.equal(Date.now(), started + elapsed + expectedDelay - 1, 'clock before retry ' + (index + 1) + ' is due')
      await advanceTimers(1)
      elapsed += expectedDelay
      assert.equal(Date.now(), started + elapsed, 'clock when retry ' + (index + 1) + ' fires')
      assert.equal(attempts, index + 2, 'retry ' + (index + 1) + ' runs exactly once at its scheduled delay')
      assert.equal(settled, finalAttempt, 'only exhaustion after the fifth attempt rejects')
      if (finalAttempt) assert.equal(failure, permanent, 'the original error object is rethrown')
    }
    const outcome = await pending
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.error, permanent, 'the retry promise rejects with the original error object')
    const measuredElapsed = Date.now() - started
    assert.equal(measuredElapsed, 14, 'total backoff is exactly 2 + 4 + 4 + 4ms')
    within(measuredElapsed, 14, 1500, 'bounded helper retry')
    await advanceTimers(1500)
    assert.equal(attempts, 5, 'exhaustion schedules no further attempt or timer')
  } finally {
    t.mock.timers.reset()
  }
  let unrelated = 0
  const diskFull = errno('ENOSPC', 'write')
  const gotDisk = await captureError(retryLockFilesystemOperation(async () => { unrelated++; throw diskFull }, { maxAttempts: 5, baseDelayMs: 2 }))
  assert.equal(gotDisk, diskFull)
  assert.equal(unrelated, 1, 'unrelated errors must never be retried as contention')
})

test('ledger tolerates transient create and release contention and records exactly once', async (t) => {
  const dir = await freshDir(t)
  const filePath = join(dir, '.usage-state.json')
  const lockPath = join(dir, '.' + basename(filePath) + '.lock')
  const ledger = await UsageBudgetLedger.open({ filePath, config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }, lockTimeoutMs: 1500, lockStaleMs: 60_000 })
  let createFailures = 0
  let releaseFailures = 0
  let mode = 'create'
  const restore = faults(t, {
    open: (original) => async (path, ...args) => {
      if (samePath(path, lockPath) && args[0] === 'wx') {
        if (mode === 'create' && createFailures < 3) throw errno(['EPERM', 'EACCES', 'EBUSY'][createFailures++], 'ledger-open')
        if (mode === 'release' && releaseFailures < 2) throw errno(['EPERM', 'EBUSY'][releaseFailures++], 'ledger-reacquire')
      }
      return original(path, ...args)
    },
    unlink: (original) => async (path) => {
      if (samePath(path, lockPath) && releaseFailures < 2) throw errno(['EPERM', 'EBUSY'][releaseFailures++], 'ledger-unlink')
      return original(path)
    },
  })
  assert.equal((await ledger.record(usageEvent('r1'))).code, 'recorded')
  assert.equal(createFailures, 3)
  mode = 'release'
  assert.equal((await ledger.record(usageEvent('r2', 20))).code, 'recorded')
  assert.equal(releaseFailures, 2)
  restore()
  const report = await ledger.report(T0 + 100)
  assert.equal(report.totals.requestCount, 2)
  assert.equal(report.totals.totalTokens, 32)
  assert.deepEqual(await entries(dir), [basename(filePath)])
})

test('ledger never reports success under persistent creation denial and leaves durable state untouched', async (t) => {
  const dir = await freshDir(t)
  const filePath = join(dir, '.usage-state.json')
  const lockPath = join(dir, '.' + basename(filePath) + '.lock')
  const ledger = await UsageBudgetLedger.open({ filePath, config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }, lockTimeoutMs: 180, lockStaleMs: 60_000 })
  assert.equal((await ledger.record(usageEvent('before'))).code, 'recorded')
  const before = await readFile(filePath, 'utf8')
  let denied = 0
  const restore = faults(t, { open: (original) => async (path, ...args) => {
    if (samePath(path, lockPath)) { denied++; throw errno('EACCES', 'ledger-permanent-open') }
    return original(path, ...args)
  } })
  const started = Date.now()
  const error = await captureError(ledger.record(usageEvent('denied')))
  restore()
  within(Date.now() - started, 140, 2500, 'persistent ledger denial')
  assert.equal(error.code, 'EACCES')
  assert.match(error.message, /injected ledger-permanent-open contention/)
  assert.ok(denied >= 2, 'contention was actually retried')
  assert.equal(await readFile(filePath, 'utf8'), before)
  assert.deepEqual(await entries(dir), [basename(filePath)])
  assert.equal((await ledger.report(T0 + 100)).totals.requestCount, 1)
})

test('ledger reclaims a stale lock through transient rename/unlink contention', async (t) => {
  const dir = await freshDir(t)
  const filePath = join(dir, '.usage-state.json')
  const lockPath = join(dir, '.' + basename(filePath) + '.lock')
  const ledger = await UsageBudgetLedger.open({ filePath, config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }, lockTimeoutMs: 1500, lockStaleMs: 120 })
  await writeFile(lockPath, JSON.stringify({ pid: 999999, token: 'crashed-owner', at: Date.now() - 60_000 }), 'utf8')
  const old = new Date(Date.now() - 60_000)
  await utimes(lockPath, old, old)
  let renameFailures = 0
  let tombstoneFailures = 0
  const restore = faults(t, {
    rename: (original) => async (from, to) => {
      if (samePath(from, lockPath) && typeof to === 'string' && to.includes('.lock.stale-') && renameFailures < 2) throw errno(renameFailures++ === 0 ? 'EPERM' : 'EBUSY', 'stale-rename')
      return original(from, to)
    },
    unlink: (original) => async (path) => {
      if (typeof path === 'string' && path.includes('.lock.stale-') && tombstoneFailures < 2) throw errno(tombstoneFailures++ === 0 ? 'EPERM' : 'EACCES', 'tombstone-unlink')
      return original(path)
    },
  })
  assert.equal((await ledger.record(usageEvent('after-crash'))).code, 'recorded')
  restore()
  assert.equal(renameFailures, 2)
  assert.equal(tombstoneFailures, 2)
  assert.deepEqual(await entries(dir), [basename(filePath)])
  assert.equal((await ledger.report(T0 + 100)).totals.requestCount, 1)
})

test('ledger never deletes a foreign lock renewed at the reclaim rename boundary', async (t) => {
  const dir = await freshDir(t)
  const filePath = join(dir, '.usage-state.json')
  const lockPath = join(dir, '.' + basename(filePath) + '.lock')
  const ledger = await UsageBudgetLedger.open({ filePath, config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }, lockTimeoutMs: 140, lockStaleMs: 250 })
  const foreign = JSON.stringify({ pid: 4242, token: 'renewed-foreign-owner', at: Date.now() }) + '\n'
  await writeFile(lockPath, foreign, 'utf8')
  const old = new Date(Date.now() - 60_000)
  await utimes(lockPath, old, old)
  let renewals = 0
  const restore = faults(t, { rename: (original) => async (from, to) => {
    if (samePath(from, lockPath) && typeof to === 'string' && to.includes('.lock.stale-')) {
      renewals++
      const now = new Date()
      await utimes(lockPath, now, now)
    }
    return original(from, to)
  } })
  const started = Date.now()
  const error = await captureError(ledger.record(usageEvent('must-not-steal')))
  restore()
  within(Date.now() - started, 110, 2500, 'fresh owner preserved until timeout')
  assert.ok(error instanceof UsageBudgetLedgerError)
  assert.equal(error.code, 'lock_timeout')
  assert.equal(renewals, 1)
  assert.equal(await readFile(lockPath, 'utf8'), foreign, 'the renewed foreign lock bytes survive intact')
  assert.deepEqual(await entries(dir), [basename(lockPath), basename(filePath)].sort())
  await unlink(lockPath)
  const report = await ledger.report(T0 + 100)
  assert.equal(report.totals.requestCount, 0)
})

test('stale reclamation leaves a fresh foreign successor in place when it wins restoration', async (t) => {
  const dir = await freshDir(t)
  const lockPath = join(dir, '.lock')
  const oldContent = JSON.stringify({ token: 'stale-original' })
  const firstFresh = JSON.stringify({ token: 'fresh-moved-owner' })
  const successor = JSON.stringify({ token: 'fresh-successor' })
  await writeFile(lockPath, oldContent, 'utf8')
  const old = new Date(Date.now() - 60_000)
  await utimes(lockPath, old, old)
  let movedTombstone
  const restore = faults(t, { rename: (original) => async (from, to) => {
    if (samePath(from, lockPath) && typeof to === 'string' && to.includes('.lock.stale-')) {
      await writeFile(lockPath, firstFresh, 'utf8')
      const result = await original(from, to)
      movedTombstone = to
      await writeFile(lockPath, successor, 'utf8')
      return result
    }
    return original(from, to)
  } })
  const staleMs = 500
  const reclaimed = await reclaimStaleLockFile(lockPath, { staleMs, deadline: Date.now() + 1000 })
  restore()
  assert.equal(reclaimed, false)
  assert.equal(await readFile(lockPath, 'utf8'), successor)
  assert.ok(movedTombstone, 'rename was attempted')
  assert.equal(await readFile(movedTombstone, 'utf8'), firstFresh, 'the moved fresh holder is neither deleted nor overwritten')
})

test('insights store survives transient open/release failures and fails bounded on permanent denial', async (t) => {
  const root = await freshDir(t)
  const dir = join(root, 'insights')
  const lockPath = join(dir, '.insights.lock')
  const store = new InsightsStore({ dir, lockTimeoutMs: 1500, lockStaleMs: 60_000 })
  let opens = 0
  let unlinks = 0
  let active = true
  const restore = faults(t, {
    open: (original) => async (path, ...args) => {
      if (samePath(path, lockPath) && args[0] === 'wx' && opens < 3) throw errno(['EPERM', 'EACCES', 'EBUSY'][opens++], 'insights-open')
      return original(path, ...args)
    },
    unlink: (original) => async (path) => {
      if (active && samePath(path, lockPath) && unlinks < 2) throw errno(['EPERM', 'EBUSY'][unlinks++], 'insights-unlink')
      return original(path)
    },
  })
  const first = await store.save(insightsReport(), T0)
  assert.equal(first.revision, 1)
  assert.equal(opens, 3)
  assert.equal(unlinks, 2)
  restore()
  assert.deepEqual(await entries(dir), ['insights.json'])

  const denied = new InsightsStore({ dir: join(root, 'denied'), lockTimeoutMs: 180, lockStaleMs: 60_000 })
  const deniedLock = join(root, 'denied', '.insights.lock')
  let attempts = 0
  const restoreDenied = faults(t, { open: (original) => async (path, ...args) => {
    if (samePath(path, deniedLock)) { attempts++; throw errno('EACCES', 'insights-permanent-open') }
    return original(path, ...args)
  } })
  const started = Date.now()
  const error = await captureError(denied.save(insightsReport(), T0))
  restoreDenied()
  within(Date.now() - started, 140, 2500, 'persistent insights denial')
  assert.equal(error.code, 'EACCES')
  assert.ok(attempts >= 2)
  assert.equal(await denied.revision(), 0)
  assert.deepEqual(await entries(join(root, 'denied')), [])
})

test('trace store survives transient create/release contention and never accepts persistent denial', async (t) => {
  const root = await freshDir(t)
  const dir = join(root, 'traces')
  const lockPath = join(dir, '.trace.lock')
  const store = new TraceStore({ dir, lockTimeoutMs: 1500, lockStaleMs: 60_000 })
  let opens = 0
  let unlinks = 0
  let active = true
  const restore = faults(t, {
    open: (original) => async (path, ...args) => {
      if (samePath(path, lockPath) && args[0] === 'wx' && opens < 3) throw errno(['EPERM', 'EACCES', 'EBUSY'][opens++], 'trace-open')
      return original(path, ...args)
    },
    unlink: (original) => async (path) => {
      if (active && samePath(path, lockPath) && unlinks < 2) throw errno(['EPERM', 'EBUSY'][unlinks++], 'trace-unlink')
      return original(path)
    },
  })
  assert.equal((await store.append({ kind: 'task', at: T0, status: 'ok', teamId: 'team-x' })).seq, 1)
  assert.equal((await store.append({ kind: 'task', at: T0 + 1, status: 'ok', teamId: 'team-x' })).seq, 2)
  restore()
  assert.equal(opens, 3)
  assert.equal(unlinks, 2)
  assert.equal((await readdir(dir)).includes('.trace.lock'), false)
  assert.equal((await store.query()).records.length, 2)

  const deniedDir = join(root, 'denied-traces')
  const deniedLock = join(deniedDir, '.trace.lock')
  const denied = new TraceStore({ dir: deniedDir, lockTimeoutMs: 180, lockStaleMs: 60_000 })
  let attempts = 0
  const restoreDenied = faults(t, { open: (original) => async (path, ...args) => {
    if (samePath(path, deniedLock)) { attempts++; throw errno('EACCES', 'trace-permanent-open') }
    return original(path, ...args)
  } })
  const started = Date.now()
  const error = await captureError(denied.append({ kind: 'task', at: T0 + 2, status: 'ok', teamId: 'team-x' }))
  restoreDenied()
  within(Date.now() - started, 140, 2500, 'persistent trace denial')
  assert.equal(error.code, 'EACCES')
  assert.ok(attempts >= 2)
  assert.equal((await denied.query()).records.length, 0)
})

test('template store tolerates transient create/unlink contention, reclaims stale locks, and never removes a foreign successor', async (t) => {
  const root = await freshDir(t)
  const file = join(root, 'templates.json')
  const lockPath = file + '.lock'
  let opens = 0
  let unlinks = 0
  const restore = faults(t, {
    open: (original) => async (path, ...args) => {
      if (samePath(path, lockPath) && args[0] === 'wx' && opens < 3) throw errno(['EPERM', 'EACCES', 'EBUSY'][opens++], 'template-open')
      return original(path, ...args)
    },
    unlink: (original) => async (path) => {
      if (samePath(path, lockPath) && unlinks < 2) throw errno(['EPERM', 'EBUSY'][unlinks++], 'template-unlink')
      return original(path)
    },
  })
  const created = await createTemplate(templateInput(), { path: file })
  assert.ok(created.id)
  restore()
  assert.equal(opens, 3)
  assert.equal(unlinks, 2)
  assert.deepEqual(await entries(root), ['templates.json'])

  // Stale lock with ownership metadata: transient rename and tombstone unlink.
  const old = new Date(Date.now() - 120_000)
  await writeFile(lockPath, JSON.stringify({ pid: 999999, createdAt: old.toISOString(), token: 'crashed-template-owner' }), 'utf8')
  await utimes(lockPath, old, old)
  let renames = 0
  let tombstones = 0
  const restoreStale = faults(t, {
    rename: (original) => async (from, to) => {
      if (samePath(from, lockPath) && typeof to === 'string' && to.includes('.lock.stale-') && renames < 2) throw errno(renames++ === 0 ? 'EPERM' : 'EBUSY', 'template-stale-rename')
      return original(from, to)
    },
    unlink: (original) => async (path) => {
      if (typeof path === 'string' && path.includes('.lock.stale-') && tombstones < 2) throw errno(tombstones++ === 0 ? 'EPERM' : 'EACCES', 'template-tombstone-unlink')
      return original(path)
    },
  })
  const second = await createTemplate({ ...templateInput(), name: 'After crash' }, { path: file })
  assert.ok(second.id)
  restoreStale()
  assert.equal(renames, 2)
  assert.equal(tombstones, 2)
  assert.deepEqual(await entries(root), ['templates.json'])

  // A different owner takes the lock path while the operation is running.
  // Release must check the token and leave that fresh foreign lock alone.
  const foreign = JSON.stringify({ pid: 7777, createdAt: new Date().toISOString(), token: 'fresh-foreign-template-owner' })
  let replaced = 0
  const restoreForeign = faults(t, { readFile: (original) => async (path, ...args) => {
    if (samePath(path, lockPath) && replaced === 0) {
      replaced++
      await writeFile(lockPath, foreign, 'utf8')
    }
    return original(path, ...args)
  } })
  const third = await createTemplate({ ...templateInput(), name: 'Foreign successor' }, { path: file })
  restoreForeign()
  assert.ok(third.id)
  assert.equal(replaced, 1)
  assert.equal(await readFile(lockPath, 'utf8'), foreign)
  await unlink(lockPath)
  assert.deepEqual(await entries(root), ['templates.json'])
})

test('template store fails closed after bounded waiting when the lock can never be created', async (t) => {
  const root = await freshDir(t)
  const file = join(root, 'templates.json')
  const lockPath = file + '.lock'
  let attempts = 0
  const restore = faults(t, { open: (original) => async (path, ...args) => {
    if (samePath(path, lockPath)) { attempts++; throw errno('EPERM', 'template-permanent-open') }
    return original(path, ...args)
  } })
  const started = Date.now()
  const error = await captureError(createTemplate(templateInput(), { path: file }))
  restore()
  within(Date.now() - started, 4800, 8500, 'persistent template denial uses its 5s budget')
  assert.ok(error instanceof TeamTemplateError)
  assert.equal(error.code, 'io')
  assert.equal(error.status, 500)
  assert.match(error.message, /cannot create template store lock/)
  assert.ok(attempts >= 2)
  assert.deepEqual(await entries(root), [])
})

test('repository lock tolerates transient create and release contention', async (t) => {
  const root = await freshDir(t)
  const lockFile = join(root, 'repository.lock')
  let opens = 0
  let unlinks = 0
  let active = true
  const restore = faults(t, {
    open: (original) => async (path, ...args) => {
      if (samePath(path, lockFile) && args[0] === 'wx' && opens < 3) throw errno(['EPERM', 'EACCES', 'EBUSY'][opens++], 'repo-open')
      return original(path, ...args)
    },
    unlink: (original) => async (path) => {
      if (samePath(path, lockFile) && unlinks < 2) throw errno(['EPERM', 'EBUSY'][unlinks++], 'repo-unlink')
      return original(path)
    },
  })
  const handle = await acquireRepositoryLock(lockFile, repoPolicy())
  assert.ok(handle.token)
  assert.equal(opens, 3)
  await handle.release()
  restore()
  assert.equal(unlinks, 2)
  assert.deepEqual(await entries(root), [])
})

test('repository lock reclaims stale locks through transient rename/unlink and reports persistent denial honestly', async (t) => {
  const root = await freshDir(t)
  const lockFile = join(root, 'repository.lock')
  const oldOwner = { token: 'crashed-repository-owner', pid: 999999, hostname: 'test-host', createdAt: new Date(Date.now() - 60_000).toISOString(), purpose: 'test' }
  await writeFile(lockFile, JSON.stringify(oldOwner) + '\n', 'utf8')
  const old = new Date(Date.now() - 60_000)
  await utimes(lockFile, old, old)
  let renames = 0
  let tombstones = 0
  const restore = faults(t, {
    rename: (original) => async (from, to) => {
      if (samePath(from, lockFile) && typeof to === 'string' && to.includes('.stale-') && renames < 2) throw errno(renames++ === 0 ? 'EPERM' : 'EBUSY', 'repo-stale-rename')
      return original(from, to)
    },
    unlink: (original) => async (path) => {
      if (typeof path === 'string' && path.includes('.stale-') && tombstones < 2) throw errno(tombstones++ === 0 ? 'EPERM' : 'EACCES', 'repo-tombstone-unlink')
      return original(path)
    },
  })
  const handle = await acquireRepositoryLock(lockFile, repoPolicy({ acquireTimeoutMs: 1500, staleAfterMs: 100, heartbeatMs: 50 }))
  restore()
  assert.equal(renames, 2)
  assert.equal(tombstones, 2)
  assert.equal(JSON.parse(await readFile(lockFile, 'utf8')).token, handle.token)
  await handle.release()
  assert.deepEqual(await entries(root), [])

  // Permanent refusal to create an absent lock: bounded IO error, not success.
  const deniedFile = join(root, 'denied.lock')
  let deniedOpens = 0
  const restoreDenied = faults(t, { open: (original) => async (path, ...args) => {
    if (samePath(path, deniedFile)) { deniedOpens++; throw errno('EPERM', 'repo-permanent-open') }
    return original(path, ...args)
  } })
  const startedCreate = Date.now()
  const createError = await captureError(acquireRepositoryLock(deniedFile, repoPolicy({ acquireTimeoutMs: 160, staleAfterMs: 100, heartbeatMs: 50 })))
  restoreDenied()
  within(Date.now() - startedCreate, 130, 2000, 'persistent repository create denial')
  assert.ok(createError instanceof RepositoryLockError)
  assert.equal(createError.code, 'REPOSITORY_LOCK_IO')
  assert.match(createError.message, /Unable to create repository lock/)
  assert.equal(createError.cause?.code, 'EPERM')
  assert.ok(deniedOpens >= 2)

  // Permanent refusal to unlink on release: bounded LOCK_LOST and the on-disk lock is retained.
  const held = await acquireRepositoryLock(lockFile, repoPolicy({ acquireTimeoutMs: 500, staleAfterMs: 60_000, heartbeatMs: 50 }))
  let releaseAttempts = 0
  const restoreRelease = faults(t, { unlink: (original) => async (path) => {
    if (samePath(path, lockFile)) { releaseAttempts++; throw errno('EPERM', 'repo-permanent-unlink') }
    return original(path)
  } })
  const startedRelease = Date.now()
  const releaseError = await captureError(held.release())
  restoreRelease()
  within(Date.now() - startedRelease, 40, 2000, 'persistent repository release denial')
  assert.ok(releaseError instanceof RepositoryLockError)
  assert.equal(releaseError.code, 'REPOSITORY_LOCK_LOST')
  assert.equal(releaseError.cause?.code, 'EPERM')
  assert.ok(releaseAttempts >= 2)
  assert.equal(JSON.parse(await readFile(lockFile, 'utf8')).token, held.token)
  await unlink(lockFile)
})

test('repository lock preserves a foreign owner that renews at the stale-reclaim boundary', async (t) => {
  const root = await freshDir(t)
  const lockFile = join(root, 'repository.lock')
  const foreign = JSON.stringify({ token: 'renewed-repository-owner', pid: 424242, hostname: 'foreign-host', createdAt: new Date().toISOString(), purpose: 'foreign-live-work' }) + '\n'
  await writeFile(lockFile, foreign, 'utf8')
  const old = new Date(Date.now() - 60_000)
  await utimes(lockFile, old, old)
  let renewals = 0
  const restore = faults(t, { rename: (original) => async (from, to) => {
    if (samePath(from, lockFile) && typeof to === 'string' && to.includes('.stale-')) {
      renewals++
      const now = new Date()
      await utimes(lockFile, now, now)
    }
    return original(from, to)
  } })
  const started = Date.now()
  const error = await captureError(acquireRepositoryLock(lockFile, repoPolicy({ acquireTimeoutMs: 140, staleAfterMs: 250, heartbeatMs: 60 })))
  restore()
  within(Date.now() - started, 110, 2500, 'renewed foreign repository owner preserved until timeout')
  assert.ok(error instanceof RepositoryLockError)
  assert.equal(error.code, 'REPOSITORY_LOCK_TIMEOUT')
  assert.equal(renewals, 1)
  assert.equal(await readFile(lockFile, 'utf8'), foreign)
  assert.deepEqual(await entries(root), ['repository.lock'])
  await unlink(lockFile)
})

// A failure after wx creation but before ownership is returned must not leave
// an unreadable partial token for live peers to time out on, nor be mistaken
// for lock contention/ownership. Cleanup itself tolerates transient unlink contention.
function incompleteInitFault(t, lockPath, mode, unlinkFailures = 0) {
  const counters = { writes: 0, syncs: 0, closes: 0, unlinks: 0 }
  const restore = faults(t, {
    open: (original) => async (path, ...args) => {
      const real = await original(path, ...args)
      if (!samePath(path, lockPath)) return real
      return {
        writeFile: async (...writeArgs) => {
          counters.writes++
          if (mode === 'write') throw errno('ENOSPC', 'token-write')
          return real.writeFile(...writeArgs)
        },
        sync: async (...syncArgs) => {
          counters.syncs++
          if (mode === 'sync') throw errno('EIO', 'token-sync')
          return real.sync(...syncArgs)
        },
        close: async () => {
          counters.closes++
          if (mode === 'close') { await real.close(); throw errno('EIO', 'token-close') }
          return real.close()
        },
      }
    },
    unlink: (original) => async (path) => {
      if (samePath(path, lockPath) && counters.unlinks < unlinkFailures) throw errno(counters.unlinks++ === 0 ? 'EPERM' : 'EBUSY', 'cleanup-unlink')
      return original(path)
    },
  })
  return { restore, counters }
}

test('ledger token-write failure discards its incomplete lock despite transient unlink contention and never records', async (t) => {
  const dir = await freshDir(t)
  const filePath = join(dir, '.usage-state.json')
  const lockPath = join(dir, '.' + basename(filePath) + '.lock')
  const ledger = await UsageBudgetLedger.open({ filePath, config: { budgets: [{ scope: 'team', id: 'team-a', maxTokens: 1000 }] }, lockTimeoutMs: 1000, lockStaleMs: 60_000 })
  const initialized = incompleteInitFault(t, lockPath, 'write', 2)
  const error = await captureError(ledger.record(usageEvent('write-failed')))
  initialized.restore()
  assert.equal(error.code, 'ENOSPC')
  assert.match(error.message, /injected token-write contention/)
  assert.deepEqual({ writes: initialized.counters.writes, closes: initialized.counters.closes, unlinks: initialized.counters.unlinks }, { writes: 1, closes: 1, unlinks: 2 })
  assert.deepEqual(await entries(dir), [basename(filePath)])
  assert.equal((await ledger.record(usageEvent('write-failed'))).code, 'recorded')
  assert.equal((await ledger.report(T0 + 100)).totals.requestCount, 1)
})

test('trace sync failure removes its unpublished lock and a retry gets sequence one', async (t) => {
  const root = await freshDir(t)
  const dir = join(root, 'traces')
  const lockPath = join(dir, '.trace.lock')
  const store = new TraceStore({ dir, lockTimeoutMs: 1500, lockStaleMs: 60_000 })
  const initialized = incompleteInitFault(t, lockPath, 'sync')
  const error = await captureError(store.append({ kind: 'task', at: T0, status: 'ok', teamId: 'team-x' }))
  initialized.restore()
  assert.equal(error.code, 'EIO')
  assert.match(error.message, /injected token-sync contention/)
  assert.deepEqual({ writes: initialized.counters.writes, syncs: initialized.counters.syncs, closes: initialized.counters.closes }, { writes: 1, syncs: 1, closes: 1 })
  assert.deepEqual(await entries(dir), [])
  assert.equal((await store.append({ kind: 'task', at: T0, status: 'ok', teamId: 'team-x' })).seq, 1)
  assert.equal((await store.query()).records.length, 1)
  assert.deepEqual(await entries(dir), ['segment-000000000001.jsonl'])
})

test('insights sync failure removes its unpublished lock and cannot produce a stored revision', async (t) => {
  const root = await freshDir(t)
  const dir = join(root, 'insights')
  const lockPath = join(dir, '.insights.lock')
  const store = new InsightsStore({ dir, lockTimeoutMs: 1500, lockStaleMs: 60_000 })
  const initialized = incompleteInitFault(t, lockPath, 'sync')
  const error = await captureError(store.save(insightsReport(), T0))
  initialized.restore()
  assert.equal(error.code, 'EIO')
  assert.match(error.message, /injected token-sync contention/)
  assert.deepEqual({ writes: initialized.counters.writes, syncs: initialized.counters.syncs, closes: initialized.counters.closes }, { writes: 1, syncs: 1, closes: 1 })
  assert.deepEqual(await entries(dir), [])
  assert.equal(await store.revision(), 0)
  assert.equal((await store.save(insightsReport(), T0)).revision, 1)
})

test('template token-write failure removes its unpublished lock and a retry succeeds', async (t) => {
  const root = await freshDir(t)
  const file = join(root, 'templates.json')
  const lockPath = file + '.lock'
  const initialized = incompleteInitFault(t, lockPath, 'write', 1)
  const error = await captureError(createTemplate(templateInput(), { path: file }))
  initialized.restore()
  assert.equal(error.code, 'ENOSPC')
  assert.deepEqual({ writes: initialized.counters.writes, closes: initialized.counters.closes, unlinks: initialized.counters.unlinks }, { writes: 1, closes: 1, unlinks: 1 })
  assert.deepEqual(await entries(root), [])
  const created = await createTemplate(templateInput(), { path: file })
  assert.ok(created.id)
  assert.deepEqual(await entries(root), ['templates.json'])
})

test('repository token-write failure is not misclassified as contention and removes the incomplete lock', async (t) => {
  const root = await freshDir(t)
  const lockFile = join(root, 'repository.lock')
  const initialized = incompleteInitFault(t, lockFile, 'write')
  const error = await captureError(acquireRepositoryLock(lockFile, repoPolicy({ acquireTimeoutMs: 160, staleAfterMs: 60_000, heartbeatMs: 50 })))
  initialized.restore()
  assert.ok(error instanceof RepositoryLockError)
  assert.equal(error.code, 'REPOSITORY_LOCK_IO')
  assert.match(error.message, /Unable to initialize repository lock/)
  assert.equal(error.cause?.code, 'ENOSPC')
  assert.deepEqual({ writes: initialized.counters.writes, closes: initialized.counters.closes, unlinks: initialized.counters.unlinks }, { writes: 1, closes: 1, unlinks: 0 })
  assert.deepEqual(await entries(root), [])
  const handle = await acquireRepositoryLock(lockFile, repoPolicy({ acquireTimeoutMs: 500, staleAfterMs: 60_000, heartbeatMs: 50 }))
  assert.equal(JSON.parse(await readFile(lockFile, 'utf8')).token, handle.token)
  await handle.release()
  assert.deepEqual(await entries(root), [])
})
