/**
 * Dynamic client-boot probe: boots a real DSH 0.4 host (headless bundle +
 * webserver + auth token + the built AgentTeams plugin) and verifies, from
 * inside the running host, that the plugin's client half reaches the browser
 * boot graph and that its combo bundle is served.
 *
 * Usage: /path/to/node24 scripts/probe-client-boot.mjs
 */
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

function linkDir(target, linkPath) {
  try {
    if (!lstatSync(linkPath).isSymbolicLink()) throw new Error('Refusing to overwrite non-symlink: ' + linkPath)
    unlinkSync(linkPath)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

const work = mkdtempSync(join(tmpdir(), 'dsh-agent-teams-client-probe-'))
try {
  const home = join(work, 'home')
  const profile = join(home, 'profiles', 'headless')
  const workspace = join(work, 'workspace')
  const tracePath = join(work, 'trace.jsonl')

  mkdirSync(workspace, { recursive: true })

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
    mkdirSync(scopeLink, { recursive: true })
    for (const entry of readdirSync(dshScopeDir)) {
      linkDir(join(dshScopeDir, entry), join(scopeLink, entry))
    }
    linkDir(authTokenPkgDir, join(scopeLink, 'dsh-host-authentication-token'))
  }
  mkdirSync(join(profile, 'node_modules', '@nanmicoder'), { recursive: true })
  linkDir(ROOT, join(profile, 'node_modules', '@nanmicoder', 'dsh-agent-teams'))

  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    name: 'client-boot-probe-profile',
    version: '0.0.0',
    private: true,
    type: 'module',
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@nanmicoder/dsh-agent-teams'],
        patchReload: 'startup',
      },
    },
  }, null, 2) + '\n')

  copyFileSync(join(ROOT, 'scripts', 'fixtures', process.env.PROBE_FIXTURE ?? 'harness-client-boot-probe.mjs'), join(profile, 'fixture-client-probe.mjs'))
  const bootstrapPath = join(work, 'run-dsh.mjs')
  writeFileSync(bootstrapPath, `import { runCli } from ${JSON.stringify(pathToFileURL(dshBinPath).href)}\nawait runCli()\n`)
  writeFileSync(join(profile, 'cordis.patch.yml'), [
    '- id: credentials',
    '  disabled: false',
    '- insert:',
    '    - id: probe-client-boot',
    '      name: ./fixture-client-probe.mjs',
    '',
  ].join('\n'))

  const child = spawn(
    process.execPath,
    [bootstrapPath, '--profile', 'headless'],
    {
      cwd: workspace,
      env: {
        ...process.env,
        DSH_HOME: home,
        DSH_PERMISSION_MODE: 'danger-full-access',
        DSH_TELEMETRY_DISABLED: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--experimental-vm-modules'].filter(Boolean).join(' '),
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
  }, 60000)

  const exit = await new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit)
    child.on('exit', (code, signal) => resolveExit({ code, signal }))
  })
  clearTimeout(timer)

  const trace = existsSync(tracePath)
    ? readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []
  console.log('=== probe events ===')
  for (const item of trace) console.log(JSON.stringify(item, null, 2))
  console.log('=== stdout ===\n' + stdout.slice(0, 4000))
  console.log('=== exit ===', { exit, timedOut })
  if (stderr.trim()) console.log('=== stderr ===\n' + stderr.slice(0, 4000))

  const passed = trace.some((item) => item.event === 'probe-passed')
  if (!passed) {
    console.error('CLIENT BOOT PROBE FAILED')
    process.exit(1)
  }
  console.log('CLIENT BOOT PROBE PASSED')
} finally {
  rmSync(work, { recursive: true, force: true })
}
