// Real-host security probe. Run after `npx tsc -p tsconfig.json`:
//   node scripts/probe-real-host-security.mjs
// Set DSH_HOST_PACKAGES to the @deepseek-ai directory of an extracted DSH desktop host.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseTeamSecurityConfig, installTeamSecurity } from '../lib/team-security.js'

const here = dirname(fileURLToPath(import.meta.url))
const candidates = [
  process.env.DSH_HOST_PACKAGES,
  join(here, '..', '..', 'dsh-041-asar', 'dsh', 'node_modules', '@deepseek-ai'),
  join(here, '..', 'node_modules', '@deepseek-ai'),
].filter(Boolean)
const packages = candidates.find(dir => existsSync(join(dir, 'dsh-tools', 'lib', 'index.js')) && existsSync(join(dir, 'cordis', 'lib', 'index.js')) && existsSync(join(dir, 'dsh-scope', 'lib', 'index.js')))
if (packages === undefined) throw new Error('Real-host probe: @deepseek-ai/dsh-tools not found; set DSH_HOST_PACKAGES')
const hostTools = await import(pathToFileURL(join(packages, 'dsh-tools', 'lib', 'index.js')).href)
const hostVersion = JSON.parse(readFileSync(join(packages, 'dsh-tools', 'package.json'), 'utf8')).version
const { Context } = await import(pathToFileURL(join(packages, 'cordis', 'lib', 'index.js')).href)
const { createScope } = await import(pathToFileURL(join(packages, 'dsh-scope', 'lib', 'index.js')).href)
const nativeRegistry = await import(pathToFileURL(join(packages, 'dsh-tool-registry-native', 'lib', 'index.js')).href)
const { ToolsService, defineTool } = hostTools
const STATE_DIR = '.agent-teams'
const TEAM_ID = 'probe-team'
const noop = () => {}

async function mount(mode) {
  const workspace = mkdtempSync(join(tmpdir(), 'agentteams-security-probe-'))
  const host = new Context()
  host.provide('systemPrompt', { tools() { return noop } })
  const toolsFiber = host.plugin(ToolsService, {})
  await toolsFiber.await()
  const registryFiber = host.plugin(nativeRegistry, {})
  await registryFiber.await()
  let owned
  const agents = []
  const business = host.plugin({ inject: ['tools'], apply(ctx) { owned = ctx; ctx.provide('agents', { get: id => agents.find(a => a.id === id), list: () => agents }) } })
  await business.await()
  const approval = { outcome: 'rejected', requests: [] }
  host.provide('approval', { async request(req) { approval.requests.push({ toolName: req.toolName, callId: String(req.callId), reason: req.reason }); return approval.outcome } })
  host.provide('sandboxPolicy', { marker: 'probe-policy' })
  host.provide('sandbox', { async describe() { return { runner: 'probe-host-stub', enforcement: 'partial' } } })
  host.provide('fs', { sandboxMode: 'workspace-write' })
  host.provide('shell', { sandboxMode: 'workspace-write' })
  const counts = {}
  const makeAgent = id => {
    const events = []
    const agent = { id, status: 'idle', options: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      session: { id, header: { cwd: workspace, seedLength: 0 }, events, inheritedEventCount: 0,
        get seq() { return events.length }, snapshotEvents: () => events.slice(), eventAt: i => events[i],
        requestHeader: () => ({ config: { provider: 'p', model: 'm', reasoningEffort: 'high' } }),
        append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event } } }
    agent.ctx = createScope(owned, agent).ctx
    agents.push(agent)
    return agent
  }
  const addTool = (name, body) => {
    counts[name] = 0
    host.tools.register(defineTool({ name, description: 'Real ToolRuntime probe tool',
      parameters: { value: { type: 'string', required: true, description: 'Probe value' } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'ok' }] },
      async execute(args) { counts[name] += 1; await body(args.value ?? ''); return { ok: true } } }))
  }
  const put = (name, suffix) => addTool(name, async value => writeFileSync(join(workspace, suffix), value, 'utf8'))
  put('write', 'write.txt')
  put('edit', 'edit.txt')
  put('apply_patch', 'patch.txt')
  put('inventory_mutate', 'unknown.txt')
  put('execute_tool', 'code.txt')
  addTool('read', async () => {})
  addTool('pwsh', async command => {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: workspace, encoding: 'utf8', timeout: 20000 })
    if (result.status !== 0) throw new Error(`probe shell failed: ${result.stderr || result.stdout}`)
  })
  const events = { listeners: new Map() }
  const wrapper = { get: key => host.get(key), on(event, listener) { host.on(event, listener); events.listeners.set(event, listener); return noop },
    logger: { warn: message => process.stderr.write(`[security-probe warn] ${message}\n`) }, agents: { get: id => agents.find(a => a.id === id) } }
  const config = parseTeamSecurityConfig({ mode, memberSandbox: 'workspace-write' })
  const security = installTeamSecurity(wrapper, config, STATE_DIR)
  const root = join(workspace, STATE_DIR)
  const member = makeAgent('probe-member')
  const outsider = makeAgent('probe-outsider')
  security.bindTeam(root, { id: TEAM_ID, name: 'Real Host Probe', members: [{ id: 'probe-member', name: 'coder' }] })
  let seq = 0
  const call = async (agent, name, value) => {
    const batch = await host.tools.execute({ calls: [{ id: `probe-${++seq}`, name, arguments: JSON.stringify({ value: value ?? '' }) }], agent, signal: new AbortController().signal })
    assert.equal(batch.results.length, 1)
    return batch.results[0].result
  }
  return { workspace, host, toolsFiber, registryFiber, approval, counts, member, outsider, security, root, call }
}

