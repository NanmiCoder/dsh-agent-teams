// Security modes, member tool approval mediation, sandbox capability reporting, and durable audit tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { classifyMemberTool, installTeamSecurity, parseTeamSecurityConfig } from '../lib/team-security.js'
import { appendSecurityAudit, auditFilePath, readSecurityAudit, redactAuditText, MAX_AUDIT_RECORD_BYTES, MAX_AUDIT_SEGMENTS, MAX_AUDIT_SEGMENT_BYTES } from '../lib/security-audit.js'
import { createSecurityRoute, SECURITY_ROUTE_PATH } from '../lib/security-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'

function fakeHarness(options = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'agentteams-security-'))
  const stateDir = '.agent-teams'
  const root = join(workspace, stateDir)
  const listeners = new Map()
  const warnings = []
  const agents = new Map()
  const services = options.services ?? {}
  const ctx = {
    on(event, listener) { listeners.set(event, listener) },
    logger: { warn: message => warnings.push(String(message)) },
    get(key) { return Object.hasOwn(services, key) ? services[key] : undefined },
    agents: { get: id => agents.get(id) },
  }
  const config = parseTeamSecurityConfig(options.config ?? { mode: options.mode ?? 'hardened' })
  const security = installTeamSecurity(ctx, config, stateDir)
  security.bindTeam(root, { id: 'team-a', name: 'Team A', members: [{ id: 'm1', name: 'coder' }] })
  mkdirSync(root, { recursive: true })
  const agent = (id, parentSession) => {
    const events = []
    const value = { id, status: 'idle', session: { id, header: { cwd: workspace, ...parentSession === undefined ? {} : { parentSession } }, events,
      append(type, data) { const event = { type, data }; events.push(event); return event } } }
    agents.set(id, value)
    return value
  }
  const exec = (agentValue, name, callId) => ({ agent: agentValue, name, callId, arguments: { value: 'RAW_ARG_SECRET_9812' }, signal: new AbortController().signal })
  const pre = (call, next) => listeners.get('tools/pre-execute')(call, next ?? (async () => ({ kind: 'allow' })))
  const post = (call, result, next) => listeners.get('tools/post-execute')(call, result, next ?? (async () => ({ kind: 'accept' })))
  const audit = () => existsSync(auditFilePath(root)) ? readFileSync(auditFilePath(root), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  return { workspace, root, stateDir, config, security, agent, exec, pre, post, audit, warnings, services, dispose: () => rmSync(workspace, { recursive: true, force: true }) }
}

test('security config defaults, validation and risk classification are conservative', () => {
  assert.deepEqual(parseTeamSecurityConfig(undefined), { mode: 'standard', memberSandbox: 'workspace-write' })
  assert.deepEqual(parseTeamSecurityConfig({}), { mode: 'standard', memberSandbox: 'workspace-write' })
  assert.deepEqual(parseTeamSecurityConfig({ mode: 'hardened', memberSandbox: 'read-only' }), { mode: 'hardened', memberSandbox: 'read-only' })
  assert.throws(() => parseTeamSecurityConfig({ mode: 'strict' }), /invalid security\.mode/)
  assert.throws(() => parseTeamSecurityConfig({ memberSandbox: 'host' }), /invalid security\.memberSandbox/)
  for (const name of ['read', 'read_file', 'read_image', 'glob', 'grep', 'file_search', 'ls', 'list_mcp_resources']) assert.equal(classifyMemberTool(name), 'read_only', name)
  for (const name of ['bash', 'pwsh', 'dsh_shell', 'terminal_exec', 'run_command', 'powershell']) assert.equal(classifyMemberTool(name), 'shell', name)
  for (const name of ['write', 'edit', 'apply_patch', 'write_file', 'str_replace_editor', 'tool.write', 'delete_file']) assert.equal(classifyMemberTool(name), 'filesystem_write', name)
  for (const name of ['web_fetch', 'web_search', 'mcp__fs__write', 'mcp__github__create_issue', 'http_request', 'browser_navigate']) assert.equal(classifyMemberTool(name), 'network', name)
  for (const name of ['run_code', 'execute_tool']) assert.equal(classifyMemberTool(name), 'code_execution', name)
  for (const name of ['agent_teams_status', 'agent_teams_send_message', 'custom_mutator', 'unknown_extension', '']) assert.notEqual(classifyMemberTool(name), 'read_only', name)
  for (const name of ['custom_mutator', 'unknown_extension', '']) assert.equal(classifyMemberTool(name), 'unknown', name)
  assert.equal(classifyMemberTool('agent_teams_status'), 'coordination')
  assert.equal(classifyMemberTool('agent_teams_send_message'), 'coordination')
})

