// Trusted fixture: a real child process claims both durable dispatches, records
// each started effect once, then kills its entire process without disposing.
import { appendFileSync } from 'node:fs'
import { AutomationEngine } from '../../lib/automation.js'
const [root, atText, leaseText, logFile] = process.argv.slice(2)
const at = Number(atText); const leaseMs = Number(leaseText)
const engine = new AutomationEngine(root, { now: () => at })
let started = 0
const executor = context => {
  const marker = { pid: process.pid, runId: context.runId, stepId: context.stepId, attempt: context.attempt, key: context.idempotencyKey }
  appendFileSync(logFile, JSON.stringify(marker) + '\n', { encoding: 'utf8', flag: 'a' })
  started += 1
  if (started === 2) { process.kill(process.pid, 'SIGKILL') }
  return new Promise(() => {})
}
const first = engine.tick('crash-worker-a', { now: at, leaseMs, executor, processTriggers: false })
const second = engine.tick('crash-worker-b', { now: at, leaseMs, executor, processTriggers: false })
Promise.allSettled([first, second]).then(() => { setInterval(() => {}, 1000) })
