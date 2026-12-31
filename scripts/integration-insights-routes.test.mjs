// t9 runtime integration contract: authenticated integration queue, advisory insights and audit verification.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir, initialRunningRuntimeControl } from '../lib/state.js'
import { canonicalTeamWorkspace } from '../lib/workspace-identity.js'
import { RuntimeOperations } from '../lib/runtime-operations.js'
import { IntegrationQueueError } from '../lib/integration-queue.js'
import { RuntimeOperationsError } from '../lib/runtime-operations.js'
import { RuntimeObservability } from '../lib/runtime-observability.js'
import { InsightsStore } from '../lib/team-insights.js'
import { appendSecurityAudit, verifySecurityAudit, auditFilePath } from '../lib/security-audit.js'
import { createIntegrationRoute, INTEGRATION_ROUTE_PATH, integrationErrorResponse } from '../lib/integration-routes.js'
import { createInsightsRoute, insightsStoreDir, INSIGHTS_ROUTE_PATH } from '../lib/insights-routes.js'
import { createAuditVerifyRoute, AUDIT_VERIFY_ROUTE_PATH } from '../lib/audit-verify-routes.js'

const AUTHOR = { name: 'Route Test Bot', email: 'route-bot@example.invalid' }
const FAST_LOCK = { acquireTimeoutMs: 5000, staleAfterMs: 2000, heartbeatMs: 250, pollMinMs: 10, pollMaxMs: 30 }
const FAST_QUEUE_LOCK = { acquireTimeoutMs: 5000, staleAfterMs: 2000, heartbeatMs: 250, pollMinMs: 10, pollMaxMs: 30 }
function cleanEnv(base) {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'; env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_AUTHOR_NAME = base; env.GIT_AUTHOR_EMAIL = 'fixture@example.invalid'; env.GIT_COMMITTER_NAME = base; env.GIT_COMMITTER_EMAIL = 'fixture@example.invalid'
  return env
}
const FIXTURE_ENV = cleanEnv('Route Fixture')
function git(cwd, args) { return execFileSync('git', args, { cwd, env: FIXTURE_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim() }

function responseObject() {
  const chunks = []; let status = 0, headers = {}
  const res = { writeHead(code, extra = {}) { status = code; headers = { ...headers, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])) }; return res }, end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) } }
  return { res, read() { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text) } catch { json = undefined } return { status, headers, text, json } } }
}
async function invoke(handler, method, url, body, peer) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method; req.url = url; req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  const holder = responseObject()
  await handler(req, holder.res, peer)
  return holder.read()
}
function harness() {
  let gate
  const routes = []
  const host = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate)
  async function call(method, url, body, peer) {
    const parsed = new URL(url, 'http://localhost')
    const route = routes.find(candidate => candidate.path === parsed.pathname)
    assert.ok(route, 'registered route for ' + parsed.pathname)
    assert.equal(route.auth, 'required')
    return await invoke(route.handler, method, url, body, peer)
  }
  return { routes, host, call, setGate(next) { gate = next } }
}

async function teamFixture(t, label, options = {}) {
  const workspace = canonicalTeamWorkspace(mkdtempSync(join(tmpdir(), 'agent-t9-' + label + '-')))
  const stateRoot = join(workspace, '.agent-teams')
  const now = 1_700_000_000_000
  const completed = options.completed === true
  const team = {
    id: 'alpha', name: 'Alpha', captainSessionId: 'captain-1', createdAt: now - 5000, phase: 'running', taskSeq: 1,
    runtimeControl: initialRunningRuntimeControl(now - 5000),
    members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now - 5000, status: 'working' }],
    tasks: [{ id: 't1', subject: 'Ship integration', status: completed ? 'completed' : 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: now - 5000, updatedAt: now, ...completed ? { completedAt: now } : {} }],
  }
  await createTeamDir(stateRoot, team)
  t.after(() => { try { rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* temp best effort */ } })
  return { workspace, stateRoot, team, now }
}
const OWNER = { principal: { kind: 'owner' } }