test('hardened mode refuses to start when host tool hooks cannot be installed', () => {
  const warned = []
  const ctx = { on() { throw new Error('hooks unsupported') }, logger: { warn(message) { warned.push(String(message)) } } }
  assert.throws(() => installTeamSecurity(ctx, parseTeamSecurityConfig({ mode: 'hardened' }), '.agent-teams'), /hardened security requires host tools\/pre-execute and tools\/post-execute hooks/)
  assert.equal(warned.length, 1)
  const standard = installTeamSecurity(ctx, parseTeamSecurityConfig(undefined), '.agent-teams')
  assert.equal(standard.config.mode, 'standard')
  assert.equal(warned.length, 2)
})

test('standard mode preserves legacy calls without approval and still writes metadata-only audit', async () => {
  let approvalCalls = 0
  const h = fakeHarness({ mode: 'standard', services: { approval: { request() { approvalCalls += 1; return 'rejected' } } } })
  try {
    const member = h.agent('m1')
    let innerCalled = false
    assert.deepEqual(await h.pre(h.exec(member, 'write', 'standard-write'), async () => { innerCalled = true; return { kind: 'allow' } }), { kind: 'allow' })
    assert.equal(innerCalled, true)
    assert.equal(approvalCalls, 0)
    let postNext = false
    assert.deepEqual(await h.post(h.exec(member, 'write', 'standard-write'), { isError: false }, async () => { postNext = true; return { kind: 'accept' } }), { kind: 'accept' })
    assert.equal(postNext, true)
    assert.equal(h.audit().length, 2)
    assert.deepEqual(h.audit().map(e => e.type), ['tool_attempt', 'tool_allowed'])
    assert.equal(h.audit().every(e => e.mode === 'standard' && e.approvalRequired === false && e.teamId === 'team-a'), true)
    assert.equal(readFileSync(auditFilePath(h.root), 'utf8').includes('RAW_ARG_SECRET_9812'), false)
    const outsider = h.agent('not-a-member')
    const hostDenial = { kind: 'deny', reason: 'host baseline deny' }
    assert.equal(await h.pre(h.exec(outsider, 'write', 'outsider'), async () => hostDenial), hostDenial)
    assert.equal(h.audit().length, 2)
    // Standard mode tolerates audit storage failure and never becomes more restrictive than before.
    rmSync(auditFilePath(h.root), { force: true })
    mkdirSync(auditFilePath(h.root))
    assert.equal((await h.pre(h.exec(member, 'write', 'audit-broken'))).kind, 'allow')
    assert.ok(h.warnings.length > 0)
  } finally { h.dispose() }
})

test('hardened mode fails closed without host approval or durable audit; read-only calls stay usable', async () => {
  const missingApproval = fakeHarness({ mode: 'hardened' })
  try {
    const member = missingApproval.agent('m1')
    let next = false
    const verdict = await missingApproval.pre(missingApproval.exec(member, 'write', 'c1'), async () => { next = true; return { kind: 'allow' } })
    assert.equal(next, true)
    assert.equal(verdict.kind, 'deny')
    assert.equal(verdict.info.code, 'APPROVAL_UNAVAILABLE')
    assert.match(verdict.reason, /approval service is unavailable/)
    assert.deepEqual(missingApproval.audit().map(e => [e.type, e.code]), [['tool_attempt', undefined], ['approval_unavailable', 'APPROVAL_UNAVAILABLE'], ['tool_denied', 'APPROVAL_UNAVAILABLE']])
    const read = await missingApproval.pre(missingApproval.exec(member, 'read', 'c2'))
    assert.deepEqual(read, { kind: 'allow' })
    assert.equal(missingApproval.audit().filter(e => e.callId === 'c2').length, 1)
  } finally { missingApproval.dispose() }

  const noAudit = fakeHarness({ mode: 'hardened', services: { approval: { request: async () => 'allowed-once' } } })
  try {
    const member = noAudit.agent('m1')
    mkdirSync(auditFilePath(noAudit.root), { recursive: true })
    let next = false
    const verdict = await noAudit.pre(noAudit.exec(member, 'read', 'blocked'), async () => { next = true; return { kind: 'allow' } })
    assert.equal(next, false)
    assert.equal(verdict.kind, 'deny')
    assert.equal(verdict.info.code, 'AGENT_TEAMS_AUDIT_UNAVAILABLE')
    assert.equal(noAudit.warnings.length > 0, true)
  } finally { noAudit.dispose() }
})

