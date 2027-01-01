/** Regression tests for the v0.5 durable state core and v0.4.2 migration adapter. Real child processes and real SQLite files only. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import {
  DURABLE_ANCHOR_SCHEMA, DURABLE_ANCHOR_VERSION, DURABLE_GENESIS_CHECKSUM, DURABLE_STATE_FILE,
  DurableStateError, durableAnchorPathFor, durableCanonicalJson, durableStatePathFor, openDurableStateStore,
} from '../lib/durable-state.js'
import {
  LEGACY_MIGRATIONS_NAMESPACE, LEGACY_MIGRATION_SCHEMA, LEGACY_RECOVERY_CHECKPOINT_NAMESPACE, LEGACY_RECOVERY_CHECKPOINT_SCHEMA,
  LEGACY_TEAM_STATE_NAMESPACE, LEGACY_TEAM_STATE_SCHEMA, LEGACY_V042_MIGRATION_KIND, LEGACY_V042_SOURCE_VERSION,
  migrateLegacyV042TeamState, readLegacyV042MigrationRecord, readMigratedV042RecoveryCheckpoint, readMigratedV042TeamState,
} from '../lib/durable-state-migrations.js'

const workerPath = fileURLToPath(new URL('./fixtures/durable-state-worker.mjs', import.meta.url))
const sha256 = text => createHash('sha256').update(text).digest('hex')
const hex64 = /^[0-9a-f]{64}$/

function makeTemp(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-durable-test-'))
  const stores = []
  t.after(() => {
    for (const store of stores.reverse()) { try { store.close() } catch {} }
    rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 })
  })
  return { root, track(store) { stores.push(store); return store }, open(file, options) { return this.track(openDurableStateStore(file, options)) } }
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
  child.stdin.on('error', () => {})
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
    for (;;) { const idx = stdoutBuffer.indexOf(String.fromCharCode(10)); if (idx < 0) break; const line = stdoutBuffer.slice(0, idx); stdoutBuffer = stdoutBuffer.slice(idx + 1); onLine(line) }
  })
  return {
    child, events, exited,
    get stderr() { return stderr },
    waitFor(predicate, timeoutMs = 20000) {
      const existing = events.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      return new Promise((resolveEvent, rejectEvent) => {
        const waiter = { predicate, resolve: resolveEvent, reject: rejectEvent, timer: setTimeout(() => { const idx = waiters.indexOf(waiter); if (idx >= 0) waiters.splice(idx, 1); rejectEvent(new Error('Timed out waiting for worker ' + mode + ' event; events=' + JSON.stringify(events) + ' stderr=' + stderr)) }, timeoutMs) }
        waiters.push(waiter)
      })
    },
  }
}

async function waitForFile(path, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) { if (Date.now() > deadline) throw new Error('Timed out waiting for ' + path); await delay(10) }
}

function readAnchor(file) { return JSON.parse(readFileSync(durableAnchorPathFor(file), 'utf8')) }
function assertAnchorShape(anchor, head) {
  assert.equal(anchor.schema, DURABLE_ANCHOR_SCHEMA)
  assert.equal(anchor.version, DURABLE_ANCHOR_VERSION)
  assert.equal(anchor.seq, head.seq)
  assert.equal(anchor.checksum, head.checksum)
}
function rawDb(file, fn) { const db = new DatabaseSync(file); try { return fn(db) } finally { db.close() } }
function expectCode(code) { return error => { assert.ok(error instanceof DurableStateError, 'expected DurableStateError, got ' + String(error)); assert.equal(error.code, code); return true } }

function legacyTeam(teamId, overrides = {}) {
  return { schema: 'agent-teams-team', version: 1, id: teamId, name: 'Legacy ' + teamId, captainSessionId: 'session-captain', createdAt: 1700000000000, members: [{ id: 'm1', name: 'coder', status: 'active' }], tasks: [{ id: 'task-1', subject: 'Legacy task', status: 'pending' }], taskSeq: 1, ...overrides }
}
function legacyCheckpoint(teamId, generation = 1) {
  const projection = { frontier: { seq: 3 }, members: [{ id: 'm1', status: 'active' }], mailboxLedger: [{ id: 'msg-1' }], lastConsumedHostEventCursor: 7 }
  const checkpoint = { schema: 'agent-teams-recovery-checkpoint', version: 1, teamId, generation, createdAt: 1700000000000, ...projection, projectionDigest: sha256(durableCanonicalJson(projection)) }
  const envelope = { version: 1, algorithm: 'sha256', checksum: sha256(durableCanonicalJson(checkpoint)), checkpoint }
  return { checkpoint, envelope, text: JSON.stringify(envelope, null, 2) }
}
function writeLegacy(root, teamId, teamText, checkpointText) {
  const dir = join(root, teamId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'team.json'), teamText, 'utf8')
  if (checkpointText !== undefined) writeFileSync(join(dir, 'recovery-checkpoint.json'), checkpointText, 'utf8')
  return { dir, teamPath: join(dir, 'team.json'), checkpointPath: join(dir, 'recovery-checkpoint.json') }
}

test('canonical JSON is deterministic and rejects non-JSON values', () => {
  assert.equal(durableCanonicalJson({ b: 1, a: [true, null, 'x'], nested: { z: -0, y: 2 } }), '{"a":[true,null,"x"],"b":1,"nested":{"y":2,"z":0}}')
  assert.equal(durableCanonicalJson({}), '{}')
  const sparse = []; sparse[1] = 'hole'
  class Box { constructor() { this.value = 1 } }
  const cyclic = {}; cyclic.self = cyclic
  let deep = 'leaf'; for (let i = 0; i < 66; i += 1) deep = [deep]
  for (const bad of [undefined, () => 1, Symbol('s'), 1n, NaN, Infinity, -Infinity, sparse, cyclic, new Box(), new Date(0), { a: undefined }, { a: [1, undefined] }, deep]) {
    assert.throws(() => durableCanonicalJson(bad), expectCode('DURABLE_INVALID_ARGUMENT'))
  }
})

test('open validation, genesis, CRUD, CAS, tombstones, deduplicated mutations and read-only transactions', t => {
  const env = makeTemp(t)
  for (const bad of ['', ':memory:', 'x' + String.fromCharCode(0) + 'y']) assert.throws(() => openDurableStateStore(bad), expectCode('DURABLE_INVALID_ARGUMENT'))
  for (const bad of [null, [], { unknown: true }, { busyTimeoutMs: -1 }, { busyTimeoutMs: 300001 }, { busyTimeoutMs: 1.5 }, { busyTimeoutMs: '5' }]) assert.throws(() => openDurableStateStore(join(env.root, 'options.sqlite'), bad), expectCode('DURABLE_INVALID_ARGUMENT'))
  assert.equal(durableStatePathFor(env.root, 'team-1'), resolve(env.root, 'team-1', DURABLE_STATE_FILE))
  for (const bad of ['', '../escape', 'a/b', 'a b', 'a'.repeat(129), '.hidden']) assert.throws(() => durableStatePathFor(env.root, bad), expectCode('DURABLE_INVALID_ARGUMENT'))
  assert.throws(() => durableStatePathFor('', 'team-1'), expectCode('DURABLE_INVALID_ARGUMENT'))
  assert.equal(durableAnchorPathFor('relative.sqlite'), resolve('relative.sqlite') + '.anchor.json')
  for (const bad of ['', ':memory:']) assert.throws(() => durableAnchorPathFor(bad), expectCode('DURABLE_INVALID_ARGUMENT'))

  const file = join(env.root, 'state.sqlite')
  const store = env.open(file)
  assert.equal(store.file, resolve(file))
  assert.deepEqual(store.head(), { seq: 0, checksum: DURABLE_GENESIS_CHECKSUM })
  assertAnchorShape(readAnchor(file), store.head())
  let report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.records, 0); assert.equal(report.commits, 0); assert.equal(report.head.seq, 0); assert.deepEqual(report.issues, [])

  const first = store.transact('alice', tx => {
    const a1 = tx.create('notes', 'a', { text: 'one', rank: 1 })
    assert.equal(a1.revision, 1); assert.match(a1.checksum, hex64); assert.equal(a1.value.text, 'one'); assert.ok(Object.isFrozen(a1))
    assert.deepEqual(tx.get('notes', 'a'), a1)
    const a2 = tx.put('notes', 'a', { text: 'two', rank: 2 })
    assert.equal(a2.revision, 2)
    const b1 = tx.put('notes', 'b', { tags: ['x', 'y'] })
    assert.equal(b1.revision, 1)
    const a3 = tx.compareAndSwap('notes', 'a', 2, { text: 'three', rank: 3 })
    assert.equal(a3.revision, 3)
    const c1 = tx.compareAndSwap('notes', 'c', null, { fresh: true })
    assert.equal(c1.revision, 1)
    assert.equal(tx.delete('notes', 'b'), true)
    assert.equal(tx.delete('notes', 'b'), false, 'deleting an already deleted key is a no-op')
    assert.equal(tx.delete('notes', 'absent'), false)
    assert.throws(() => tx.create('notes', 'a', { dup: true }), expectCode('DURABLE_RECORD_EXISTS'))
    assert.throws(() => tx.compareAndSwap('notes', 'a', 2, { stale: true }), expectCode('DURABLE_REVISION_CONFLICT'))
    assert.throws(() => tx.compareAndSwap('notes', 'missing', 1, { stale: true }), expectCode('DURABLE_REVISION_CONFLICT'))
    assert.throws(() => tx.delete('notes', 'a', 2), expectCode('DURABLE_REVISION_CONFLICT'))
    assert.throws(() => tx.delete('notes', 'absent', 1), expectCode('DURABLE_REVISION_CONFLICT'))
    // Several mutations of one key in one transaction collapse to the final mutation in the commit log.
    tx.put('dedup', 'k', { v: 1 }); tx.put('dedup', 'k', { v: 2 }); tx.put('dedup', 'k', { v: 3 })
    tx.put('dedup', 'gone', { v: 1 }); tx.delete('dedup', 'gone')
    return { created: a1.revision, final: a3.revision }
  }, { now: 1700000000123 })
  assert.deepEqual(first, { created: 1, final: 3 })
  assert.equal(store.head().seq, 1)
  assertAnchorShape(readAnchor(file), store.head())
  const a = store.get('notes', 'a')
  assert.equal(a.revision, 3); assert.deepEqual(a.value, { text: 'three', rank: 3 }); assert.equal(a.updatedAt, 1700000000123)
  assert.equal(store.get('notes', 'b'), undefined)
  assert.equal(store.get('dedup', 'gone'), undefined)
  assert.deepEqual(store.list('notes').map(r => r.key), ['a', 'c'])
  assert.deepEqual(store.list('notes', 'c').map(r => r.key), ['c'])
  assert.equal(store.get('dedup', 'k').revision, 3)
  const commitOne = rawDb(file, db => ({ actor: db.prepare('SELECT actor FROM durable_commits WHERE seq = 1').get().actor, mutations: JSON.parse(db.prepare('SELECT mutations FROM durable_commits WHERE seq = 1').get().mutations) }))
  assert.equal(commitOne.actor, 'alice')
  assert.deepEqual(commitOne.mutations.map(m => [m.namespace, m.key, m.operation, m.revision]), [['dedup', 'gone', 'delete', 2], ['dedup', 'k', 'put', 3], ['notes', 'a', 'put', 3], ['notes', 'b', 'delete', 2], ['notes', 'c', 'put', 1]])
  assert.equal(commitOne.mutations.find(m => m.operation === 'delete').checksum, null)

  const beforeNoop = store.head()
  const noop = store.transact('reader', tx => { assert.equal(tx.get('notes', 'a').revision, 3); tx.list('notes'); return 'read-only-result' })
  assert.equal(noop, 'read-only-result')
  assert.deepEqual(store.head(), beforeNoop)
  assert.equal(rawDb(file, db => db.prepare('SELECT COUNT(*) AS n FROM durable_commits').get().n), 1)

  store.transact('bob', tx => {
    assert.equal(tx.delete('notes', 'a', 3), true)
    assert.equal(tx.get('notes', 'a'), undefined)
    const d = tx.put('notes', 'b', { revived: true })
    assert.equal(d.revision, 3, 'put over a tombstone advances past its tombstone revision')
    const e = tx.put('notes', 'c', { revivedViaPut: true })
    assert.equal(e.revision, 2)
    tx.delete('notes', 'c')
    const c = tx.create('notes', 'c', { revivedViaCreate: true })
    assert.equal(c.revision, 4, 'create is allowed over a tombstone and never reuses a revision')
    assert.throws(() => tx.create('notes', 'b', { duplicate: true }), expectCode('DURABLE_RECORD_EXISTS'))
  })
  assert.equal(store.head().seq, 2)
  assert.equal(store.get('notes', 'a'), undefined)
  store.close(); store.close()
  const reopened = env.open(file)
  assert.equal(reopened.get('notes', 'a'), undefined)
  assert.equal(reopened.get('notes', 'b').revision, 3)
  assert.equal(reopened.get('notes', 'c').revision, 4)
  assert.equal(reopened.list('notes').length, 2)
  const next = reopened.transact('carol', tx => tx.put('notes', 'a', { after: 'reopen' }))
  assert.equal(next.revision, 5)
  reopened.transact('carol', tx => tx.put('notes', 'a', { again: true }))
  assert.equal(reopened.get('notes', 'a').revision, 6)
  report = reopened.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.commits, 4); assert.equal(report.head.seq, 4); assert.equal(report.records, 4)
  assertAnchorShape(readAnchor(file), reopened.head())
  reopened.close()
  assert.throws(() => reopened.get('notes', 'a'), expectCode('DURABLE_STORE_CLOSED'))
  assert.throws(() => reopened.transact('x', () => 1), expectCode('DURABLE_STORE_CLOSED'))
})

test('invalid arguments and handles are rejected without changing committed state', t => {
  const env = makeTemp(t)
  const store = env.open(join(env.root, 'validation.sqlite'))
  store.transact('seed', tx => tx.put('base', 'keep', { v: 1 }))
  const head = store.head()
  const txErrors = [
    tx => tx.put('', 'k', 1), tx => tx.put('bad' + String.fromCharCode(10) + 'ns', 'k', 1), tx => tx.put('n'.repeat(129), 'k', 1),
    tx => tx.put('ns', '', 1), tx => tx.put('ns', 'k'.repeat(513), 1), tx => tx.put('ns', 'bad' + String.fromCharCode(9) + 'key', 1),
    tx => tx.put('ns', 'k', undefined), tx => tx.put('ns', 'k', () => 1), tx => tx.put('ns', 'k', NaN), tx => tx.put('ns', 'k', 1n),
    tx => tx.get('', 'k'), tx => tx.get('ns', ''), tx => tx.list('ns', 'bad' + String.fromCharCode(10)), tx => tx.list('ns', 'p'.repeat(513)),
  ]
  for (const fn of txErrors) assert.throws(() => store.transact('actor', fn), expectCode('DURABLE_INVALID_ARGUMENT'))
  for (const actor of ['', 'a'.repeat(129), 'bad' + String.fromCharCode(10) + 'actor']) assert.throws(() => store.transact(actor, () => 1), expectCode('DURABLE_INVALID_ARGUMENT'))
  assert.throws(() => store.transact('actor', null), expectCode('DURABLE_INVALID_ARGUMENT'))
  for (const options of [null, [], { unknown: true }, { now: -1 }, { now: 1.5 }, { beforeCommit: true }]) assert.throws(() => store.transact('actor', () => 1, options), expectCode('DURABLE_INVALID_ARGUMENT'))
  assert.deepEqual(store.head(), head)
  assert.equal(store.get('base', 'keep').revision, 1)
  let escaped
  store.transact('outer', tx => { escaped = tx; assert.throws(() => store.transact('inner', () => 1), expectCode('DURABLE_INVALID_ARGUMENT')); return tx.get('base', 'keep').value })
  assert.throws(() => escaped.get('base', 'keep'))
  assert.throws(() => escaped.put('base', 'after', 1))
  assert.throws(() => store.checkpoint('INVALID'), expectCode('DURABLE_INVALID_ARGUMENT'))
  const healthy = store.recover()
  assert.equal(healthy.ok, true); assert.equal(healthy.checkpoint.mode, 'TRUNCATE'); assert.equal(healthy.integrity.ok, true)
  const report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.commits, 1); assert.equal(report.records, 1)
})

test('thrown callbacks, constraint failures, async returns and beforeCommit interruptions roll back all writes and leave the anchor at the prior head', t => {
  const env = makeTemp(t)
  const file = join(env.root, 'rollback.sqlite')
  const store = env.open(file)
  store.transact('seed', tx => { tx.put('base', 'keep', { v: 1 }); tx.put('base', 'removable', { keep: true }) }, { now: 100 })
  const baseline = store.transact('read', tx => ({ keep: tx.get('base', 'keep'), removable: tx.get('base', 'removable'), head: store.head(), anchor: readAnchor(file) }))
  assert.equal(baseline.head.seq, 1)
  assertAnchorShape(baseline.anchor, baseline.head)

  assert.throws(() => store.transact('thrower', tx => { tx.put('rollback', 'a', { partial: 1 }); tx.put('base', 'keep', { v: 2 }); tx.delete('base', 'removable'); throw new Error('boom after writes') }), /boom after writes/)
  assert.equal(store.get('rollback', 'a'), undefined)
  assert.deepEqual(store.get('base', 'keep'), baseline.keep)
  assert.deepEqual(store.get('base', 'removable'), baseline.removable)
  assert.deepEqual(store.head(), baseline.head)
  assertAnchorShape(readAnchor(file), baseline.head)

  assert.throws(() => store.transact('dup', tx => { tx.put('rollback', 'b', { partial: 1 }); tx.create('base', 'keep', { duplicate: true }) }), expectCode('DURABLE_RECORD_EXISTS'))
  assert.equal(store.get('rollback', 'b'), undefined)
  assert.throws(() => store.transact('cas', tx => { tx.put('rollback', 'c', { partial: 1 }); tx.compareAndSwap('base', 'keep', 99, { stale: true }) }), expectCode('DURABLE_REVISION_CONFLICT'))
  assert.equal(store.get('rollback', 'c'), undefined)
  assert.throws(() => store.transact('async', tx => { tx.put('rollback', 'd', { partial: 1 }); return Promise.resolve('late') }), expectCode('DURABLE_INVALID_ARGUMENT'))
  assert.equal(store.get('rollback', 'd'), undefined)

  let hookSawUncommitted = false
  assert.throws(() => store.transact('hook', tx => { tx.put('rollback', 'e', { partial: 1 }); tx.delete('base', 'keep'); tx.put('base', 'after-hook', { v: 1 }) }, { now: 200, beforeCommit: () => { hookSawUncommitted = store === store; throw new Error('operator interrupted before commit') } }), /operator interrupted before commit/)
  assert.equal(hookSawUncommitted, true)
  assert.equal(store.get('rollback', 'e'), undefined)
  assert.equal(store.get('base', 'after-hook'), undefined)
  assert.deepEqual(store.get('base', 'keep'), baseline.keep)
  assert.deepEqual(store.get('base', 'removable'), baseline.removable)
  assert.deepEqual(store.head(), baseline.head)
  assertAnchorShape(readAnchor(file), baseline.head)
  const report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.records, 2); assert.equal(report.commits, 1)
})

test('a real child transaction blocks another process with bounded busy errors and commits atomically when released', async t => {
  const env = makeTemp(t)
  const file = join(env.root, 'visibility.sqlite')
  const store = env.open(file, { busyTimeoutMs: 180 })
  store.transact('seed', tx => tx.put('counters', 'total', { n: 0 }))
  const ready = join(env.root, 'holder.ready')
  const release = join(env.root, 'holder.release')
  const child = spawnWorker('durable-lock-hold', [file, ready, release, '20000'])
  t.after(() => { try { child.child.kill('SIGKILL') } catch {} })
  await waitForFile(ready)
  assert.equal(readFileSync(ready, 'utf8'), String(child.child.pid))
  // The child has applied SQL writes inside its open transaction but has not committed.
  assert.equal(store.get('counters', 'total').value.n, 0)
  assert.equal(store.get('committed', 'anchor'), undefined)
  const started = Date.now()
  const busy = await (async () => { try { store.transact('parent', tx => tx.put('counters', 'total', { n: 99 })); return undefined } catch (error) { return error } })()
  const elapsed = Date.now() - started
  assert.ok(busy instanceof DurableStateError, 'parent write must be refused while child holds the SQLite write lock, got ' + String(busy))
  assert.equal(busy.code, 'DURABLE_BUSY')
  assert.ok(elapsed >= 120 && elapsed < 4000, 'busy timeout is bounded, elapsed=' + elapsed)
  assert.equal(store.get('counters', 'total').value.n, 0, 'the failed parent transaction wrote nothing')
  assert.equal(store.head().seq, 1)
  writeFileSync(release, 'commit now', 'utf8')
  const committed = await child.waitFor(e => e.event === 'committed')
  const exit = await child.exited
  assert.equal(exit.code, 0, child.stderr)
  assert.equal(committed.pid, child.child.pid)
  assert.equal(committed.head.seq, 2)
  assert.equal(store.get('counters', 'total').value.n, 1)
  assert.equal(store.get('counters', 'total').updatedAt, store.get('committed', 'anchor').updatedAt)
  assert.deepEqual(store.get('committed', 'anchor').value, { writer: 'held-uncommitted-child' })
  assert.deepEqual(store.head(), committed.head)
  assertAnchorShape(readAnchor(file), committed.head)
  store.transact('parent', tx => tx.put('counters', 'total', { n: 2 }))
  assert.equal(store.get('counters', 'total').value.n, 2)
  assert.equal(store.integrityCheck().ok, true)
})

test('SIGKILL during an uncommitted child transaction leaves no records, no commit row and no partial read or anchor advance', async t => {
  const env = makeTemp(t)
  const file = join(env.root, 'crash-uncommitted.sqlite')
  const seed = env.open(file)
  seed.transact('seed', tx => { tx.put('settings', 'theme', { name: 'dark' }); tx.put('committed', 'anchor', { writer: 'original' }); tx.put('committed', 'keep', { version: 'original' }) })
  const baseline = { head: seed.head(), anchor: readAnchor(file), records: seed.integrityCheck().records }
  seed.close()
  const ready = join(env.root, 'crasher.ready')
  const child = spawnWorker('durable-crash-uncommitted', [file, ready, '20000'])
  t.after(() => { try { child.child.kill('SIGKILL') } catch {} })
  await waitForFile(ready)
  assert.equal(child.events.some(e => e.event === 'unexpected-commit'), false)
  child.child.kill('SIGKILL')
  const exit = await child.exited
  assert.ok(exit.code !== 0 || exit.signal !== null, 'child died abruptly: ' + JSON.stringify(exit))
  const recovered = env.open(file)
  assert.equal(recovered.get('crash', 'first'), undefined)
  assert.equal(recovered.get('crash', 'second'), undefined)
  assert.deepEqual(recovered.get('settings', 'theme').value, { name: 'dark' })
  assert.deepEqual(recovered.get('committed', 'anchor').value, { writer: 'original' })
  assert.deepEqual(recovered.get('committed', 'keep').value, { version: 'original' })
  assert.deepEqual(recovered.head(), baseline.head)
  assertAnchorShape(readAnchor(file), baseline.head)
  const report = recovered.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.records, baseline.records); assert.equal(report.commits, 1)
})

test('an acknowledged commit in a child survives SIGKILL with the connection open; the parent reads it from WAL and the anchor witnesses recovery', async t => {
  const env = makeTemp(t)
  const file = join(env.root, 'commit-hold.sqlite')
  const child = spawnWorker('durable-commit-hold', [file, 'holder', '4'])
  t.after(() => { try { child.child.kill('SIGKILL') } catch {} })
  const committed = await child.waitFor(e => e.event === 'committed')
  assert.equal(committed.id, 'holder'); assert.equal(committed.revision, 1); assert.equal(committed.head.seq, 1)
  const parent = env.open(file)
  assert.deepEqual(parent.head(), committed.head)
  assert.equal(parent.get('commit-hold', 'holder/anchor').checksum, committed.checksum)
  assert.equal(parent.list('commit-hold').length, 5)
  assert.equal(parent.list('commit-hold', 'holder/').length, 5)
  assertAnchorShape(readAnchor(file), committed.head)
  child.child.kill('SIGKILL')
  const exit = await child.exited
  assert.ok(exit.code !== 0 || exit.signal !== null)
  parent.close()
  const survivor = env.open(file)
  assert.deepEqual(survivor.head(), committed.head)
  assert.equal(survivor.get('commit-hold', 'holder/anchor').revision, 1)
  assert.equal(survivor.list('commit-hold').length, 5)
  const recovery = survivor.recover()
  assert.equal(recovery.ok, true); assert.equal(recovery.integrity.ok, true); assert.equal(recovery.integrity.records, 5); assert.equal(recovery.integrity.commits, 1)
  assert.deepEqual(recovery.integrity.head, committed.head)
})

test('WAL tail damage and committed-frame damage are distinguished by the anchor; stale ancestors catch up only on the same commit chain', async t => {
  const env = makeTemp(t)
  const sourceDir = join(env.root, 'source'); mkdirSync(sourceDir)
  const sourceFile = join(sourceDir, 'state.sqlite')
  const source = env.open(sourceFile)
  const payloads = [400, 410, 420]
  let anchorSeq2
  let anchorSeq3
  for (let i = 0; i < 3; i += 1) {
    const record = source.transact('seed', tx => tx.put('records', 'k' + i, { i, payload: 'x'.repeat(payloads[i]) }))
    assert.equal(record.revision, 1)
    assert.equal(source.head().seq, i + 1)
    if (i === 1) anchorSeq2 = readFileSync(durableAnchorPathFor(sourceFile), 'utf8')
    if (i === 2) anchorSeq3 = readFileSync(durableAnchorPathFor(sourceFile), 'utf8')
  }
  assertAnchorShape(JSON.parse(anchorSeq2), { seq: 2, checksum: JSON.parse(anchorSeq2).checksum })
  assertAnchorShape(JSON.parse(anchorSeq3), source.head())
  assert.ok(existsSync(sourceFile + '-wal'), 'WAL exists while the source connection is open')
  const snapshot = (name, anchorText) => {
    const dir = join(env.root, name); mkdirSync(dir)
    const target = join(dir, 'state.sqlite')
    copyFileSync(sourceFile, target)
    copyFileSync(sourceFile + '-wal', target + '-wal')
    writeFileSync(durableAnchorPathFor(target), anchorText, 'utf8')
    return { dir, file: target, wal: target + '-wal' }
  }

  // 1. Garbage appended after the last committed frame: valid committed records and matching anchor survive.
  const garbage = snapshot('garbage-tail', anchorSeq3)
  appendFileSync(garbage.wal, Buffer.from('torn tail garbage not a frame'))
  const g = env.open(garbage.file)
  assert.equal(g.integrityCheck().ok, true)
  assert.equal(g.get('records', 'k2').value.i, 2)
  assert.equal(g.integrityCheck().records, 3); assert.equal(g.integrityCheck().commits, 3); assert.equal(g.head().seq, 3)
  const gRecovery = g.recover()
  assert.equal(gRecovery.ok, true); assert.equal(gRecovery.integrity.ok, true); assert.equal(gRecovery.checkpoint.mode, 'TRUNCATE')
  assert.equal(g.list('records').length, 3)
  g.close()

  // 2. A torn trailing frame the operating system never acknowledged: the anchor is still at seq 2, the WAL recovers a clean seq 2 prefix.
  const torn = snapshot('torn-tail', anchorSeq2)
  const tornWal = readFileSync(torn.wal)
  truncateSync(torn.wal, tornWal.length - 100)
  const tr = env.open(torn.file)
  const trIntegrity = tr.integrityCheck()
  assert.equal(trIntegrity.ok, true, JSON.stringify(trIntegrity.issues))
  assert.equal(trIntegrity.records, 2); assert.equal(trIntegrity.commits, 2); assert.equal(tr.head().seq, 2)
  assert.equal(tr.head().checksum, JSON.parse(anchorSeq2).checksum)
  assert.deepEqual(tr.list('records').map(r => r.key), ['k0', 'k1'])
  assert.equal(tr.get('records', 'k2'), undefined)
  const trRecovery = tr.recover()
  assert.equal(trRecovery.ok, true)
  assert.equal(tr.integrityCheck().ok, true)
  tr.close()

  // 3. A mangled committed frame in the middle of the WAL makes SQLite recover an older prefix. The anchor still records seq 3, so this must fail closed and never repair.
  const badFrame = snapshot('corrupt-frame', anchorSeq3)
  const badWal = Buffer.from(readFileSync(badFrame.wal))
  assert.ok(badWal.length >= 32 + 9 * (24 + 4096))
  const pageSize = badWal.readUInt32BE(8) === 1 ? 65536 : badWal.readUInt32BE(8)
  const frameSize = 24 + pageSize
  const frameIndex = 8
  const checksumOffset = 32 + frameIndex * frameSize + 16
  badWal.writeUInt32BE((badWal.readUInt32BE(checksumOffset) ^ 0xffffffff) >>> 0, checksumOffset)
  writeFileSync(badFrame.wal, badWal)
  const bad = env.open(badFrame.file)
  const badReport = bad.integrityCheck()
  assert.equal(badReport.ok, false)
  assert.ok(badReport.issues.some(issue => issue.code === 'anchor_ahead'), JSON.stringify(badReport.issues))
  assert.ok(badReport.commits < 3, 'SQLite really recovered an older prefix: ' + JSON.stringify(badReport.head))
  for (const call of [() => bad.get('records', 'k0'), () => bad.list('records'), () => bad.head(), () => bad.transact('writer', tx => tx.put('records', 'new', { n: 1 }))]) {
    assert.throws(call, error => error instanceof DurableStateError && error.code === 'DURABLE_CORRUPT' && error.message.includes('anchor_ahead'))
  }
  assert.equal(readFileSync(durableAnchorPathFor(badFrame.file), 'utf8'), anchorSeq3, 'failed checks must not overwrite the witness')
  const badRecovery = bad.recover()
  assert.equal(badRecovery.ok, false); assert.equal(badRecovery.integrity.ok, false); assert.equal(badRecovery.checkpoint, undefined)
  assert.equal(readFileSync(durableAnchorPathFor(badFrame.file), 'utf8'), anchorSeq3)
  bad.close()

  // 4. Intact DB and WAL ahead of an older ancestor anchor: honest crash after COMMIT before anchor rename. Ancestor checksum is verified and the anchor catches up.
  const stale = snapshot('stale-ancestor', anchorSeq2)
  const st = env.open(stale.file)
  assert.equal(st.integrityCheck().ok, true)
  assert.deepEqual(st.head(), { seq: JSON.parse(anchorSeq3).seq, checksum: JSON.parse(anchorSeq3).checksum })
  assertAnchorShape(readAnchor(stale.file), JSON.parse(anchorSeq3))
  assert.equal(st.get('records', 'k2').value.i, 2)
  st.close()

  // 5. Same sequence, different checksum: fail closed and preserve the suspect anchor bytes.
  const mismatchText = JSON.stringify({ ...JSON.parse(anchorSeq3), checksum: 'f'.repeat(64) })
  const mismatch = snapshot('anchor-mismatch', mismatchText)
  const mm = env.open(mismatch.file)
  const mmReport = mm.integrityCheck()
  assert.equal(mmReport.ok, false); assert.ok(mmReport.issues.some(issue => issue.code === 'anchor_mismatch'))
  assert.throws(() => mm.get('records', 'k0'), expectCode('DURABLE_CORRUPT'))
  assert.equal(mm.recover().ok, false)
  assert.equal(readFileSync(durableAnchorPathFor(mismatch.file), 'utf8'), mismatchText)
  mm.close()

  // 6. Torn anchor JSON is not trusted or overwritten.
  const corruptText = '{"schema":"agent-teams-durable-anchor","seq":'
  const corrupt = snapshot('anchor-corrupt', corruptText)
  const cr = env.open(corrupt.file)
  const crReport = cr.integrityCheck()
  assert.equal(crReport.ok, false); assert.ok(crReport.issues.some(issue => issue.code === 'anchor_corrupt'))
  assert.throws(() => cr.transact('writer', tx => tx.put('x', 'y', 1)), expectCode('DURABLE_CORRUPT'))
  assert.equal(cr.recover().ok, false)
  assert.equal(readFileSync(durableAnchorPathFor(corrupt.file), 'utf8'), corruptText)
  cr.close()
  source.close()
})

test('raw record and commit-chain corruption is reported without repair; malformed head and unsupported schema fail on open', t => {
  const env = makeTemp(t)
  // Record value tamper with the original checksum retained.
  const recordFile = join(env.root, 'record-tamper.sqlite')
  const rs = env.open(recordFile)
  rs.transact('seed', tx => { tx.put('data', 'a', { amount: 10 }); tx.put('data', 'b', { amount: 20 }) })
  rs.close()
  rawDb(recordFile, db => db.prepare('UPDATE durable_records SET value = ? WHERE namespace = ? AND record_key = ?').run(JSON.stringify({ amount: 999 }), 'data', 'a'))
  const r = env.open(recordFile)
  const rReport = r.integrityCheck()
  assert.equal(rReport.ok, false)
  assert.deepEqual(rReport.issues.filter(i => i.code === 'record_checksum_mismatch').map(i => [i.namespace, i.key]), [['data', 'a']])
  assert.throws(() => r.get('data', 'a'), expectCode('DURABLE_CHECKSUM_MISMATCH'))
  assert.throws(() => r.list('data'), expectCode('DURABLE_CHECKSUM_MISMATCH'))
  assert.equal(r.get('data', 'b').value.amount, 20)
  const rRecovery = r.recover()
  assert.equal(rRecovery.ok, false); assert.equal(rRecovery.checkpoint, undefined)
  assert.equal(rawDb(recordFile, db => JSON.parse(db.prepare('SELECT value FROM durable_records WHERE namespace = ? AND record_key = ?').get('data', 'a').value).amount), 999, 'integrity/recover never silently repairs data')
  assert.equal(r.integrityCheck().ok, false)
  r.close()

  // Commit metadata tamper is detected by the commit checksum and/or the following prev link.
  const commitFile = join(env.root, 'commit-tamper.sqlite')
  const cs = env.open(commitFile)
  cs.transact('seed', tx => tx.put('data', 'one', { v: 1 }))
  cs.transact('seed', tx => tx.put('data', 'two', { v: 2 }))
  cs.close()
  rawDb(commitFile, db => db.prepare('UPDATE durable_commits SET actor = ? WHERE seq = 1').run('mallory'))
  const c = env.open(commitFile)
  let cReport = c.integrityCheck()
  assert.equal(cReport.ok, false); assert.ok(cReport.issues.some(i => i.code === 'commit_checksum_mismatch' && i.seq === 1))
  c.close()
  rawDb(commitFile, db => { db.prepare('UPDATE durable_commits SET checksum = ? WHERE seq = 1').run('a'.repeat(64)) })
  const c2 = env.open(commitFile)
  cReport = c2.integrityCheck()
  assert.equal(cReport.ok, false)
  assert.ok(cReport.issues.some(i => i.code === 'commit_checksum_mismatch' && i.seq === 1))
  assert.ok(cReport.issues.some(i => i.code === 'commit_chain_break' && i.seq === 2))
  c2.close()

  // Broken declared head is rejected at open.
  const headFile = join(env.root, 'head-tamper.sqlite')
  const hs = env.open(headFile); hs.transact('seed', tx => tx.put('data', 'a', { v: 1 })); hs.close()
  rawDb(headFile, db => db.prepare("UPDATE durable_meta SET value = ? WHERE key = 'commit_head'").run('{broken'))
  assert.throws(() => openDurableStateStore(headFile), expectCode('DURABLE_CORRUPT'))

  // Future schema version is refused without migration or destruction.
  const futureFile = join(env.root, 'future-schema.sqlite')
  const fs = env.open(futureFile); fs.transact('seed', tx => tx.put('data', 'a', { v: 1 })); fs.close()
  rawDb(futureFile, db => { db.exec('PRAGMA user_version = 99') })
  assert.throws(() => openDurableStateStore(futureFile), expectCode('DURABLE_SCHEMA_UNSUPPORTED'))
  assert.equal(rawDb(futureFile, db => db.prepare('PRAGMA user_version').get().user_version), 99)
})

test('three independent writer processes serialize increments and commits without lost updates, and reopen has intact chain and current anchor', async t => {
  const env = makeTemp(t)
  const file = join(env.root, 'concurrent.sqlite')
  env.open(file).close()
  const iterations = 20
  const ids = ['a', 'b', 'c']
  const workers = ids.map(id => spawnWorker('durable-writer', [file, id, String(iterations)]))
  t.after(() => { for (const worker of workers) { try { worker.child.kill('SIGKILL') } catch {} } })
  const done = await Promise.all(workers.map(worker => worker.waitFor(e => e.event === 'done', 60000)))
  for (const worker of workers) { const exit = await worker.exited; assert.equal(exit.code, 0, worker.stderr) }
  const total = ids.length * iterations
  assert.deepEqual(done.map(e => e.id).sort(), ids)
  assert.deepEqual(done.map(e => e.iterations), [iterations, iterations, iterations])
  assert.deepEqual(done.flatMap(e => workerEvents(workers, e.id)).filter(e => e.event !== 'done'), [])
  const store = env.open(file)
  const counter = store.get('counters', 'total')
  assert.equal(counter.value.n, total, 'every serialized increment is present exactly once')
  const writers = store.list('writers')
  assert.equal(writers.length, total)
  assert.deepEqual(writers.map(r => r.value.observed).sort((x, y) => x - y), Array.from({ length: total }, (_, i) => i + 1))
  for (const id of ids) assert.equal(store.list('writers', id + '/').length, iterations)
  const report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.commits, total); assert.equal(report.records, total + 1); assert.equal(report.head.seq, total)
  assert.equal(new Set(done.map(e => e.head.checksum)).size, ids.length)
  for (const event of done) assert.ok(Number.isSafeInteger(event.head.seq) && event.head.seq >= ids.length && event.head.seq <= total)
  assertAnchorShape(readAnchor(file), store.head())
})
function workerEvents(workers, id) { return workers.find(w => w.events.some(e => e.event === 'done' && e.id === id)).events.filter(e => e.event !== 'done' || e.id === id) }

test('v0.4.2 migration imports team.json and a valid recovery checkpoint atomically and idempotently, leaves legacy bytes untouched, and rejects changed sources', t => {
  const env = makeTemp(t)
  const stateRoot = join(env.root, 'state')
  const teamId = 'legacy-team'
  const teamText = JSON.stringify(legacyTeam(teamId), null, 2) + String.fromCharCode(10)
  const cp = legacyCheckpoint(teamId, 2)
  const legacy = writeLegacy(stateRoot, teamId, teamText, cp.text)
  const store = env.open(durableStatePathFor(stateRoot, teamId))
  const options = { stateRoot, teamId, now: 1700000001000, actor: 'migration-test' }
  const first = migrateLegacyV042TeamState(store, options)
  assert.equal(first.status, 'migrated'); assert.equal(first.teamId, teamId); assert.equal(first.migrationId, 'v0.4.2-json-state:' + teamId)
  assert.equal(first.teamSha256, sha256(teamText)); assert.match(first.sourceDigest, hex64); assert.equal(first.importedAt, 1700000001000)
  assert.equal(first.checkpoint.status, 'migrated'); assert.equal(first.checkpoint.generation, 2); assert.equal(first.checkpoint.sourceSha256, sha256(cp.text))
  assert.equal(store.head().seq, 1)
  const record = readMigratedV042TeamState(store, teamId)
  assert.equal(record.schema, LEGACY_TEAM_STATE_SCHEMA); assert.equal(record.version, 1); assert.equal(record.sourceVersion, LEGACY_V042_SOURCE_VERSION); assert.equal(record.sourceFile, 'team.json'); assert.equal(record.sourceSha256, sha256(teamText)); assert.equal(record.importedAt, options.now)
  assert.deepEqual(record.data, JSON.parse(teamText))
  const checkpointRecord = readMigratedV042RecoveryCheckpoint(store, teamId)
  assert.equal(checkpointRecord.schema, LEGACY_RECOVERY_CHECKPOINT_SCHEMA); assert.equal(checkpointRecord.sourceFile, 'recovery-checkpoint.json'); assert.equal(checkpointRecord.sourceSha256, sha256(cp.text)); assert.equal(checkpointRecord.generation, 2); assert.deepEqual(checkpointRecord.envelope, cp.envelope)
  const ledger = readLegacyV042MigrationRecord(store, teamId)
  assert.equal(ledger.schema, LEGACY_MIGRATION_SCHEMA); assert.equal(ledger.version, 1); assert.equal(ledger.kind, LEGACY_V042_MIGRATION_KIND); assert.equal(ledger.migrationId, first.migrationId); assert.equal(ledger.sourceDigest, first.sourceDigest); assert.equal(ledger.appliedAt, options.now); assert.deepEqual(ledger.checkpoint, first.checkpoint)
  assert.equal(record.importedAt, options.now)
  assert.deepEqual(store.list(LEGACY_TEAM_STATE_NAMESPACE).map(r => r.key), [teamId])
  assert.deepEqual(store.list(LEGACY_RECOVERY_CHECKPOINT_NAMESPACE).map(r => r.key), [teamId])
  assert.deepEqual(store.list(LEGACY_MIGRATIONS_NAMESPACE).map(r => r.key), [first.migrationId])
  const report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.records, 3); assert.equal(report.commits, 1)
  assert.equal(readFileSync(legacy.teamPath, 'utf8'), teamText)
  assert.equal(readFileSync(legacy.checkpointPath, 'utf8'), cp.text)

  const again = migrateLegacyV042TeamState(store, { ...options, now: 1700000009000 })
  assert.equal(again.status, 'already_migrated'); assert.equal(again.importedAt, options.now); assert.equal(again.sourceDigest, first.sourceDigest); assert.equal(store.head().seq, 1)
  store.close()
  const reopened = env.open(durableStatePathFor(stateRoot, teamId))
  const third = migrateLegacyV042TeamState(reopened, { ...options, now: 1700000010000 })
  assert.equal(third.status, 'already_migrated'); assert.equal(reopened.head().seq, 1); assert.equal(reopened.integrityCheck().records, 3)

  // Changed legacy bytes can never silently overwrite already-migrated durable state.
  const changedTeam = teamText.replace('Legacy legacy-team', 'Edited after migration')
  writeFileSync(legacy.teamPath, changedTeam, 'utf8')
  const conflictTeam = migrateLegacyV042TeamState(reopened, { ...options, now: 1700000011000 })
  assert.equal(conflictTeam.status, 'conflict'); assert.notEqual(conflictTeam.sourceDigest, first.sourceDigest); assert.equal(conflictTeam.previousSourceDigest, first.sourceDigest)
  assert.match(conflictTeam.reason, /differ/i)
  assert.equal(reopened.get(LEGACY_TEAM_STATE_NAMESPACE, teamId).value.sourceSha256, sha256(teamText))
  writeFileSync(legacy.teamPath, teamText, 'utf8')
  const changedCp = legacyCheckpoint(teamId, 3)
  writeFileSync(legacy.checkpointPath, changedCp.text, 'utf8')
  const conflictCheckpoint = migrateLegacyV042TeamState(reopened, { ...options, now: 1700000012000 })
  assert.equal(conflictCheckpoint.status, 'conflict'); assert.equal(conflictCheckpoint.checkpoint.status, 'migrated'); assert.match(conflictCheckpoint.reason, /differ/i)
  assert.equal(reopened.get(LEGACY_TEAM_STATE_NAMESPACE, teamId).value.sourceSha256, sha256(teamText))
  assert.equal(reopened.get(LEGACY_RECOVERY_CHECKPOINT_NAMESPACE, teamId).value.generation, 2)
  assert.equal(reopened.head().seq, 1)
  assert.equal(readFileSync(legacy.teamPath, 'utf8'), teamText)
  assert.equal(readFileSync(legacy.checkpointPath, 'utf8'), changedCp.text)
  assert.equal(reopened.integrityCheck().ok, true)
})

test('migration handles an absent or invalid recovery checkpoint honestly while importing the authoritative team state', t => {
  const env = makeTemp(t)
  const stateRoot = join(env.root, 'state-absent')
  const teamId = 'no-checkpoint'
  const teamText = JSON.stringify(legacyTeam(teamId))
  writeLegacy(stateRoot, teamId, teamText)
  const store = env.open(durableStatePathFor(stateRoot, teamId))
  const result = migrateLegacyV042TeamState(store, { stateRoot, teamId, now: 1700000001000 })
  assert.equal(result.status, 'migrated'); assert.deepEqual(result.checkpoint, { status: 'absent' }); assert.equal(result.importedAt, 1700000001000)
  assert.equal(readMigratedV042RecoveryCheckpoint(store, teamId), undefined)
  assert.equal(readMigratedV042TeamState(store, teamId).sourceSha256, sha256(teamText))
  const report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.records, 2); assert.equal(report.commits, 1)
  store.close()

  const root2 = join(env.root, 'state-invalid-cp')
  const team2 = 'torn-checkpoint'
  const teamText2 = JSON.stringify(legacyTeam(team2))
  const cp2 = legacyCheckpoint(team2)
  // Valid JSON but a broken projection digest: non-authoritative and must not be imported as valid.
  const tampered = JSON.parse(cp2.text); tampered.checkpoint.projectionDigest = '0'.repeat(64); tampered.checksum = sha256(durableCanonicalJson(tampered.checkpoint))
  const cpText2 = JSON.stringify(tampered)
  const legacy2 = writeLegacy(root2, team2, teamText2, cpText2)
  const store2 = env.open(durableStatePathFor(root2, team2))
  const result2 = migrateLegacyV042TeamState(store2, { stateRoot: root2, teamId: team2, now: 1700000002000 })
  assert.equal(result2.status, 'migrated'); assert.equal(result2.checkpoint.status, 'skipped_invalid'); assert.equal(result2.checkpoint.sourceSha256, sha256(cpText2)); assert.ok(result2.checkpoint.reason.length > 0); assert.equal(result2.checkpoint.generation, undefined)
  assert.equal(readMigratedV042RecoveryCheckpoint(store2, team2), undefined)
  assert.equal(readMigratedV042TeamState(store2, team2).sourceSha256, sha256(teamText2))
  assert.equal(readFileSync(legacy2.checkpointPath, 'utf8'), cpText2)
  assert.equal(store2.integrityCheck().records, 2)
})

test('torn or missing legacy team state fails closed before any write; beforeCommit interruption and a real killed migration child roll back completely and can be retried', async t => {
  const env = makeTemp(t)
  const missingRoot = join(env.root, 'missing')
  mkdirSync(missingRoot, { recursive: true })
  const missingStore = env.open(join(missingRoot, 'missing.sqlite'))
  assert.throws(() => migrateLegacyV042TeamState(missingStore, { stateRoot: missingRoot, teamId: 'team-missing' }), expectCode('DURABLE_MIGRATION_SOURCE_MISSING'))
  assert.equal(missingStore.head().seq, 0); assert.equal(missingStore.integrityCheck().records, 0)

  const badRoot = join(env.root, 'bad-team')
  const badId = 'broken-team'
  const broken = '{"schema":"agent-teams-team","id":"broken-team","members":['
  writeLegacy(badRoot, badId, broken)
  const badStore = env.open(durableStatePathFor(badRoot, badId))
  assert.throws(() => migrateLegacyV042TeamState(badStore, { stateRoot: badRoot, teamId: badId }), expectCode('DURABLE_MIGRATION_SOURCE_INVALID'))
  assert.equal(badStore.head().seq, 0); assert.equal(badStore.integrityCheck().records, 0)
  assert.equal(readMigratedV042TeamState(badStore, badId), undefined)
  assert.equal(readFileSync(join(badRoot, badId, 'team.json'), 'utf8'), broken)

  const mismatchRoot = join(env.root, 'mismatch-team')
  writeLegacy(mismatchRoot, 'expected-team', JSON.stringify(legacyTeam('some-other-team')))
  const mismatchStore = env.open(durableStatePathFor(mismatchRoot, 'expected-team'))
  assert.throws(() => migrateLegacyV042TeamState(mismatchStore, { stateRoot: mismatchRoot, teamId: 'expected-team' }), expectCode('DURABLE_MIGRATION_SOURCE_INVALID'))
  assert.equal(mismatchStore.head().seq, 0); assert.equal(mismatchStore.integrityCheck().records, 0)

  const root = join(env.root, 'interrupted')
  const teamId = 'interrupted-team'
  const teamText = JSON.stringify(legacyTeam(teamId))
  const cp = legacyCheckpoint(teamId)
  const legacy = writeLegacy(root, teamId, teamText, cp.text)
  const file = durableStatePathFor(root, teamId)
  const store = env.open(file)
  assert.throws(() => migrateLegacyV042TeamState(store, { stateRoot: root, teamId, now: 1700000001000, actor: 'interruption-test', beforeCommit: () => { throw new Error('simulated interruption before commit') } }), /simulated interruption before commit/)
  assert.equal(store.head().seq, 0); assert.equal(readLegacyV042MigrationRecord(store, teamId), undefined); assert.equal(readMigratedV042TeamState(store, teamId), undefined)
  assert.equal(store.integrityCheck().records, 0); assert.equal(store.integrityCheck().commits, 0); assert.equal(readAnchor(file).seq, 0)
  const retried = migrateLegacyV042TeamState(store, { stateRoot: root, teamId, now: 1700000002000 })
  assert.equal(retried.status, 'migrated'); assert.equal(store.integrityCheck().records, 3); assert.equal(store.head().seq, 1)
  store.close()

  // Real child process dies inside beforeCommit while holding the SQLite write lock: no partial migration survives.
  const killRoot = join(env.root, 'killed')
  const killId = 'killed-team'
  const killTeam = JSON.stringify(legacyTeam(killId))
  const killCp = legacyCheckpoint(killId)
  const killLegacy = writeLegacy(killRoot, killId, killTeam, killCp.text)
  const killFile = durableStatePathFor(killRoot, killId)
  const ready = join(env.root, 'migration.ready')
  const doomed = spawnWorker('durable-migrate', [killFile, killRoot, killId, ready, '20000'])
  t.after(() => { try { doomed.child.kill('SIGKILL') } catch {} })
  await waitForFile(ready)
  assert.equal(readFileSync(ready, 'utf8'), String(doomed.child.pid))
  doomed.child.kill('SIGKILL')
  const killExit = await doomed.exited
  assert.ok(killExit.code !== 0 || killExit.signal !== null)
  const afterKill = env.open(killFile)
  assert.equal(afterKill.head().seq, 0); assert.equal(readLegacyV042MigrationRecord(afterKill, killId), undefined)
  const killReport = afterKill.integrityCheck()
  assert.equal(killReport.ok, true); assert.equal(killReport.records, 0); assert.equal(killReport.commits, 0); assert.equal(readAnchor(killFile).seq, 0)
  afterKill.close()
  const rerun = spawnWorker('durable-migrate', [killFile, killRoot, killId, '-', '0'])
  t.after(() => { try { rerun.child.kill('SIGKILL') } catch {} })
  const migrated = await rerun.waitFor(e => e.event === 'migrated')
  const rerunExit = await rerun.exited
  assert.equal(rerunExit.code, 0, rerun.stderr)
  assert.equal(migrated.result.status, 'migrated'); assert.equal(migrated.head.seq, 1)
  const afterRetry = env.open(killFile)
  assert.equal(afterRetry.get(LEGACY_MIGRATIONS_NAMESPACE, 'v0.4.2-json-state:' + killId).value.kind, LEGACY_V042_MIGRATION_KIND)
  assert.equal(afterRetry.integrityCheck().records, 3); assert.equal(afterRetry.integrityCheck().ok, true)
  assert.equal(readFileSync(killLegacy.teamPath, 'utf8'), killTeam); assert.equal(readFileSync(killLegacy.checkpointPath, 'utf8'), killCp.text)
})

test('two real migration processes race on one store: one commits, the other observes already_migrated, and the durable state is written once', async t => {
  const env = makeTemp(t)
  const root = join(env.root, 'race')
  const teamId = 'race-team'
  const teamText = JSON.stringify(legacyTeam(teamId))
  const cp = legacyCheckpoint(teamId)
  const legacy = writeLegacy(root, teamId, teamText, cp.text)
  const file = durableStatePathFor(root, teamId)
  const workers = [spawnWorker('durable-migrate', [file, root, teamId, '-', '0']), spawnWorker('durable-migrate', [file, root, teamId, '-', '0'])]
  t.after(() => { for (const worker of workers) { try { worker.child.kill('SIGKILL') } catch {} } })
  const migratedEvents = await Promise.all(workers.map(worker => worker.waitFor(e => e.event === 'migrated', 30000)))
  for (const worker of workers) { const exit = await worker.exited; assert.equal(exit.code, 0, worker.stderr) }
  const statuses = migratedEvents.map(e => e.result.status).sort()
  assert.deepEqual(statuses, ['already_migrated', 'migrated'], JSON.stringify(migratedEvents.map(e => e.result)))
  assert.equal(migratedEvents[0].result.sourceDigest, migratedEvents[1].result.sourceDigest)
  assert.equal(migratedEvents[0].head.seq, 1); assert.equal(migratedEvents[1].head.seq, 1)
  assert.equal(migratedEvents[0].result.importedAt, 1700000000000)
  assert.equal(migratedEvents.find(e => e.result.status === 'already_migrated').result.importedAt, 1700000000000)
  const store = env.open(file)
  const report = store.integrityCheck()
  assert.equal(report.ok, true); assert.equal(report.records, 3); assert.equal(report.commits, 1); assert.equal(report.head.seq, 1)
  assert.equal(readFileSync(legacy.teamPath, 'utf8'), teamText); assert.equal(readFileSync(legacy.checkpointPath, 'utf8'), cp.text)
})