test('all three new authenticated surfaces share the owner gate and reject guests, aborted requests and unavailable auth', async (t) => {
  const f = await teamFixture(t, 'auth', { completed: true })
  const h = harness()
  const calls = []
  const runtime = new Proxy({}, { get: (_target, name) => async () => { calls.push(String(name)); return { enabled: false, generatedAtMs: f.now, items: [] } } })
  const observability = new RuntimeObservability({ traces: { enabled: true } }, { now: () => f.now, listRoots: () => [{ workspacePath: f.workspace, stateRoot: f.stateRoot }], warn: () => {} })
  t.after(() => observability.dispose())
  const resolveTeamTarget = async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined
  const deps = { resolveTeamTarget, warn: () => {} }
  h.host.register({ kind: 'exact', path: INTEGRATION_ROUTE_PATH, handler: createIntegrationRoute({ runtime, ...deps }) })
  h.host.register({ kind: 'exact', path: INSIGHTS_ROUTE_PATH, handler: createInsightsRoute({ observability, ...deps }) })
  h.host.register({ kind: 'exact', path: AUDIT_VERIFY_ROUTE_PATH, handler: createAuditVerifyRoute(deps) })
  const q = '?sessionId=captain-1&teamId=alpha'
  h.setGate(undefined)
  for (const path of [INTEGRATION_ROUTE_PATH, INSIGHTS_ROUTE_PATH, AUDIT_VERIFY_ROUTE_PATH]) {
    const r = await h.call('GET', path + q)
    assert.equal(r.status, 503, path); assert.equal(r.json.error, 'authentication unavailable'); assert.equal(r.headers['cache-control'], 'no-store')
  }
  h.setGate({ requestRejection: () => 401 })
  for (const path of [INTEGRATION_ROUTE_PATH, INSIGHTS_ROUTE_PATH, AUDIT_VERIFY_ROUTE_PATH]) assert.equal((await h.call('GET', path + q)).status, 401, path)
  h.setGate({ requestRejection: () => 403 })
  for (const path of [INTEGRATION_ROUTE_PATH, INSIGHTS_ROUTE_PATH, AUDIT_VERIFY_ROUTE_PATH]) assert.equal((await h.call('GET', path + q)).status, 403, path)
  assert.equal(calls.length, 0, 'rejected requests never reach runtime methods')
  h.setGate(undefined)
  for (const path of [INTEGRATION_ROUTE_PATH, INSIGHTS_ROUTE_PATH, AUDIT_VERIFY_ROUTE_PATH]) {
    const guest = await h.call('GET', path + q, undefined, { principal: { kind: 'guest' } })
    assert.equal(guest.status, 403, path); assert.equal(guest.json.error, 'forbidden')
  }
  const aborted = new AbortController(); aborted.abort()
  for (const path of [INTEGRATION_ROUTE_PATH, INSIGHTS_ROUTE_PATH, AUDIT_VERIFY_ROUTE_PATH]) assert.equal((await h.call('GET', path + q, undefined, { principal: { kind: 'owner' }, signal: aborted.signal })).status, 401, path)
  assert.equal(calls.length, 0)
  // Admitted owner peers work even when the gate is absent; old gates without a peer still pass through the wrapper.
  assert.equal((await h.call('GET', INTEGRATION_ROUTE_PATH + q, undefined, OWNER)).status, 200)
  assert.deepEqual(calls, ['integrationSnapshot'])
  const current = await h.call('GET', INSIGHTS_ROUTE_PATH + q, undefined, OWNER)
  assert.equal(current.status, 200); assert.equal(current.json.schema, 'agent-teams-insights-response'); assert.equal(current.json.readOnly, true)
  const audit = await h.call('GET', AUDIT_VERIFY_ROUTE_PATH + q, undefined, OWNER)
  assert.equal(audit.status, 200); assert.equal(audit.json.schema, 'agent-teams-security-audit-verification')
  h.setGate({ requestRejection: () => undefined })
  assert.equal((await h.call('GET', INTEGRATION_ROUTE_PATH + q)).status, 200)
  assert.equal((await h.call('GET', INSIGHTS_ROUTE_PATH + q)).status, 200)
  assert.equal((await h.call('GET', AUDIT_VERIFY_ROUTE_PATH + q)).status, 200)
  for (const r of [current, audit]) assert.equal(r.headers['cache-control'], 'no-store')
})