test('hardened approvals are per-call and audit records allowed, denied, failed and cancelled outcomes', async () => {
  const h = fakeHarness({ mode: 'hardened', services: { approval: { request: async () => 'allowed-once' } } })
  try {
    const member = h.agent('m1')
    const ask = await h.pre(h.exec(member, 'write', 'ask-1'))
    assert.equal(ask.kind, 'ask')
    assert.match(ask.reason, /requires your approval.*coder.*write.*filesystem_write/)
    const attempted = h.audit().filter(e => e.callId === 'ask-1')
    assert.deepEqual(attempted.map(e => e.type), ['tool_attempt', 'approval_requested'])
    assert.equal(attempted[1].code, 'RISK_FILESYSTEM_WRITE')
    for (const [code, eventType] of [['APPROVAL_REJECTED', 'approval_rejected'], ['APPROVAL_CANCELLED', 'approval_cancelled'], ['APPROVAL_UNAVAILABLE', 'approval_unavailable']]) {
      const callId = `deny-${code}`
      assert.equal((await h.pre(h.exec(member, 'edit', callId))).kind, 'ask', code)
      const seen = []
      assert.deepEqual(await h.post(h.exec(member, 'edit', callId), { isError: true, error: { info: { code } } }, async () => { seen.push('post'); return { kind: 'accept' } }), { kind: 'accept' })
      assert.deepEqual(seen, ['post'])
      assert.deepEqual(h.audit().filter(e => e.callId === callId).map(e => [e.type, e.code]), [['tool_attempt', undefined], ['approval_requested', 'RISK_FILESYSTEM_WRITE'], [eventType, code], ['tool_denied', code]], code)
    }
    for (const [callId, result, expected] of [
      ['ok', { isError: false }, [['approval_allowed', 'ALLOWED_ONCE'], ['tool_allowed', 'ALLOWED_ONCE']]],
      ['tool-error', { isError: true, error: { info: { code: 'E_IO' } } }, [['approval_allowed', 'ALLOWED_ONCE'], ['tool_failed', 'E_IO']]],
    ]) {
      assert.equal((await h.pre(h.exec(member, 'pwsh', callId))).kind, 'ask', callId)
      await h.post(h.exec(member, 'pwsh', callId), result)
      assert.deepEqual(h.audit().filter(e => e.callId === callId).map(e => [e.type, e.code]), [['tool_attempt', undefined], ['approval_requested', 'RISK_SHELL'], ...expected], callId)
    }
    // The next call asks again: no allowed-once decision is cached by AgentTeams.
    assert.equal((await h.pre(h.exec(member, 'write', 'ask-2'))).kind, 'ask')
    assert.equal(h.audit().filter(e => e.callId === 'ask-2' && e.type === 'approval_requested').length, 1)
    for (const kind of ['deny', 'cancel']) {
      const callId = `host-${kind}`
      const denial = { kind, reason: `host ${kind}` }
      const next = async () => denial
      assert.deepEqual(await h.pre(h.exec(member, 'write', callId), next), denial)
      const events = h.audit().filter(e => e.callId === callId)
      assert.deepEqual(events.map(e => [e.type, e.code]), [['tool_attempt', undefined], ['tool_denied', kind === 'deny' ? 'PRE_EXECUTE_DENIED' : 'PRE_EXECUTE_CANCELLED']], kind)
    }
    for (const name of ['run_code', 'execute_tool']) {
      const callId = `composite-${name}`
      let hostNext = false
      const blocked = await h.pre(h.exec(member, name, callId), async () => { hostNext = true; return { kind: 'allow' } })
      assert.equal(hostNext, false, name)
      assert.equal(blocked.kind, 'deny', name)
      assert.equal(blocked.info.code, 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED', name)
      assert.deepEqual(h.audit().filter(e => e.callId === callId).map(e => [e.type, e.risk, e.code]), [['tool_attempt', 'code_execution', undefined], ['tool_denied', 'code_execution', 'AGENT_TEAMS_COMPOSITE_UNSUPPORTED']], name)
    }
    assert.equal(h.audit().some(e => e.type === 'approval_requested' && ['composite-run_code', 'composite-execute_tool'].includes(e.callId)), false)
  } finally { h.dispose() }
})

test('helper agents inherit member mediation through the durable parent-session chain', async () => {
  const h = fakeHarness({ mode: 'hardened', services: { approval: {} } })
  try {
    const member = h.agent('m1')
    const child = h.agent('m2', 'm1')
    const grandchild = h.agent('m3', 'm2')
    for (const [value, callId] of [[child, 'child-call'], [grandchild, 'grandchild-call']]) {
      const verdict = await h.pre(h.exec(value, 'write', callId))
      assert.equal(verdict.kind, 'ask', callId)
      assert.equal(h.audit().find(e => e.callId === callId && e.type === 'tool_attempt').memberName, 'coder')
    }
    assert.equal((await h.pre(h.exec(h.agent('unrelated'), 'write', 'unrelated'))).kind, 'allow')
    assert.equal(h.audit().some(e => e.callId === 'unrelated'), false)
    assert.equal(member.id, 'm1')
  } finally { h.dispose() }
})

test('audit redaction bounds and strips credentials, control characters and raw arguments', () => {
  assert.equal(redactAuditText('Bearer abc.def-123'), 'Bearer [REDACTED]')
  assert.equal(redactAuditText('api_key=topsecret'), 'api_key=[REDACTED]')
  assert.equal(redactAuditText('https://alice:hunter2@example.com/path'), 'https://[REDACTED]@example.com/path')
  assert.equal(redactAuditText('sk-superSecretToken12345'), '[REDACTED]')
  assert.equal(redactAuditText('ghp_abcdefgh12345678'), '[REDACTED]')
  assert.equal(redactAuditText('a\n\t b\u0000 c    d'), 'a b c d')
  const long = redactAuditText('x'.repeat(500), 24)
  assert.equal(long.length, 24)
  assert.equal(long.endsWith('…'), true)
  const root = mkdtempSync(join(tmpdir(), 'agentteams-audit-'))
  try {
    const event = appendSecurityAudit(root, { type: 'tool_denied', mode: 'hardened', teamId: 't'.repeat(400), memberName: 'token=hiddenMemberValue', sessionId: 'sk-sessionSecret123456', callId: 'call\n1', tool: 'x'.repeat(1000), code: 'c'.repeat(300), reason: `Bearer hiddenReasonToken ${'r'.repeat(1200)}` })
    assert.equal(event.teamId.length, 100)
    assert.equal(event.memberName, 'token=[REDACTED]')
    assert.equal(event.sessionId, '[REDACTED]')
    assert.equal(event.callId, 'call 1')
    assert.equal(event.tool.length, 160)
    assert.equal(event.code.length, 80)
    assert.equal(event.reason.length, 240)
    const raw = readFileSync(auditFilePath(root), 'utf8')
    assert.equal(raw.includes('hiddenMemberValue'), false)
    assert.equal(raw.includes('sessionSecret123456'), false)
    assert.equal(raw.includes('hiddenReasonToken'), false)
    assert.equal(raw.endsWith('\n'), true)
    assert.ok(Buffer.byteLength(raw, 'utf8') <= MAX_AUDIT_RECORD_BYTES)
    assert.equal(raw.trim().split('\n').length, 1)
    assert.deepEqual(readSecurityAudit(root).events.map(e => e.id), [event.id])
    appendFileSync(auditFilePath(root), '{"version":1,"torn"\nnot json\n', 'utf8')
    assert.deepEqual(readSecurityAudit(root).events.map(e => e.id), [event.id])
    assert.deepEqual(readSecurityAudit(root, { teamId: 'someone-else' }).events, [])
    assert.deepEqual(readSecurityAudit(join(root, 'missing')), { events: [], stored: 0, truncated: false })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('audit rotation retains bounded recent segments and serves scoped chronological snapshots', () => {
  const root = mkdtempSync(join(tmpdir(), 'agentteams-audit-rotate-'))
  const total = 1800
  try {
    for (let i = 0; i < total; i += 1) {
      appendSecurityAudit(root, { type: 'tool_allowed', mode: 'hardened', teamId: i === 0 ? 'oldest-team' : 'rotating-team', memberName: 'coder', sessionId: 'm1', callId: `call-${i}`, tool: 'read', reason: 'r'.repeat(220) })
    }
    appendSecurityAudit(root, { type: 'tool_denied', mode: 'hardened', teamId: 'newest-team', memberName: 'coder', sessionId: 'm1', callId: 'newest', tool: 'write', code: 'APPROVAL_REJECTED' })
    appendSecurityAudit(root, { type: 'tool_denied', mode: 'hardened', teamId: 'filter-me', memberName: 'coder', sessionId: 'm1', callId: 'filtered', tool: 'write', code: 'APPROVAL_REJECTED' })
    const segments = readdirSync(root).filter(name => name.startsWith('security-audit')).sort()
    assert.equal(segments.length, MAX_AUDIT_SEGMENTS, segments.join(','))
    assert.equal(segments.includes('security-audit.4.jsonl'), false)
    for (const segment of segments) {
      const size = statSync(join(root, segment)).size
      assert.ok(size > 0 && size <= MAX_AUDIT_SEGMENT_BYTES, `${segment}: ${size}`)
      assert.equal(readFileSync(join(root, segment), 'utf8').trim().split('\n').every(line => Buffer.byteLength(line, 'utf8') <= MAX_AUDIT_RECORD_BYTES), true)
    }
    const snapshot = readSecurityAudit(root, { limit: 500 })
    assert.equal(snapshot.events.length, 500)
    assert.equal(snapshot.truncated, true)
    assert.ok(snapshot.stored > 500 && snapshot.stored < total)
    assert.equal(snapshot.events.some(e => e.teamId === 'oldest-team'), false)
    assert.equal(snapshot.events.at(-2).callId, 'newest')
    assert.equal(snapshot.events.at(-1).teamId, 'filter-me')
    const filtered = readSecurityAudit(root, { teamId: 'filter-me', limit: 50 })
    assert.equal(filtered.events.length, 1)
    assert.equal(filtered.stored, 1)
    assert.equal(filtered.truncated, false)
    assert.equal(filtered.events[0].callId, 'filtered')
    const newestTeam = readSecurityAudit(root, { teamId: 'newest-team', limit: 50 })
    assert.deepEqual(newestTeam.events.map(e => e.callId), ['newest'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('sandbox capability reporting is honest and member mode is applied only in hardened mode once per session', async () => {
  const services = { sandboxPolicy: {}, sandbox: { async describe() { return { runner: 'seatbelt', enforcement: 'full' } } }, fs: { sandboxMode: 'workspace-write' }, shell: { sandboxMode: 'read-only' } }
  const h = fakeHarness({ config: { mode: 'hardened', memberSandbox: 'read-only' }, services })
  try {
    const member = h.agent('m1')
    assert.equal(h.security.applyMemberSandbox(member), true)
    assert.equal(h.security.applyMemberSandbox(member), false)
    assert.deepEqual(member.session.events, [{ type: 'sandbox/mode', data: { mode: 'read-only' } }])
    appendSecurityAudit(h.root, { type: 'tool_allowed', mode: 'hardened', teamId: 'team-a', memberName: 'coder', sessionId: 'm1', callId: 'one', tool: 'read' })
    appendSecurityAudit(h.root, { type: 'tool_allowed', mode: 'hardened', teamId: 'team-a', memberName: 'coder', sessionId: 'm1', callId: 'two', tool: 'read' })
    appendSecurityAudit(h.root, { type: 'tool_allowed', mode: 'hardened', teamId: 'team-b', memberName: 'other', sessionId: 'm9', callId: 'other', tool: 'read' })
    let snapshot = await h.security.snapshot({ workspace: h.workspace, teamId: 'team-a', limit: 50 })
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.mode, 'hardened')
    assert.equal(snapshot.hardened, true)
    assert.deepEqual({ ...snapshot.sandbox }, { status: 'available', runner: 'seatbelt', enforcement: 'full', sandboxServiceMounted: true, sandboxPolicyServiceMounted: true, filesystemConfinementAvailable: true, shellConfinementAvailable: true, configuredMemberMode: 'read-only', guarantees: snapshot.sandbox.guarantees, note: snapshot.sandbox.note })
    assert.match(snapshot.sandbox.guarantees, /filesystem-only.*does not isolate network, processes/)
    assert.match(snapshot.sandbox.note, /no functional OS execution probe/)
    assert.deepEqual(snapshot.audit.events.map(e => e.callId), ['one', 'two'])
    assert.equal(snapshot.audit.stored, 2)
    assert.equal(snapshot.audit.truncated, false)
    assert.equal(snapshot.audit.teamOnly, true)
    assert.match(snapshot.audit.retention, /4 segments x 131072 bytes.*max 500 events/)
    assert.equal(snapshot.limitations.some(line => /Direct OS I\/O/.test(line)), true)
    snapshot = await h.security.snapshot({ workspace: h.workspace, teamId: 'team-a', limit: 1 })
    assert.deepEqual(snapshot.audit.events.map(e => e.callId), ['two'])
    assert.equal(snapshot.audit.stored, 2)
    assert.equal(snapshot.audit.truncated, true)
    services.sandbox = { async describe() { return undefined } }
    assert.equal((await h.security.snapshot({ workspace: h.workspace, teamId: 'team-a' })).sandbox.status, 'unavailable')
    services.sandbox = { async describe() { throw new Error('backend unavailable') } }
    assert.equal((await h.security.snapshot({ workspace: h.workspace, teamId: 'team-a' })).sandbox.status, 'error')
    delete services.sandbox
    delete services.sandboxPolicy
    const laterMember = h.agent('m2')
    assert.equal(h.security.applyMemberSandbox(laterMember), false)
    assert.deepEqual(laterMember.session.events, [])
    const unavailable = await h.security.snapshot({ workspace: h.workspace, teamId: 'team-a' })
    assert.equal(unavailable.sandbox.status, 'unavailable')
    assert.equal(unavailable.sandbox.sandboxServiceMounted, false)
    assert.equal(unavailable.sandbox.sandboxPolicyServiceMounted, false)
    assert.equal(unavailable.sandbox.filesystemConfinementAvailable, true)
    assert.equal(unavailable.sandbox.shellConfinementAvailable, true)
  } finally { h.dispose() }

  const standard = fakeHarness({ mode: 'standard', services: { sandboxPolicy: {} } })
  try {
    const member = standard.agent('m1')
    assert.equal(standard.security.applyMemberSandbox(member), false)
    assert.deepEqual(member.session.events, [])
    const snapshot = await standard.security.snapshot({ workspace: standard.workspace, teamId: 'team-a' })
    assert.equal(snapshot.mode, 'standard')
    assert.equal(snapshot.hardened, false)
    assert.equal(snapshot.sandbox.status, 'unavailable')
    assert.equal(standard.config.memberSandbox, 'workspace-write')
  } finally { standard.dispose() }
})

function routeHarness(getGate, handler) {
  const routes = []
  const raw = { register(route) { routes.push(route); return () => { const index = routes.indexOf(route); if (index >= 0) routes.splice(index, 1) } } }
  const server = authenticatedWebRoutes(raw, getGate)
  const dispose = handler(server)
  async function call(method, path, body) {
    const pathname = path.split('?')[0]
    const route = routes.find(item => item.kind === 'exact' && item.path === pathname)
    if (route === undefined) return { status: 404, json: { error: 'no route' }, text: '' }
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const req = Readable.from(payload)
    req.method = method
    req.url = path
    req.headers = {}
    const chunks = []
    let status = 0
    let headers = {}
    const res = {
      writeHead(code, extra = {}) { status = code; headers = { ...headers, ...extra }; return res },
      end(data) { if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data))) },
    }
    await route.handler(req, res, undefined)
    const text = Buffer.concat(chunks).toString('utf8')
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status, headers, text, json }
  }
  return { routes, call, dispose }
}

test('authenticated read-only security route validates scope and hides backend failures', async () => {
  const gate = { current: undefined }
  const inputs = []
  let warnings = 0
  let fail = false
  const target = { workspace: '/workspace-probe', stateRoot: '/workspace-probe/.agent-teams' }
  const runtime = { async securitySnapshot(input) {
    inputs.push(input)
    if (fail) throw new Error('C:/private/secret-host-path')
    return { ok: true, mode: 'hardened', limitUsed: input.limit ?? null }
  } }
  const harness = routeHarness(() => gate.current, server => server.register({
    kind: 'exact', path: SECURITY_ROUTE_PATH, handler: createSecurityRoute({
      runtime,
      resolveTeamTarget: (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'team-a' ? target : undefined,
      warn: () => { warnings += 1 },
    }),
  }))
  try {
    assert.equal(harness.routes.length, 1)
    assert.equal(harness.routes[0].path, '/plugins/dsh-agent-teams/security')
    assert.equal(SECURITY_ROUTE_PATH, '/plugins/dsh-agent-teams/security')
    assert.equal(harness.routes[0].kind, 'exact')
    assert.equal(harness.routes[0].auth, 'required')
    const path = `${SECURITY_ROUTE_PATH}?sessionId=captain-1&teamId=team-a`
    assert.equal((await harness.call('GET', path)).status, 503)
    gate.current = { requestRejection: () => 401 }
    assert.equal((await harness.call('GET', path)).status, 401)
    gate.current = { requestRejection: () => 403 }
    assert.equal((await harness.call('GET', path)).status, 403)
    assert.equal(inputs.length, 0)
    gate.current = { requestRejection: () => undefined }
    let response = await harness.call('GET', path)
    assert.equal(response.status, 200, response.text)
    assert.deepEqual(response.json, { ok: true, mode: 'hardened', limitUsed: 100 })
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.match(response.headers['content-type'], /application\/json/)
    assert.deepEqual(inputs, [{ workspace: target.workspace, teamId: 'team-a', limit: 100 }])
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      response = await harness.call(method, path, { limit: 10 })
      assert.equal(response.status, 405, method)
      assert.equal(response.json.code, 'method_not_allowed', method)
      assert.equal(response.headers.allow, 'GET', method)
    }
    for (const query of ['', '?sessionId=captain-1', '?teamId=team-a', '?sessionId=%20%20&teamId=team-a', '?sessionId=captain-1&teamId=%20']) {
      response = await harness.call('GET', SECURITY_ROUTE_PATH + query)
      assert.equal(response.status, 400, query)
      assert.equal(response.json.code, 'invalid_request', query)
    }
    for (const limit of ['0', '501', '-1', '1.5', 'abc', '999999', '', '%2010']) {
      response = await harness.call('GET', `${path}&limit=${limit}`)
      assert.equal(response.status, 400, limit)
      assert.equal(response.json.code, 'invalid_limit', limit)
    }
    response = await harness.call('GET', `${path}&limit=500`)
    assert.equal(response.status, 200, response.text)
    assert.equal(response.json.limitUsed, 500)
    response = await harness.call('GET', `${path}&limit=1`)
    assert.equal(response.status, 200, response.text)
    assert.equal(response.json.limitUsed, 1)
    response = await harness.call('GET', `${SECURITY_ROUTE_PATH}?sessionId=other&teamId=team-a`)
    assert.equal(response.status, 404)
    assert.equal(response.json.code, 'team_not_found')
    response = await harness.call('GET', `${SECURITY_ROUTE_PATH}?sessionId=captain-1&teamId=missing`)
    assert.equal(response.status, 404)
    fail = true
    response = await harness.call('GET', path)
    assert.equal(response.status, 500)
    assert.deepEqual(response.json, { error: 'security snapshot is unavailable', code: 'internal_error' })
    assert.equal(response.text.includes('secret-host-path'), false)
    assert.equal(warnings, 1)
    harness.dispose()
    assert.equal(harness.routes.length, 0)
  } finally { gate.current = undefined }
})
