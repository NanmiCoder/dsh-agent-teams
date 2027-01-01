/**
 * Child-process fixture for durable-state and OS-lock tests. Every mode runs
 * in its own real OS process spawned by the regression tests; nothing here is
 * imported in-process. Output is one JSON object per stdout line.
 */
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { acquireOsLock } from '../../lib/os-lock.js'
import { openDurableStateStore } from '../../lib/durable-state.js'
import { migrateLegacyV042TeamState } from '../../lib/durable-state-migrations.js'

const mode = process.argv[2]
const args = process.argv.slice(3)
function send(event) { process.stdout.write(JSON.stringify(event) + '\n') }
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }
function errorEvent(error, started) { return { event: 'error', name: error?.name ?? 'Error', code: error?.code ?? null, message: error?.message ?? String(error), holderPid: error?.holder?.pid ?? null, holderToken: error?.holder?.token ?? null, elapsedMs: Date.now() - started } }

async function osMode() {
  const started = Date.now()
  const lockPath = args[0]
  const timeout = Number(args[1] ?? 5000)
  try {
    const handle = await acquireOsLock(lockPath, { acquireTimeoutMs: timeout, pollMinMs: 2, pollMaxMs: 12 })
    send({ event: 'acquired', pid: process.pid, token: handle.token, recoveredToken: handle.recoveredStaleOwner?.token ?? null, recoveredPid: handle.recoveredStaleOwner?.pid ?? null, waitedMs: handle.waitedMs, lockPath: handle.lockPath })
    if (mode === 'os-try') {
      await handle.release()
      send({ event: 'released', pid: process.pid, token: handle.token })
      return
    }
    if (mode === 'os-contend') {
      const logPath = args[2]
      const holdMs = Number(args[3] ?? 30)
      appendFileSync(logPath, JSON.stringify({ event: 'begin', pid: process.pid, token: handle.token }) + '\n')
      await delay(holdMs)
      appendFileSync(logPath, JSON.stringify({ event: 'end', pid: process.pid, token: handle.token }) + '\n')
      await handle.release()
      send({ event: 'released', pid: process.pid, token: handle.token })
      return
    }
    // os-hold: stay alive holding the kernel lock until a command or termination.
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of rl) {
      const command = line.trim()
      if (command === 'release') { await handle.release(); send({ event: 'released', pid: process.pid, token: handle.token }); process.exit(0) }
      if (command === 'release-sync') { handle.releaseSync(); send({ event: 'released', pid: process.pid, token: handle.token }); process.exit(0) }
      if (command === 'check') send({ event: 'check', held: handle.isHeldByOwner(), pid: process.pid })
      if (command === 'terminate') process.kill(process.pid, 'SIGKILL')
    }
  } catch (error) {
    send(errorEvent(error, started))
    process.exitCode = mode === 'os-try' ? 0 : 3
  }
}

function busyWaitUntilFileOrTimeout(markerPath, timeoutMs) {
  // Deliberately synchronous: this blocks inside the open SQLite transaction.
  const scratch = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + timeoutMs
  while (!existsSync(markerPath) && Date.now() < deadline) Atomics.wait(scratch, 0, 0, 10)
}

async function durableMode() {
  const started = Date.now()
  try {
    if (mode === 'durable-writer') {
      const [file, id, iterationsRaw] = args
      const iterations = Number(iterationsRaw)
      const store = openDurableStateStore(file, { busyTimeoutMs: 30000 })
      try {
        for (let i = 0; i < iterations; i += 1) {
          store.transact('writer-' + id, tx => {
            const current = tx.get('counters', 'total')
            const n = (current === undefined ? 0 : current.value.n) + 1
            tx.put('counters', 'total', { n })
            tx.put('writers', id + '/' + String(i).padStart(4, '0'), { id, i, observed: n })
          })
        }
        send({ event: 'done', id, iterations, head: store.head() })
      } finally { store.close() }
      return
    }
    if (mode === 'durable-crash-uncommitted') {
      const [file, readyFile, holdRaw] = args
      const holdMs = Number(holdRaw ?? 20000)
      const store = openDurableStateStore(file)
      store.transact('crasher', tx => {
        tx.put('crash', 'first', { stage: 1 })
        tx.put('crash', 'second', { stage: 2 })
        tx.put('committed', 'anchor', { writer: 'uncommitted-child' })
        tx.delete('committed', 'keep')
      }, { beforeCommit: () => { writeFileSync(readyFile, String(process.pid)); busyWaitUntilFileOrTimeout(file + '.never', holdMs) } })
      // Only reached if the parent failed to kill the child in time.
      send({ event: 'unexpected-commit', head: store.head() })
      store.close()
      return
    }
    if (mode === 'durable-lock-hold') {
      const [file, readyFile, releaseFile, holdRaw] = args
      const holdMs = Number(holdRaw ?? 20000)
      const store = openDurableStateStore(file, { busyTimeoutMs: 30000 })
      try {
        store.transact('lock-holder', tx => {
          const current = tx.get('counters', 'total')
          const n = (current === undefined ? 0 : current.value.n) + 1
          tx.put('counters', 'total', { n })
          tx.put('committed', 'anchor', { writer: 'held-uncommitted-child' })
        }, { beforeCommit: () => { writeFileSync(readyFile, String(process.pid)); busyWaitUntilFileOrTimeout(releaseFile, holdMs) } })
        send({ event: 'committed', pid: process.pid, head: store.head() })
      } finally { store.close() }
      return
    }
    if (mode === 'durable-commit-hold') {
      const [file, id, countRaw] = args
      const count = Number(countRaw ?? 3)
      const store = openDurableStateStore(file)
      const result = store.transact('commit-hold-' + id, tx => {
        tx.put('commit-hold', id + '/anchor', { id, count })
        for (let i = 0; i < count; i += 1) tx.put('commit-hold', id + '/' + String(i), { i })
        return tx.get('commit-hold', id + '/anchor')
      })
      send({ event: 'committed', pid: process.pid, id, revision: result.revision, checksum: result.checksum, head: store.head() })
      // ---------------------------------------------------------------------------
      // Stay alive without closing or checkpointing until the parent kills this process.
      setInterval(() => {}, 1000)
      return
    }
    if (mode === 'durable-migrate') {
      const [file, stateRoot, teamId, readyFile, holdRaw] = args
      const store = openDurableStateStore(file, { busyTimeoutMs: 20000 })
      try {
        const result = migrateLegacyV042TeamState(store, {
          stateRoot, teamId, now: 1700000000000, actor: 'migration-child',
          ...(readyFile && readyFile !== '-' ? { beforeCommit: () => { writeFileSync(readyFile, String(process.pid)); busyWaitUntilFileOrTimeout(file + '.never', Number(holdRaw ?? 20000)) } } : {}),
        })
        send({ event: 'migrated', pid: process.pid, result, head: store.head() })
      } finally { store.close() }
      return
    }
    throw new Error('Unknown durable mode ' + mode)
  } catch (error) { send(errorEvent(error, started)); process.exitCode = 1 }
}

if (mode?.startsWith('os-')) await osMode()
else if (mode?.startsWith('durable-')) await durableMode()
else { send({ event: 'error', message: 'Unknown mode ' + mode }); process.exitCode = 2 }
