/** Trusted test executor adapter for the detached background worker. It performs real file effects and real process faults; all paths come from the approved step payload. */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function requireText(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('payload.' + name + ' must be a non-empty string')
  return value
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('step aborted by signal')); return }
    const onAbort = () => { clearTimeout(timer); reject(new Error('step aborted by signal')) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createBackgroundExecutor(factoryContext) {
  return {
    async execute(step, context) {
      const payload = step.payload && typeof step.payload === 'object' && !Array.isArray(step.payload) ? step.payload : {}
      const action = payload.action
      if (action === 'append') {
        const file = requireText(payload.file, 'file')
        const text = requireText(payload.text, 'text')
        if (payload.delayMs !== undefined) await wait(Number(payload.delayMs), context.signal)
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, text + '\n', 'utf8')
        context.log('info', 'appended effect', { file, attempt: step.attempt, workerPid: factoryContext.pid })
        if (payload.crashAfter === true || (typeof payload.crashOnAttempt === 'number' && payload.crashOnAttempt === step.attempt)) {
          process.kill(process.pid, 'SIGKILL')
          await new Promise(() => {})
        }
        return { appended: true, attempt: step.attempt, pid: factoryContext.pid }
      }
      if (action === 'sleep') {
        const waitMs = Number(payload.waitMs ?? 100)
        if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 120000) throw new Error('payload.waitMs out of range')
        if (payload.startFile !== undefined) {
          const startFile = requireText(payload.startFile, 'startFile')
          mkdirSync(dirname(startFile), { recursive: true })
          writeFileSync(startFile, JSON.stringify({ pid: factoryContext.pid, attempt: step.attempt, workerId: factoryContext.workerId, at: Date.now() }) + '\n', 'utf8')
        }
        context.log('info', 'sleep started', { waitMs, attempt: step.attempt })
        await wait(waitMs, context.signal)
        if (payload.endFile !== undefined) {
          const endFile = requireText(payload.endFile, 'endFile')
          mkdirSync(dirname(endFile), { recursive: true })
          writeFileSync(endFile, String(Date.now()) + '\n', 'utf8')
        }
        return { sleptMs: waitMs, attempt: step.attempt, pid: factoryContext.pid }
      }
      if (action === 'fail') throw new Error(String(payload.message ?? 'injected step failure'))
      if (action === 'log_flood') {
        const count = Number(payload.count ?? 20)
        const size = Number(payload.size ?? 400)
        if (!Number.isSafeInteger(count) || count < 1 || count > 10000 || !Number.isSafeInteger(size) || size < 1 || size > 8000) throw new Error('invalid log_flood payload')
        for (let index = 0; index < count; index += 1) context.log('info', String(index).padStart(5, '0') + ':' + 'x'.repeat(size), { index })
        return { logged: count }
      }
      throw new Error('unknown fixture action: ' + String(action))
    },
    dispose() {
      try { appendFileSync(dirname(factoryContext.storeFile) + '/dispose.log', factoryContext.workerId + ' ' + String(process.pid) + '\n', 'utf8') } catch { /* test observation only */ }
    },
  }
}
