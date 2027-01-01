/**
 * Real-host smoke for the CLI 'dsh.headless' step action.
 *
 * This launches the built AgentTeams CLI as a child process. That process creates a durable
 * run in a temporary SQLite state store and spawns the installed @deepseek-ai/dsh CLI with
 * a real headless profile (published CLI + Loader). Only the LLM adapter is a deterministic
 * loopback fixture; this is NOT evidence of a real provider/model answer or paid API use.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
const ROOT = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const dshPkgPath = require.resolve('@deepseek-ai/dsh/package.json')
const dshBinPath = join(dirname(dshPkgPath), 'lib', 'bin.js')
const dshScopeDir = dirname(dirname(dshPkgPath))
function linkDir(target, linkPath) {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) throw new Error('Refusing to overwrite non-symlink: ' + linkPath)
    unlinkSync(linkPath)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}
const work = mkdtempSync(join(tmpdir(), 'dsh-agent-teams-cli-headless-'))
let failure
try {
  const home = join(work, 'home')
  const profile = join(home, 'profiles', 'headless')
  const workspace = join(work, 'workspace')
  const tracePath = join(work, 'trace.jsonl')
  mkdirSync(join(profile, 'node_modules', '@nanmicoder'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  linkDir(dshScopeDir, join(profile, 'node_modules', '@deepseek-ai'))
  linkDir(ROOT, join(profile, 'node_modules', '@nanmicoder', 'dsh-agent-teams'))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'cli-headless-smoke-profile', version: '0.0.0', private: true, type: 'module',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }, null, 2) + '\n')
  copyFileSync(join(ROOT, 'scripts', 'fixtures', 'harness-runtime-llm.mjs'), join(profile, 'runtime-lab-fixture.mjs'))
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '- id: llm-deepseek', '  disabled: true',
    '- id: llm-pi-ai', '  disabled: true',
    '- id: agent-default-model', '  config:', '    provider: runtime-lab', '    model: fixture-model',
    '- insert:', '    - id: runtime-lab-fixture', '      name: ./runtime-lab-fixture.mjs', '',
  ].join('\n'))
  const templatePath = join(work, 'template.json')
  writeFileSync(templatePath, JSON.stringify({
    name: 'cli dsh headless smoke',
    steps: [{ id: 'ask', title: 'Ask deterministic fixture', action: 'dsh.headless', input: { prompt: 'Reply with the deterministic product turn marker.', dshHome: home, timeoutMs: 100000 } }],
  }, null, 2))
  const child = spawn(process.execPath, [join(ROOT, 'lib', 'cli.js'), '--json', '--workspace', workspace, '--actor', 'smoke:cli', 'run', templatePath], {
    cwd: ROOT,
    env: { ...process.env, LAB_TRACE: tracePath, DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'danger-full-access' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = '', timedOut = false
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref() }, 115000)
  const exit = await new Promise((resolveExit, rejectExit) => { child.on('error', rejectExit); child.on('exit', (code, signal) => resolveExit({ code, signal })) })
  clearTimeout(timer)
  const events = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const result = events.find(event => event.type === 'result')
  const trace = existsSync(tracePath) ? readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  try {
    assert.equal(timedOut, false, 'CLI run timed out')
    assert.equal(exit.code, 0, 'CLI exit code: ' + JSON.stringify({ exit, stderr, stdout: stdout.slice(-4000) }))
    assert.equal(result?.command, 'run')
    assert.equal(result?.exitCode, 0)
    assert.equal(result?.processed, 1)
    assert.equal(result?.run?.status, 'completed')
    const step = result.run.steps[0]
    assert.equal(step.action, 'dsh.headless')
    assert.equal(step.status, 'completed')
    assert.equal(step.output.action, 'dsh.headless')
    assert.equal(step.output.profile, 'headless')
    assert.equal(step.output.exitCode, 0)
    assert.match(step.output.stdout, /HARNESS_PRODUCT_TURN_OK/)
    assert.equal(stderr, '')
    assert.ok(trace.some(event => event.event === 'fixture-activated'), 'the deterministic fixture did not activate inside DSH')
    assert.ok(trace.some(event => event.event === 'response' && String(event.text).includes('HARNESS_PRODUCT_TURN_OK')), 'DSH did not record the fixture answer')
    console.log('CLI dsh.headless real installed DSH + deterministic fixture smoke PASSED', JSON.stringify({ dshVersion: require('@deepseek-ai/dsh/package.json').version, runId: result.run.id, runStatus: result.run.status, stepStatus: step.status, profile: step.output.profile, stdout: step.output.stdout.trim(), traceEvents: trace.length }))
  } catch (error) {
    failure = error
    console.error(String(error?.stack ?? error))
    console.error(JSON.stringify({ exit, timedOut, stderr, stdout: stdout.slice(-4000), trace: trace.map(event => ({ event: event.event, text: event.text })) }, null, 2))
  }
} catch (error) {
  failure = error
  console.error(String(error?.stack ?? error))
} finally {
  if (process.env.KEEP_CLI_SMOKE === '1') console.log('kept ' + work)
  else rmSync(work, { recursive: true, force: true })
}
if (failure) { process.exit(1) } else { process.exit(0) }