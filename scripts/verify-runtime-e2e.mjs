/**
 * Fast, credential-free real-Harness + Mock-LLM E2E verification for the
 * AgentTeams runtime-control plane (pause, model switching, selective wake,
 * idempotent resume, telemetry projections, cold-member compaction, archive).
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
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

const work = mkdtempSync(join(tmpdir(), 'dsh-agent-teams-rc-e2e-'))
try {
  const home = join(work, 'home')
  const profile = join(home, 'profiles', 'headless')
  const workspace = join(work, 'workspace')
  const tracePath = join(work, 'trace.jsonl')

  mkdirSync(join(profile, 'node_modules', '@nanmicoder'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  linkDir(dshScopeDir, join(profile, 'node_modules', '@deepseek-ai'))
  linkDir(ROOT, join(profile, 'node_modules', '@nanmicoder', 'dsh-agent-teams'))

  const hasAuthToken = existsSync(join(dshScopeDir, 'dsh-host-authentication-token', 'package.json'))
  const hasCompactionBasic = existsSync(join(dshScopeDir, 'dsh-compaction-basic', 'package.json'))
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'runtime-control-e2e-profile',
    version: '0.0.0',
    private: true,
    type: 'module',
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', '@nanmicoder/dsh-agent-teams'],
        patchReload: 'startup',
      },
    },
  }, null, 2) + '\n')

  copyFileSync(join(ROOT, 'scripts', 'fixtures', 'harness-runtime-control-e2e.mjs'), join(profile, 'fixture-rc-e2e.mjs'))
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '- id: llm-deepseek',
    '  disabled: true',
    '- id: llm-pi-ai',
    '  disabled: true',
    '- id: headless-runner',
    '  disabled: true',
    '- id: credentials',
    '  disabled: false',
    '- id: agent-default-model',
    '  config:',
    '    provider: runtime-lab',
    '    model: fixture-flash',
    '- insert:',
    '    - id: runtime-lab-webserver',
    "      name: '@deepseek-ai/dsh-host-webserver'",
    '      config:',
    '        host: 127.0.0.1',
    '        port: 0',
    '    - id: runtime-lab-connection',
    "      name: '@deepseek-ai/dsh-client-connection'",
    ...(hasAuthToken ? [
      '    - id: runtime-lab-auth-token',
      "      name: '@deepseek-ai/dsh-host-authentication-token'",
    ] : []),
    '    - id: runtime-lab-workspace',
    "      name: '@deepseek-ai/dsh-workspace'",
    ...(hasCompactionBasic ? [
      '    - id: runtime-lab-compaction',
      "      name: '@deepseek-ai/dsh-compaction-basic'",
    ] : []),
    '    - id: runtime-lab-control-e2e',
    '      name: ./fixture-rc-e2e.mjs',
    '',
  ].join('\n'))

  const child = spawn(
    process.execPath,
    [dshBinPath, '--profile', 'headless', 'Run deterministic runtime-control mock E2E.'],
    {
      cwd: workspace,
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        LAB_TRACE: tracePath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  let stdout = ''
  let stderr = ''
  let timedOut = false
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 5000).unref()
  }, 90000)

  const exit = await new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit)
    child.on('exit', (code, signal) => resolveExit({ code, signal }))
  })
  clearTimeout(timer)

  const trace = existsSync(tracePath)
    ? readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  const passedEvent = trace.find((item) => item.event === 'runtime-control-e2e-passed')

  if (exit.code !== 0 || timedOut || !stdout.includes('RUNTIME_CONTROL_E2E_OK') || !passedEvent) {
    console.error('Runtime-control E2E failed:', { exit, timedOut, stdout, stderr, events: trace.map((e) => e.event) })
    process.exit(1)
  }

  assert.equal(exit.code, 0)
  console.log(`dsh-agent-teams real-Harness mock-LLM E2E PASSED (wireRequests=${passedEvent.wireCount}, switchedRev=${passedEvent.switchedRev})`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