const stage = await mount('hardened')
let standard
try {
  assert.equal(stage.approval.requests.length, 0)
  // Without an allowed-once decision, the real host pipeline denies the side effect.
  const deniedWrite = await stage.call(stage.member, 'write', 'denied')
  assert.equal(deniedWrite.isError, true)
  assert.equal(deniedWrite.error?.info?.code, 'APPROVAL_REJECTED')
  assert.equal(stage.counts.write, 0)
  assert.equal(existsSync(join(stage.workspace, 'write.txt')), false)
  assert.equal(stage.approval.requests.length, 1)
  assert.equal(stage.approval.requests[0].toolName, 'write')
  assert.match(stage.approval.requests[0].reason, /hardened security requires your approval.*coder.*write.*filesystem_write/)

  // One allowed-once decision lets exactly this call through.
  stage.approval.outcome = 'allowed-once'
  const allowedWrite = await stage.call(stage.member, 'write', 'secret=probeRawValue12345')
  assert.notEqual(allowedWrite.isError, true, JSON.stringify(allowedWrite))
  assert.equal(stage.counts.write, 1)
  assert.equal(readFileSync(join(stage.workspace, 'write.txt'), 'utf8'), 'secret=probeRawValue12345')
  assert.equal(stage.approval.requests.length, 2)
  // Approval is requested again, never cached across calls.
  stage.approval.outcome = 'rejected'
  const deniedAgain = await stage.call(stage.member, 'write', 'denied-again')
  assert.equal(deniedAgain.error?.info?.code, 'APPROVAL_REJECTED')
  assert.equal(stage.counts.write, 1)
  assert.equal(readFileSync(join(stage.workspace, 'write.txt'), 'utf8'), 'secret=probeRawValue12345')

  // Other risky names are mediated before their body runs.
  const deniedEdit = await stage.call(stage.member, 'edit', 'edit-denied')
  const deniedPatch = await stage.call(stage.member, 'apply_patch', 'patch-denied')
  const deniedUnknown = await stage.call(stage.member, 'inventory_mutate', 'unknown-denied')
  for (const [result, name, file] of [[deniedEdit, 'edit', 'edit.txt'], [deniedPatch, 'apply_patch', 'patch.txt'], [deniedUnknown, 'inventory_mutate', 'unknown.txt']]) {
    assert.equal(result.error?.info?.code, 'APPROVAL_REJECTED', name)
    assert.equal(stage.counts[name], 0, name)
    assert.equal(existsSync(join(stage.workspace, file)), false, name)
  }
  assert.equal(stage.approval.requests.length, 6)

  // A real PowerShell child runs only after approval, and creates the file.
  const shellOut = join(stage.workspace, 'shell.txt')
  const command = `Set-Content -LiteralPath '${shellOut.replaceAll("'", "''")}' -Value 'shell-allowed' -Encoding utf8`
  const deniedShell = await stage.call(stage.member, 'pwsh', command)
  assert.equal(deniedShell.error?.info?.code, 'APPROVAL_REJECTED')
  assert.equal(stage.counts.pwsh, 0)
  assert.equal(existsSync(shellOut), false)
  stage.approval.outcome = 'allowed-once'
  const allowedShell = await stage.call(stage.member, 'pwsh', command)
  assert.notEqual(allowedShell.isError, true, JSON.stringify(allowedShell))
  assert.equal(stage.counts.pwsh, 1)
  assert.equal(existsSync(shellOut), true)
  assert.match(readFileSync(shellOut, 'utf8'), /shell-allowed/)

  // Read-only calls need no approval even while the approval stub rejects everything.
  stage.approval.outcome = 'rejected'
  const beforeReadApprovals = stage.approval.requests.length
  const read = await stage.call(stage.member, 'read', '')
  assert.notEqual(read.isError, true)
  assert.equal(stage.approval.requests.length, beforeReadApprovals)

  // Composite execute_tool is denied even with allowed-once available; it never reaches the stub.
  stage.approval.outcome = 'allowed-once'
  const composite = await stage.call(stage.member, 'execute_tool', 'probeCodeArgUnique987')
  assert.equal(composite.isError, true)
  assert.equal(composite.error?.info?.code, 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED')
  assert.equal(stage.counts.execute_tool, 0)
  assert.equal(stage.approval.requests.length, beforeReadApprovals)

  // The host-written sandbox mode is applied once to the member session.
  const sandboxEvents = stage.member.session.events.filter(e => e.type === 'sandbox/mode')
  assert.equal(sandboxEvents.length, 1)
  assert.equal(sandboxEvents[0].data.mode, 'workspace-write')
  assert.equal(stage.outsider.session.events.filter(e => e.type === 'sandbox/mode').length, 0)

  // A non-member agent is outside AgentTeams hooks and remains unchanged.
  const outsiderWrite = await stage.call(stage.outsider, 'write', 'outsider-content')
  assert.notEqual(outsiderWrite.isError, true, JSON.stringify(outsiderWrite))
  assert.equal(readFileSync(join(stage.workspace, 'write.txt'), 'utf8'), 'outsider-content')
  assert.equal(stage.approval.requests.length, beforeReadApprovals)

  // Persistent metadata-only audit plus honest sandbox snapshot.
  const auditText = readFileSync(join(stage.root, 'security-audit.jsonl'), 'utf8')
  assert.equal(auditText.includes('probeRawValue12345'), false)
  assert.equal(auditText.includes('probeCodeArgUnique987'), false)
  assert.equal(auditText.includes('shell-allowed'), false)
  const audited = auditText.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(audited.every(event => event.teamId === TEAM_ID && event.mode === 'hardened'), true)
  const types = audited.map(event => event.type)
  for (const expected of ['tool_attempt', 'approval_requested', 'approval_rejected', 'approval_allowed', 'tool_denied', 'tool_allowed']) assert.equal(types.includes(expected), true, expected)
  assert.equal(audited.find(event => event.type === 'tool_denied' && event.code === 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED')?.risk, 'code_execution')
  assert.equal(audited.find(event => event.type === 'tool_allowed' && event.tool === 'write' && event.code === 'ALLOWED_ONCE')?.memberName, 'coder')
  const snapshot = await stage.security.snapshot({ workspace: stage.workspace, teamId: TEAM_ID, limit: 200 })
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.mode, 'hardened')
  assert.equal(snapshot.sandbox.status, 'available')
  assert.equal(snapshot.sandbox.runner, 'probe-host-stub')
  assert.equal(snapshot.sandbox.enforcement, 'partial')
  assert.equal(snapshot.sandbox.sandboxServiceMounted, true)
  assert.equal(snapshot.sandbox.sandboxPolicyServiceMounted, true)
  assert.equal(snapshot.sandbox.filesystemConfinementAvailable, true)
  assert.equal(snapshot.sandbox.shellConfinementAvailable, true)
  assert.equal(snapshot.audit.stored, audited.length)
  assert.equal(snapshot.audit.events.length, audited.length)
  assert.equal(snapshot.audit.teamOnly, true)

  // Standard mode is the legacy behavior: same real tools execute without AgentTeams approval.
  standard = await mount('standard')
  const baseline = await standard.call(standard.member, 'write', 'standard-content')
  assert.notEqual(baseline.isError, true, JSON.stringify(baseline))
  assert.equal(standard.counts.write, 1)
  assert.equal(standard.approval.requests.length, 0)
  assert.equal(readFileSync(join(standard.workspace, 'write.txt'), 'utf8'), 'standard-content')
  assert.equal(standard.member.session.events.filter(e => e.type === 'sandbox/mode').length, 0)
  const baselineAudit = readFileSync(join(standard.root, 'security-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(baselineAudit.some(event => event.type === 'tool_allowed' && event.mode === 'standard' && event.approvalRequired === false), true)

  console.log(JSON.stringify({ ok: true, hostToolsVersion: hostVersion, packages, hardenedAuditEvents: snapshot.audit.events.length, sandboxStatus: snapshot.sandbox.status, sandboxRunner: snapshot.sandbox.runner, sandboxEnforcement: snapshot.sandbox.enforcement, filesystemConfinementAvailable: snapshot.sandbox.filesystemConfinementAvailable, shellConfinementAvailable: snapshot.sandbox.shellConfinementAvailable, standardAuditEvents: baselineAudit.length, standardApprovalRequests: standard.approval.requests.length }, null, 2))
} finally {
  for (const item of [stage, standard]) {
    if (item === undefined) continue
    try { await item.registryFiber.dispose() } catch {}
    try { await item.toolsFiber.dispose() } catch {}
    try { rmSync(item.workspace, { recursive: true, force: true }) } catch {}
  }
}