test('integration route validates fields before calling runtime, attributes approval to the owner, and maps errors without leaking internals', async () => {
  const calls = [], warnings = []
  let fail
  const result = { ok: true }
  const runtime = {}
  for (const name of ['integrationSnapshot', 'integrationEnqueue', 'integrationGet', 'integrationDiff', 'integrationDraft', 'integrationRefresh', 'integrationWithdraw', 'integrationPrepareProof', 'integrationApprove', 'integrationIntegrate']) runtime[name] = async input => { calls.push([name, input]); if (fail !== undefined) throw fail; return result }
  const handler = createIntegrationRoute({ runtime, resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: 'C:\\work\\alpha', stateRoot: 'C:\\work\\alpha\\.agent-teams' } : undefined, warn: m => warnings.push(m) })
  const base = INTEGRATION_ROUTE_PATH
  const q = base + '?sessionId=captain-1&teamId=alpha'
  for (const path of [base, base + '?teamId=alpha', base + '?sessionId=captain-1', base + '?sessionId=' + 'x'.repeat(257) + '&teamId=alpha', q + '&extra=1']) {
    const r = await invoke(handler, 'GET', path); assert.equal(r.status, 400, path); assert.equal(r.json.code, 'invalid_request'); assert.equal(r.headers['cache-control'], 'no-store')
  }
  assert.equal((await invoke(handler, 'GET', base + '?sessionId=guest&teamId=alpha')).status, 404)
  assert.equal((await invoke(handler, 'DELETE', q)).status, 405); const m = await invoke(handler, 'DELETE', q); assert.equal(m.headers.allow, 'GET, POST'); assert.equal(m.json.code, 'method_not_allowed')
  assert.equal((await invoke(handler, 'GET', q)).status, 200); assert.deepEqual(calls.pop(), ['integrationSnapshot', { workspace: 'C:\\work\\alpha', teamId: 'alpha' }])
  const post = body => invoke(handler, 'POST', base, { sessionId: 'captain-1', teamId: 'alpha', ...body }, { principal: { kind: 'owner' } })
  for (const bad of [undefined, 'not-json', [], { action: 'nuke' }, { action: 'approve_implicit' }, { action: 'enqueue' }, { action: 'enqueue', worktreeId: 'wt-1', title: 'ok', approver: 'mallory' }, { action: 'enqueue', worktreeId: '', title: 'ok' }, { action: 'enqueue', worktreeId: 'wt-1', title: 'x'.repeat(161) }, { action: 'enqueue', worktreeId: 'wt-1', title: 'ok', taskId: 7 }, { action: 'get' }, { action: 'get', itemId: '' }, { action: 'approve', itemId: 'iq-1', expectedRevision: 0 }, { action: 'approve', itemId: 'iq-1', expectedRevision: 1.5 }, { action: 'approve', itemId: 'iq-1', ttlMs: 999 }, { action: 'approve', itemId: 'iq-1', ttlMs: 86400001 }, { action: 'approve', itemId: 'iq-1', expectedHead: 'abc' }, { action: 'approve', itemId: 'iq-1', note: 'x'.repeat(1001) }, { action: 'integrate', itemId: 'iq-1' }, { action: 'withdraw', itemId: 'iq-1', force: true }]) {
    const r = await post(bad); assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.json.code, 'invalid_request')
  }
  assert.equal(calls.length, 0, 'invalid or extra fields never reach runtime')
  let r = await post({ action: 'enqueue', worktreeId: 'wt-1', title: 'Ship feature', taskId: 't1' })
  assert.equal(r.status, 200); assert.deepEqual(calls.pop(), ['integrationEnqueue', { workspace: 'C:\\work\\alpha', teamId: 'alpha', worktreeId: 'wt-1', title: 'Ship feature', taskId: 't1' }])
  for (const action of ['get', 'diff', 'draft', 'refresh', 'withdraw', 'prepare_proof']) { r = await post({ action, itemId: 'iq-1' }); assert.equal(r.status, 200, action); assert.deepEqual(calls.pop(), ['integration' + action.split('_').map(x => x[0].toUpperCase() + x.slice(1)).join(''), { workspace: 'C:\\work\\alpha', teamId: 'alpha', itemId: 'iq-1' }]) }
  const head = 'a'.repeat(40), baseCommit = 'b'.repeat(40), target = 'c'.repeat(40)
  r = await post({ action: 'approve', itemId: 'iq-1', expectedRevision: 2, expectedHead: head, expectedBase: baseCommit, expectedTargetCommit: target, ttlMs: 60000, note: 'reviewed' })
  assert.equal(r.status, 200); assert.deepEqual(calls.pop(), ['integrationApprove', { workspace: 'C:\\work\\alpha', teamId: 'alpha', itemId: 'iq-1', approver: 'owner', expectedRevision: 2, expectedHead: head, expectedBase: baseCommit, expectedTargetCommit: target, ttlMs: 60000, note: 'reviewed' }])
  r = await post({ action: 'integrate', itemId: 'iq-1', approvalId: 'apr-1' }); assert.equal(r.status, 200); assert.deepEqual(calls.pop(), ['integrationIntegrate', { workspace: 'C:\\work\\alpha', teamId: 'alpha', itemId: 'iq-1', approvalId: 'apr-1' }])
  for (const [error, status, code] of [[new RuntimeOperationsError('integration_not_found', 'not here', 404), 404, 'integration_not_found'], [new IntegrationQueueError('ITEM_NOT_FOUND', 'missing', { itemId: 'iq-1' }), 404, 'integration_item_not_found'], [new IntegrationQueueError('INVALID_REQUEST', 'bad request'), 400, 'integration_invalid_request'], [new IntegrationQueueError('STALE_REVIEW_BINDING', 'stale binding'), 409, 'integration_stale_review_binding'], [new IntegrationQueueError('APPROVAL_EXPIRED', 'expired'), 409, 'integration_approval_expired']]) {
    fail = error; r = await post({ action: 'get', itemId: 'iq-1' }); fail = undefined
    assert.equal(r.status, status, error.message); assert.equal(r.json.code, code); if (error.itemId !== undefined) assert.equal(r.json.itemId, 'iq-1'); assert.equal(r.headers['cache-control'], 'no-store')
  }
  fail = new Error('SECRET_TOKEN_INTERNAL_CHECK_OUTPUT C:\\private\\path')
  r = await post({ action: 'get', itemId: 'iq-1' }); fail = undefined
  assert.equal(r.status, 500); assert.deepEqual(r.json, { error: 'integration request failed', code: 'internal_error' }); assert.equal(r.text.includes('SECRET'), false); assert.equal(r.text.includes('private'), false)
  assert.equal(warnings.length, 1); assert.equal(warnings[0].includes('SECRET'), false)
  // Direct handler defense mirrors the wrapper without trusting a body-supplied actor.
  const guest = await invoke(handler, 'GET', q, undefined, { principal: { kind: 'guest' } }); assert.equal(guest.status, 403)
  const abort = new AbortController(); abort.abort(); assert.equal((await invoke(handler, 'GET', q, undefined, { principal: { kind: 'owner' }, signal: abort.signal })).status, 401)
})

