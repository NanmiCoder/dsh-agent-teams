// Real-host hardening probe (task t3).
// Mounts the extracted DeepSeek Harness LocalSandboxProvider, asks it for a real
// capability description, asks it to confine a real Node child argv, then tries to
// run that confined child. Reports exactly what this host could and could not verify.
// Usage: node scripts/probe-real-host-hardening.mjs   (DSH_HOST_PACKAGES overrides the package root)
import { pathToFileURL } from 'node:url'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { describeHostSandbox, assessHostSandbox } from '../lib/security-hardening-sandbox.js'

const pkgs = process.env.DSH_HOST_PACKAGES || 'E:/Projeccctt/dsh-041-asar/dsh/node_modules/@deepseek-ai'
const { Context } = await import(pathToFileURL(join(pkgs, 'cordis/lib/index.js')).href)
const mod = await import(pathToFileURL(join(pkgs, 'dsh-sandbox-local/lib/index.js')).href)
const ctx = new Context()
const fiber = ctx.plugin(mod.LocalSandboxProvider, {})
await fiber.await()
const provider = ctx.get('sandbox')
const surface = { sandbox: provider, sandboxPolicy: ctx.get('sandboxPolicy'), fs: ctx.get('fs'), shell: ctx.get('shell') }
const snapshot = await describeHostSandbox(surface, { configuredMemberMode: 'workspace-write' })
const confined = assessHostSandbox(snapshot, 'confined', { configuredMemberMode: 'workspace-write' })
const full = assessHostSandbox(snapshot, 'full', { configuredMemberMode: 'workspace-write' })
const workspace = mkdtempSync(join(tmpdir(), 'agentteams-real-hardening-'))
const outside = join(tmpdir(), 'agentteams-escape-' + process.pid + '.txt')
rmSync(outside, { force: true })
const report = {
  hostPackages: pkgs,
  platform: process.platform,
  provider: { describe: typeof provider?.describe === 'function', confine: typeof provider?.confine === 'function' },
  realDescribe: snapshot,
  assessment: { confined: { satisfied: confined.satisfied, code: confined.code, reasons: confined.reasons }, full: { satisfied: full.satisfied, code: full.code, reasons: full.reasons }, windowsLimitations: confined.windowsLimitations },
  confineWrap: null,
  confinedChild: null,
  honestyNotes: [
    'This mounts the real sandbox provider inside a minimal Cordis context; fs/shell/sandboxPolicy are not mounted here, so absence of those fields is accurate for this probe context, not a claim about the full Desktop profile.',
    'The provider is the extracted 0.4.1-alpha.1 host implementation, not a mock or stub.',
    'Actual ACL restricted execution is only reported as verified when the spawned confined child returns the expected denial.'
  ]
}
try {
  const script = 'const fs=require("fs"); let out; try { fs.writeFileSync(' + JSON.stringify(outside) + ', "escaped"); out="ESCAPED"; } catch(e) { out="DENIED:" + (e.code || e.message); } console.log("RESULT=" + out);'
  let wrapped
  try {
    wrapped = await provider.confine([process.execPath, '-e', script], { mode: 'read-only', workspaceRoot: workspace })
    report.confineWrap = { threw: false, argvWrapper: wrapped?.argv?.[1] ? String(wrapped.argv[1]).split(/[\\/]/).slice(-3).join('/') : null, argvChanged: Array.isArray(wrapped?.argv) && wrapped.argv.join('\u0000') !== [process.execPath, '-e', script].join('\u0000'), runner: wrapped?.runner, enforcement: wrapped?.enforcement, denialSignatures: Array.isArray(wrapped?.denialSignatures) ? wrapped.denialSignatures.length : 0, runnerFailureRules: Array.isArray(wrapped?.runnerFailureRules) ? wrapped.runnerFailureRules.length : 0 }
  } catch (e) { report.confineWrap = { threw: true, error: String(e?.message || e) } }
  if (report.confineWrap?.argvChanged && wrapped?.argv) {
    const run = spawnSync(wrapped.argv[0], wrapped.argv.slice(1), { encoding: 'utf8', timeout: 30000, cwd: workspace })
    const stderr = String(run.stderr || '')
    const outsideCreated = existsSync(outside)
    let verdict = 'unverified_other_failure'
    if (run.status === 0 && String(run.stdout).includes('RESULT=DENIED')) verdict = 'verified_os_denial'
    else if (run.status === 127 && stderr.includes("Cannot find module 'koffi'")) verdict = 'unverified_runner_dependency_missing'
    report.confinedChild = { verdict, status: run.status, stdout: String(run.stdout || '').slice(0, 300), stderrFirstLine: stderr.split(/\r?\n/)[0] || '', outsideFileCreated: outsideCreated, failClosedNoEscape: !outsideCreated }
  }
  if (report.confinedChild?.outsideFileCreated) rmSync(outside, { force: true })
} finally {
  try { await fiber.dispose?.() } catch {}
  try { rmSync(workspace, { recursive: true, force: true }) } catch {}
  rmSync(outside, { force: true })
}
console.log(JSON.stringify(report, null, 2))
if (report.realDescribe.status !== 'available' || !report.confineWrap?.argvChanged || report.confinedChild?.verdict === 'unverified_other_failure') process.exitCode = 1