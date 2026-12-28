/**
 * Fast, credential-free real-Harness + Mock-LLM E2E verification for the
 * AgentTeams runtime-control plane (pause, model switching, selective wake,
 * idempotent resume, telemetry projections, cold-member compaction, archive).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const dshPkgPath = require.resolve('@deepseek-ai/dsh/package.json')
const dshBinPath = join(dirname(dshPkgPath), 'lib', 'bin.js')
const dshScopeDir = dirname(dirname(dshPkgPath))

// DSH 0.4 needs the engine floor from its `engines.node` (zstd in node:zlib,
// `import.meta.main` dispatch in lib/bin.js, ...). On an unsupported local
// Node the host cannot boot at all, so skip with a clear marker instead of a
// misleading failure; CI runs Node >= the floor and executes the full E2E.
// Set DSH_FORCE_RUNTIME_E2E=1 to attempt the boot anyway.
{
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  const satisfiesEngines = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) || major >= 25
  if (!satisfiesEngines && process.env.DSH_FORCE_RUNTIME_E2E !== '1') {
    console.log(`SKIP runtime-control E2E: Node ${process.versions.node} is below the DSH 0.4 engines floor (>= 24.22.3); run on Node 24+ or set DSH_FORCE_RUNTIME_E2E=1`)
    process.exit(0)
  }
}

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

  mkdirSync(workspace, { recursive: true })

  // DSH 0.4 no longer co-installs the token authentication plugin next to
  // `@deepseek-ai/dsh` (in 0.2 the cohort carried it as a sibling), yet the
  // signed entry-URL provider lives there: without it, authenticated routes
  // have no credential verifier and `webserver/entry-url` collects nothing.
  // Resolve it through DSH's own dependency graph and expose it to the
  // profile's plugin loader alongside the rest of the cohort.
  const dshRequire = createRequire(dshPkgPath)
  let authTokenPkgDir
  try {
    authTokenPkgDir = dirname(dshRequire.resolve('@deepseek-ai/dsh-host-authentication-token/package.json'))
  } catch {
    authTokenPkgDir = undefined
  }
  const scopeLink = join(profile, 'node_modules', '@deepseek-ai')
  if (authTokenPkgDir === undefined) {
    linkDir(dshScopeDir, scopeLink)
  } else {
    // A dir symlink cannot gain extra children without mutating the store, so
    // mirror the cohort with per-package symlinks and append the token plugin.
    mkdirSync(scopeLink, { recursive: true })
    for (const entry of readdirSync(dshScopeDir)) {
      linkDir(join(dshScopeDir, entry), join(scopeLink, entry))
    }
    linkDir(authTokenPkgDir, join(scopeLink, 'dsh-host-authentication-token'))
  }
  mkdirSync(join(profile, 'node_modules', '@nanmicoder'), { recursive: true })
  linkDir(ROOT, join(profile, 'node_modules', '@nanmicoder', 'dsh-agent-teams'))

  const hasAuthToken = authTokenPkgDir !== undefined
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
  // Bootstrap the CLI through runCli() instead of executing lib/bin.js: the
  // bin entry dispatches via `import.meta.main`, which only exists on the
  // supported Node range (>= 24.22). Importing runCli directly keeps the E2E
  // runnable on older local Node without changing production behavior.
  const bootstrapPath = join(work, 'run-dsh.mjs')
  writeFileSync(bootstrapPath, `import { runCli } from ${JSON.stringify(pathToFileURL(dshBinPath).href)}\nawait runCli()\n`)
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
    '    - id: runtime-lab-control-e2e',
    '      name: ./fixture-rc-e2e.mjs',
    '',
  ].join('\n'))

  const child = spawn(
    process.execPath,
    [bootstrapPath, '--profile', 'headless', 'Run deterministic runtime-control mock E2E.'],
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