test('integration HTTP flow is owner-attributed, proof-gated, explicit-approval-only, durable across restart, and cannot cross teams', async (t) => {
  const f = await teamFixture(t, 'git-lifecycle')
  git(f.workspace, ['init', '-b', 'main'])
  writeFileSync(join(f.workspace, '.git', 'info', 'exclude'), '.agent-teams/\n')
  git(f.workspace, ['config', 'user.name', AUTHOR.name])
  git(f.workspace, ['config', 'user.email', AUTHOR.email])
  git(f.workspace, ['config', 'commit.gpgsign', 'false'])
  git(f.workspace, ['config', 'core.autocrlf', 'false'])
  mkdirSync(join(f.workspace, 'src'), { recursive: true })
  writeFileSync(join(f.workspace, 'README.md'), '# Route fixture\n')
  writeFileSync(join(f.workspace, 'src', 'app.txt'), 'base\n')
  git(f.workspace, ['add', 'README.md', 'src/app.txt'])
  git(f.workspace, ['commit', '-m', 'base fixture'])
  const base = git(f.workspace, ['rev-parse', 'HEAD'])
  const clock = { now: f.now }
  const warnings = []
  const config = { stateDir: '.agent-teams', worktrees: { enabled: true, integration: { targetBranch: 'main', author: AUTHOR, repositoryLock: FAST_LOCK, queueLock: FAST_QUEUE_LOCK, maxCheckOutputChars: 200, checks: [{ name: 'feature exists', command: process.execPath, args: ['-e', "const fs=require('fs');if(!fs.readFileSync('src/feature.txt','utf8').includes('route feature'))process.exit(3);console.log('check passed')"] }] } } }
  const deps = { now: () => clock.now, async readTokenTotals() {}, async stopMember() {}, warn: message => warnings.push(message) }
  let ops = new RuntimeOperations(config, deps)
  t.after(() => ops.dispose())
  const provisioned = await ops.ensureMemberWorktree(f.workspace, f.team, { ...f.team.members[0], id: '' })
  const record = provisioned.record
  assert.equal(record.state, 'ready')
  writeFileSync(join(record.path, 'src', 'feature.txt'), 'route feature\n')
  const checkpoint = await ops.checkpointWorktree({ workspace: f.workspace, teamId: 'alpha', worktreeId: record.id, message: 'Add route feature' })
  assert.equal(checkpoint.committed, true)
  const head = checkpoint.headCommit
  assert.notEqual(head, base)
  const runtime = {
    integrationSnapshot: input => ops.integrationSnapshot(input), integrationEnqueue: input => ops.integrationEnqueue(input), integrationGet: input => ops.integrationGet(input), integrationDiff: input => ops.integrationDiff(input), integrationDraft: input => ops.integrationDraft(input), integrationRefresh: input => ops.integrationRefresh(input), integrationWithdraw: input => ops.integrationWithdraw(input), integrationPrepareProof: input => ops.integrationPrepareProof(input), integrationApprove: input => ops.integrationApprove(input), integrationIntegrate: input => ops.integrationIntegrate(input),
  }
  const h = harness()
  h.host.register({ kind: 'exact', path: INTEGRATION_ROUTE_PATH, handler: createIntegrationRoute({ runtime, resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined, warn: message => warnings.push(message) }) })
  const get = () => h.call('GET', INTEGRATION_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha', undefined, OWNER)
  const post = body => h.call('POST', INTEGRATION_ROUTE_PATH, { sessionId: 'captain-1', teamId: 'alpha', ...body }, OWNER)
  let r = await get(); assert.equal(r.status, 200, r.text); assert.equal(r.json.enabled, true); assert.equal(r.json.generatedAtMs, clock.now); assert.deepEqual(r.json.items, [])
  r = await post({ action: 'enqueue', worktreeId: 'wt-other-team', title: 'Forged worktree' }); assert.equal(r.status, 404); assert.equal(r.json.code, 'worktree_not_found')
  r = await post({ action: 'enqueue', worktreeId: record.id, title: 'Ship route feature', taskId: 't-missing' }); assert.equal(r.status, 404); assert.equal(r.json.code, 'task_not_found')
  r = await post({ action: 'enqueue', worktreeId: record.id, title: 'Ship route feature', taskId: 't1' }); assert.equal(r.status, 200)
  const item = r.json; assert.equal(item.status, 'queued'); assert.equal(item.agentId, JSON.stringify(['alpha', 'alice'])); assert.equal(item.taskId, 't1'); assert.equal(item.headCommit, head); assert.equal(item.approval, undefined)
  r = await post({ action: 'diff', itemId: item.id }); assert.equal(r.status, 200); assert.equal(r.json.digest, item.diffDigest); assert.match(r.json.diff, /\+route feature/); assert.equal(git(f.workspace, ['rev-parse', 'HEAD']), base, 'primary is untouched before integration')
  r = await post({ action: 'prepare_proof', itemId: item.id }); assert.equal(r.status, 200, r.text); assert.equal(r.json.status, 'proof_ready'); assert.equal(r.json.approval, undefined, 'proof never auto-approves'); assert.equal(r.json.proof.status, 'clean'); assert.equal(r.json.proof.checks[0].status, 'passed'); assert.equal(r.json.proof.reviewedHead, head); assert.equal(git(f.workspace, ['rev-parse', 'HEAD']), base)
  const proven = r.json
  r = await post({ action: 'draft', itemId: item.id }); assert.equal(r.status, 200, r.text); assert.equal(r.json.networkCreated, false); assert.equal(r.json.baseBranch, 'main'); assert.equal(r.json.testSummary.status, 'passed'); assert.match(r.json.body, /Ship route feature/); assert.match(r.json.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  r = await post({ action: 'approve', itemId: item.id, expectedRevision: proven.revision, expectedHead: base, expectedBase: base, expectedTargetCommit: base }); assert.equal(r.status, 409); assert.equal(r.json.code, 'integration_stale_review_binding')
  r = await post({ action: 'integrate', itemId: item.id, approvalId: 'apr-' + '0'.repeat(24) }); assert.equal(r.status, 409); assert.equal(r.json.code, 'integration_not_approved')
  r = await post({ action: 'approve', itemId: item.id, expectedRevision: proven.revision, expectedHead: head, expectedBase: base, expectedTargetCommit: base, ttlMs: 60000, note: 'owner reviewed proof', approver: 'captain' }); assert.equal(r.status, 400); assert.equal(r.json.code, 'invalid_request')
  r = await post({ action: 'approve', itemId: item.id, expectedRevision: proven.revision, expectedHead: head, expectedBase: base, expectedTargetCommit: base, ttlMs: 60000, note: 'owner reviewed proof' }); assert.equal(r.status, 200, r.text); assert.equal(r.json.approver, 'owner'); assert.equal(r.json.revision, proven.revision); assert.match(r.json.approvalId, /^apr-/)
  const approval = r.json
  assert.equal(git(f.workspace, ['rev-parse', 'HEAD']), base, 'approval alone does not integrate')
  r = await post({ action: 'integrate', itemId: item.id, approvalId: approval.approvalId }); assert.equal(r.status, 200, r.text); assert.equal(r.json.status, 'integrated'); assert.equal(r.json.integration.approvalId, approval.approvalId); assert.equal(r.json.integration.previousTargetCommit, base); assert.equal(r.json.integration.strategy, 'fast_forward_up_to_date'); assert.equal(r.json.integration.newTargetCommit, git(f.workspace, ['rev-parse', 'HEAD'])); assert.equal(readFileSync(join(f.workspace, 'src', 'feature.txt'), 'utf8').replace(/\r\n/g, '\n'), 'route feature\n')
  r = await post({ action: 'integrate', itemId: item.id, approvalId: approval.approvalId }); assert.notEqual(r.status, 200, 'an approval cannot be consumed twice'); assert.match(r.json.code, /^integration_/)
  r = await get(); assert.equal(r.json.items.length, 1); assert.equal(r.json.items[0].status, 'integrated'); assert.equal(r.json.items[0].integration.newTargetCommit, git(f.workspace, ['rev-parse', 'HEAD']))
  // Runtime restart: a fresh operations instance reads the same durable queue item.
  ops.dispose(); ops = new RuntimeOperations({ ...config, worktrees: { ...config.worktrees, integration: { ...config.worktrees.integration, checks: config.worktrees.integration.checks } } }, { ...deps, warn: message => warnings.push(message) })
  const restarted = await ops.integrationSnapshot({ workspace: f.workspace, teamId: 'alpha' })
  assert.equal(restarted.enabled, true); assert.equal(restarted.items.length, 1); assert.equal(restarted.items[0].id, item.id); assert.equal(restarted.items[0].status, 'integrated'); assert.equal(restarted.items[0].integration.approvalId, approval.approvalId)
  await createTeamDir(f.stateRoot, { ...f.team, id: 'beta', name: 'Beta', members: [], tasks: [] })
  await assert.rejects(() => ops.integrationGet({ workspace: f.workspace, teamId: 'beta', itemId: item.id }), error => error instanceof RuntimeOperationsError && error.code === 'integration_not_found' && error.status === 404)
  await assert.rejects(() => ops.integrationIntegrate({ workspace: f.workspace, teamId: 'beta', itemId: item.id, approvalId: approval.approvalId }), error => error instanceof RuntimeOperationsError && error.code === 'integration_not_found')
  await assert.rejects(() => ops.integrationEnqueue({ workspace: f.workspace, teamId: 'beta', worktreeId: record.id, title: 'Steal' }), error => error instanceof RuntimeOperationsError && error.code === 'worktree_not_found')
  assert.deepEqual(warnings, [])
})

test('insights current view is read-only and advisory; only explicit snapshot writes a checksummed team-scoped archive', async (t) => {
  const f = await teamFixture(t, 'insights', { completed: true })
  const warnings = [], roots = [{ workspacePath: f.workspace, stateRoot: f.stateRoot }]
  const observability = new RuntimeObservability({ traces: { enabled: true } }, { now: () => f.now, listRoots: () => roots, warn: message => warnings.push(message) })
  t.after(() => observability.dispose())
  const resolveTeamTarget = async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined
  const handler = createInsightsRoute({ observability, resolveTeamTarget, warn: message => warnings.push(message) })
  const base = INSIGHTS_ROUTE_PATH
  const q = base + '?sessionId=captain-1&teamId=alpha'
  const dir = insightsStoreDir(f.stateRoot, 'alpha')
  const archive = join(dir, 'insights.json')
  assert.notEqual(dir, insightsStoreDir(f.stateRoot, 'beta'), 'archive directories are team scoped')
  assert.equal(existsSync(dir), false)
  for (const path of [base, base + '?teamId=alpha', base + '?sessionId=captain-1&teamId=' + 'x'.repeat(257), q + '&unexpected=1', q + '&view=everything', q + '&minSamples=0', q + '&minSamples=1.5', q + '&minSamples=1000001', q + '&minSamples=abc', q + '&view=stored&minSamples=2']) {
    const r = await invoke(handler, 'GET', path, undefined, OWNER); assert.equal(r.status, 400, path); assert.equal(r.json.code, 'invalid_request'); assert.equal(r.headers['cache-control'], 'no-store')
  }
  let r = await invoke(handler, 'GET', base + '?sessionId=other&teamId=alpha', undefined, OWNER); assert.equal(r.status, 404); assert.equal(r.json.code, 'team_not_found')
  r = await invoke(handler, 'GET', q + '&view=stored', undefined, OWNER); assert.equal(r.status, 404); assert.equal(r.json.code, 'insights_not_saved'); assert.equal(r.json.record, undefined)
  r = await invoke(handler, 'DELETE', q, undefined, OWNER); assert.equal(r.status, 405); assert.equal(r.headers.allow, 'GET, POST'); assert.equal(r.json.code, 'method_not_allowed')
  const current = await invoke(handler, 'GET', q, undefined, OWNER)
  assert.equal(current.status, 200, current.text); assert.equal(current.json.schema, 'agent-teams-insights-response'); assert.equal(current.json.teamId, 'alpha'); assert.equal(current.json.archived, false); assert.equal(current.json.readOnly, true); assert.equal(current.json.advisoryOnly, true)
  assert.equal(current.json.report.schema, 'agent-teams-insights'); assert.equal(current.json.report.readOnly, true); assert.equal(current.json.report.advisoryOnly, true); assert.equal(current.json.report.summary.snapshotsSeen, 1); assert.equal(current.json.report.summary.snapshotsIncluded, 1); assert.equal(current.json.generatedAtMs, f.now); assert.equal(current.json.report.summary.runs, 1); assert.equal(current.json.report.summary.outcomes.completed, 1)
  assert.deepEqual(current.json.evidence, { tracing: { enabled: true, recordsScanned: 0, recordsUsed: 0, truncated: false }, usage: { enabled: false, requestsUsed: 0, costNotice: null }, ratesConfigured: false })
  assert.equal(existsSync(dir), false, 'reading a current report never creates the archive')
  let limited = await invoke(handler, 'GET', q + '&minSamples=2', undefined, OWNER); assert.equal(limited.status, 200, limited.text); assert.equal(limited.json.report.config.minSamples, 2)
  const badPost = body => invoke(handler, 'POST', base, { sessionId: 'captain-1', teamId: 'alpha', action: 'snapshot', ...body }, OWNER)
  r = await invoke(handler, 'POST', base, { sessionId: 'captain-1', teamId: 'alpha' }, OWNER); assert.equal(r.status, 400, 'POST must name the explicit snapshot action'); assert.equal(r.json.code, 'invalid_request')
  for (const bad of ['not-json', { action: 'save' }, { action: 'snapshot', path: 'C:\\elsewhere' }, { action: 'snapshot', minSamples: 0 }, { action: 'snapshot', minSamples: 1.2 }, { action: 'snapshot', minSamples: '10' }]) { r = await badPost(bad); assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal(r.json.code, 'invalid_request') }
  assert.equal(existsSync(dir), false, 'rejected writes leave no archive')
  r = await badPost({}); assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.schema, 'agent-teams-insights-snapshot'); assert.equal(r.json.teamId, 'alpha'); assert.equal(r.json.readOnlySource, true); assert.equal(r.json.advisoryOnly, true); assert.equal(r.json.revision, 1); assert.equal(r.json.savedAtMs, f.now); assert.equal(r.json.digest.algorithm, 'sha256'); assert.match(r.json.digest.value, /^[0-9a-f]{64}$/); assert.ok(r.json.bytes > 0); assert.equal(Object.hasOwn(r.json, 'path'), false)
  const savedDigest = r.json.digest.value
  assert.equal(existsSync(archive), true)
  const raw = readFileSync(archive, 'utf8')
  r = await invoke(handler, 'GET', q + '&view=stored', undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.schema, 'agent-teams-insights-stored'); assert.equal(r.json.teamId, 'alpha'); assert.equal(r.json.record.revision, 1); assert.equal(r.json.record.digest.algorithm, 'sha256'); assert.equal(r.json.record.digest.value, savedDigest); assert.equal(r.json.record.report.schema, 'agent-teams-insights'); assert.equal(r.json.record.report.summary.outcomes.completed, 1); assert.equal(r.json.record.report.advisoryOnly, true)
  r = await badPost({ minSamples: 2 }); assert.equal(r.status, 200, r.text); assert.equal(r.json.revision, 2); assert.equal(r.json.savedAtMs, f.now)
  r = await invoke(handler, 'GET', q + '&view=stored', undefined, OWNER); assert.equal(r.status, 200); assert.equal(r.json.record.report.config.minSamples, 2)
  const beforeTamper = readFileSync(archive, 'utf8')
  assert.notEqual(beforeTamper, raw)
  // Flip one hex digit inside the archive checksum; the integrity failure must be explicit and never overwrite.
  const tampered = beforeTamper.replace(/"value":"([0-9a-f])/, (_m, digit) => '"value":"' + (digit === '0' ? '1' : '0'))
  assert.notEqual(tampered, beforeTamper)
  writeFileSync(archive, tampered)
  r = await invoke(handler, 'GET', q + '&view=stored', undefined, OWNER); assert.equal(r.status, 409); assert.equal(r.json.code, 'insights_corrupt_store'); assert.equal(r.text.includes('private'), false); assert.equal(r.json.stack, undefined)
  r = await badPost({}); assert.equal(r.status, 409); assert.equal(r.json.code, 'insights_corrupt_store'); assert.equal(readFileSync(archive, 'utf8'), tampered, 'a corrupt archive is never silently replaced')
  assert.deepEqual(warnings, [])
})

test('security audit verification route is owner-only, read-only and reports chain integrity without exposing audit content', async (t) => {
  const f = await teamFixture(t, 'audit-verify')
  const warnings = []
  const handler = createAuditVerifyRoute({ resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined, warn: message => warnings.push(message) })
  const base = AUDIT_VERIFY_ROUTE_PATH, q = base + '?sessionId=captain-1&teamId=alpha'
  const file = auditFilePath(f.stateRoot)
  assert.equal(existsSync(file), false)
  let r = await invoke(handler, 'GET', q, undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.schema, 'agent-teams-security-audit-verification'); assert.equal(r.json.ok, true); assert.equal(r.json.status, 'empty'); assert.equal(r.json.algorithm, 'sha256'); assert.equal(r.json.verification.ok, true); assert.equal(existsSync(file), false, 'verification of an empty audit trail creates no files')
  for (const path of [base, base + '?teamId=alpha', q + '&extra=1', base + '?sessionId=captain-1&teamId=' + 'x'.repeat(257)]) { r = await invoke(handler, 'GET', path, undefined, OWNER); assert.equal(r.status, 400, path); assert.equal(r.json.code, 'invalid_request'); assert.equal(r.headers['cache-control'], 'no-store') }
  r = await invoke(handler, 'GET', base + '?sessionId=someone-else&teamId=alpha', undefined, OWNER); assert.equal(r.status, 404); assert.equal(r.json.code, 'team_not_found')
  const shared = 'audit-original-CONFIDENTIAL_REASON_91'
  appendSecurityAudit(f.stateRoot, { type: 'tool_allowed', mode: 'standard', teamId: 'alpha', memberName: 'alice', sessionId: 'child-a', callId: 'c1', tool: 'read', reason: shared })
  appendSecurityAudit(f.stateRoot, { type: 'tool_allowed', mode: 'standard', teamId: 'alpha', memberName: 'alice', sessionId: 'child-a', callId: 'c2', tool: 'read', reason: 'second reason' })
  const intactBytes = readFileSync(file, 'utf8')
  r = await invoke(handler, 'GET', q, undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.status, 'intact'); assert.equal(r.json.algorithm, 'sha256'); assert.equal(r.json.verification.records, 2); assert.equal(r.json.verification.chained, 2); assert.equal(r.json.verification.unchained, 0); assert.equal(r.json.verification.head.seq, 2); assert.match(r.json.verification.head.hash, /^[0-9a-f]{64}$/); assert.equal(r.text.includes('CONFIDENTIAL_REASON'), false, 'verification reports integrity metadata, not audit payloads'); assert.equal(r.text.includes('second reason'), false); assert.equal(readFileSync(file, 'utf8'), intactBytes)
  r = await invoke(handler, 'POST', base, { sessionId: 'captain-1', teamId: 'alpha' }, OWNER); assert.equal(r.status, 405); assert.equal(r.headers.allow, 'GET'); assert.equal(r.json.code, 'method_not_allowed')
  r = await invoke(handler, 'GET', q, undefined, { principal: { kind: 'guest' } }); assert.equal(r.status, 403); assert.equal(r.json.error, 'forbidden')
  const abort = new AbortController(); abort.abort(); r = await invoke(handler, 'GET', q, undefined, { principal: { kind: 'owner' }, signal: abort.signal }); assert.equal(r.status, 401); assert.equal(r.json.error, 'unauthorized')
  writeFileSync(file, intactBytes.replace('audit-original-CONFIDENTIAL_REASON_91', 'audit-modified-CONFIDENTIAL_REASON_91'))
  r = await invoke(handler, 'GET', q, undefined, OWNER); assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, false); assert.equal(r.json.status, 'tampered'); assert.equal(r.json.verification.ok, false); assert.ok(r.json.verification.issues.some(issue => issue.severity === 'tamper' && issue.code === 'hash_mismatch')); assert.equal(r.text.includes('CONFIDENTIAL_REASON'), false); assert.equal(r.headers['cache-control'], 'no-store')
  assert.deepEqual(warnings, [])
})
