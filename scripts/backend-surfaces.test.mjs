// v0.5.0 Backend surfaces A: authenticated mounts, template v2 HTTP, reports,
// global search and captain tools registered by the real plugin entrypoint.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile, readFile, symlink, readdir } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { Readable } from 'node:stream'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { apply as installAgentTeams } from '../lib/index.js'
import { createTeamDir, initialRunningRuntimeControl, readTeam } from '../lib/state.js'
import { canonicalTeamWorkspace } from '../lib/workspace-identity.js'
import { registerTemplateRoutes, TEMPLATE_ROUTES_PREFIX } from '../lib/template-routes.js'
import { createTemplate, updateTemplate, exportTemplatePackage, listTemplates, getTemplate } from '../lib/team-templates.js'
import { createReportRoutes, REPORT_ROUTE_PREFIX } from '../lib/report-routes.js'
import { createSearchRoutes, SEARCH_ROUTE_PATH } from '../lib/search-routes.js'
import { buildRecordedComparison, buildRecordedRunReport, buildRecordedScorecards, renderReport, recordedUsageInput, sha256Hex } from '../lib/report-runtime.js'
import { globalSearch, listRecordedTeamIds } from '../lib/global-search.js'
import { renderReportJson } from '../lib/team-reports.js'
import { archiveTeam } from '../lib/team-lifecycle.js'
import { TEAM_TOOL_NAMES, CAPTAIN_TOOL_NAMES, MEMBER_TOOL_NAMES } from '../lib/tool-names.js'

const OWNER = { principal: { kind: 'owner' } }
const GUEST = { principal: { kind: 'guest' } }
const ABORTED = { principal: { kind: 'owner' }, signal: AbortSignal.abort() }
const SHA_RE = /^[a-f0-9]{64}$/
const sha256 = value => createHash('sha256').update(value).digest('hex')

async function fixture(t, label = 't9') {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-' + label + '-'))
  const outside = await mkdtemp(join(tmpdir(), 'agent-' + label + '-outside-'))
  const stateRoot = join(workspace, '.agent-teams')
  t.after(async () => {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
    await rm(outside, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  })
  return { workspace, outside, stateRoot }
}

async function makeTeam(stateRoot, id, extra = {}) {
  const createdAt = 1000
  const team = {
    id, name: 'Team ' + id, captainSessionId: 'cap-t9', createdAt, phase: 'running', taskSeq: 3,
    runtimeControl: initialRunningRuntimeControl(createdAt),
    members: [{ id: 'mem-alice', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: createdAt, status: 'idle' }],
    tasks: [
      { id: 't1', subject: 'Ship searchable widget', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt, updatedAt: 2000, completedAt: 2000, output: 'Completed widget with retry hammer', changedPaths: ['src/widget.ts'] },
      { id: 't2', subject: 'Follow-up polish', status: 'pending', assignee: 'alice', dependencies: ['t1'], attempt: 0, createdAt, updatedAt: createdAt },
    ],
    ...extra,
  }
  await createTeamDir(stateRoot, team)
  return team
}

function responseObject() {
  const chunks = []
  return {
    status: 0, headers: {}, ended: false, body: Buffer.alloc(0),
    writeHead(status, headers = {}) { this.status = status; for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v; return this },
    end(chunk) { if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); if (!this.ended) { this.ended = true; this.body = Buffer.concat(chunks) } },
  }
}
/** Invoke a raw route handler with an in-memory request; no sockets are needed. */
async function invoke(handler, method, url, body, peer = OWNER) {
  const res = responseObject()
  const headers = {}
  let payload
  if (body !== undefined) {
    payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    headers['content-type'] = 'application/json'
    headers['content-length'] = String(payload.length)
  }
  const req = Readable.from(payload === undefined ? [] : [payload])
  req.method = method; req.url = url; req.headers = headers
  await handler(req, res, peer)
  const text = res.body.toString('utf8')
  let json
  try { json = JSON.parse(text) } catch { /* binary or empty body */ }
  return { status: res.status, headers: res.headers, body: res.body, text, json }
}
const routeMap = routes => new Map(routes.map(route => [route.path, route.handler]))
const qs = params => new URLSearchParams(params).toString()

function variableTemplate() {
  return {
    name: 'Variable Flow', goal: 'Ship {{deliverable}} for {{audience}}.', description: 'Deliver {{deliverable}} to {{audience}}.', protocol: 'Keep {{deliverable}} small.', taskPlanning: 'seed',
    members: [
      { name: 'builder', role: '{{role}}', provider: 'lab', model: 'coder', reasoning_effort: 'high', tool_policy: 'coder', executionPrompt: 'Implement {{deliverable}}.' },
      { name: 'checker', role: 'reviewer', executionPrompt: 'Review.' },
    ],
    tasks: [
      { id: 'impl', subject: 'Build {{deliverable}}', assignee: 'builder', kind: 'implementation', objective: 'Objective {{audience}}', inScope: ['src/'], verify: ['npm test'], acceptance: ['tests pass'] },
      { id: 'review', subject: 'Review', assignee: 'checker', dependencies: ['impl'], kind: 'review', reviewedTaskId: 'impl', objective: 'Check independently', acceptance: ['verdict recorded'] },
    ],
    variables: [
      { name: 'deliverable', type: 'string', description: 'What to deliver', required: true, minLength: 2, maxLength: 40 },
      { name: 'audience', type: 'enum', required: false, options: ['internal', 'external'], default: 'internal' },
      { name: 'role', type: 'string', required: false, default: 'builder' },
    ],
  }
}

test('template v2 HTTP routes expose variables preview/dry-run/revisions/diff/rollback/packages and pass variables to instantiate', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-t9-tpl-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }))
  const store = { path: join(dir, 'templates.json'), maxMembers: 8 }
  const original = variableTemplate()
  const created = await createTemplate(original, store)
  const id = created.id
  await updateTemplate(id, { ...original, goal: 'Ship {{deliverable}} for {{audience}} with verified care.' }, store)
  const routes = []
  const warnings = []
  const staged = []
  const captain = { id: 'cap-tpl' }
  const runtime = {
    async stageTeamFromTemplate(input) { staged.push(input); return { teamId: 'staged-flow', teamName: input.name ?? 'Variable Flow', templateId: input.templateId, templateVersion: 2, phase: 'staged', members: 2, tasks: 2 } },
    async snapshotTeamTemplate() { throw new Error('not part of this test') },
  }
  const dispose = registerTemplateRoutes({ register(route) { routes.push(route); return () => {} } }, runtime, { getCaptain: sessionId => sessionId === 'cap-tpl' ? captain : undefined, store }, { warn: message => warnings.push(message) })
  assert.equal(typeof dispose, 'function')
  const map = routeMap(routes)
  const base = TEMPLATE_ROUTES_PREFIX
  // The real host prefers exact routes over the prefix dispatcher registered at the same base.
  const exactBase = routes.find(route => route.kind === 'exact' && route.path === base)
  const prefixBase = routes.find(route => route.kind === 'prefix' && route.path === base)
  assert.ok(exactBase && prefixBase, 'both exact list/create and prefix item/action routes are registered')
  map.set(base, (req, res, peer) => (new URL(req.url, 'http://x').pathname === base ? exactBase.handler : prefixBase.handler)(req, res, peer))
  const listRes = await invoke(map.get(base), 'GET', base, undefined, undefined)
  assert.equal(listRes.status, 200); assert.ok(listRes.json.templates.some(item => item.id === id))
  // Preview renders declared variables in one pass without creating anything.
  const preview = await invoke(map.get(base), 'POST', base + '/' + id + '/preview', { variables: { deliverable: 'the portal' } })
  assert.equal(preview.status, 200, preview.text)
  assert.equal(preview.json.preview.templateId, id)
  assert.equal(preview.json.preview.ready, true)
  assert.equal(preview.json.preview.definition.goal, 'Ship the portal for internal with verified care.')
  assert.equal(preview.json.preview.definition.members[0].role, 'builder')
  assert.equal(preview.json.preview.definition.tasks[0].subject, 'Build the portal')
  // Missing required variables produce an unready preview with issues, never an exception or staged team.
  const missing = await invoke(map.get(base), 'POST', base + '/' + id + '/preview', {})
  assert.equal(missing.status, 200, missing.text); assert.equal(missing.json.preview.ready, false); assert.ok(missing.json.preview.issues.length > 0)
  // Preview bodies are bounded/whitelisted and variables must be a plain object.
  for (const bad of [{ variables: [] }, { variables: 'x' }, { variables: { deliverable: 'ok' }, extra: true }]) {
    const res = await invoke(map.get(base), 'POST', base + '/' + id + '/preview', bad); assert.equal(res.status, 400, JSON.stringify(bad)); assert.equal(res.json.code, 'invalid')
  }
  const dry = await invoke(map.get(base), 'POST', base + '/' + id + '/dry-run', { variables: { deliverable: 'the portal' } })
  assert.equal(dry.status, 200, dry.text)
  assert.equal(dry.json.estimate.estimate, true); assert.equal(dry.json.estimate.label, 'estimate'); assert.equal(dry.json.estimate.agents.count, 2); assert.equal(dry.json.estimate.tasks.count, 2); assert.ok(Array.isArray(dry.json.estimate.waves)); assert.ok(dry.json.estimate.cost !== undefined); assert.ok(dry.json.estimate.time !== undefined)
  const dryBad = await invoke(map.get(base), 'POST', base + '/' + id + '/dry-run', { variables: { deliverable: 'the portal' }, modelRates: 'free' }); assert.equal(dryBad.status, 400)
  const revs = await invoke(map.get(base), 'GET', base + '/' + id + '/revisions')
  assert.equal(revs.status, 200, revs.text); assert.equal(revs.json.templateId, id); assert.deepEqual(revs.json.revisions.map(item => item.version), [1, 2])
  const one = await invoke(map.get(base), 'GET', base + '/' + id + '/revisions/1')
  assert.equal(one.status, 200); assert.equal(one.json.version, 1); assert.equal(one.json.revision.version, 1)
  for (const bad of ['0', 'abc', '99']) { const res = await invoke(map.get(base), 'GET', base + '/' + id + '/revisions/' + bad); assert.ok(res.status === 400 || res.status === 404, bad + ' -> ' + res.status) }
  const diff = await invoke(map.get(base), 'GET', base + '/' + id + '/diff?from=1&to=2')
  assert.equal(diff.status, 200, diff.text); assert.equal(diff.json.diff.fromVersion, 1); assert.equal(diff.json.diff.toVersion, 2); assert.equal(diff.json.diff.identical, false); assert.ok(diff.json.diff.changes.length > 0)
  const diffBad = await invoke(map.get(base), 'GET', base + '/' + id + '/diff?from=1&to=2&extra=1'); assert.equal(diffBad.status, 400)
  // Rollback appends a new revision; history stays intact.
  const rolled = await invoke(map.get(base), 'POST', base + '/' + id + '/rollback', { version: 1, note: 'restore verified v1' })
  assert.equal(rolled.status, 200, rolled.text); assert.equal(rolled.json.rolledBack, true); assert.equal(rolled.json.template.version, 3); assert.equal(rolled.json.template.definition.goal, 'Ship {{deliverable}} for {{audience}}.')
  const immutable = await invoke(map.get(base), 'POST', base + '/builtin-research/rollback', { version: 1 }); assert.equal(immutable.status, 403); assert.equal(immutable.json.code, 'immutable')
  // Export → collision error → rename import. Response never leaks a raw exception.
  const exported = await invoke(map.get(base), 'GET', base + '/' + id + '/export')
  assert.equal(exported.status, 200, exported.text); assert.equal(exported.json.package.kind, 'agent-teams-template'); assert.equal(exported.json.package.packageVersion, 1)
  const conflict = await invoke(map.get(base), 'POST', base + '/import', { package: exported.json.package })
  assert.equal(conflict.status, 409, conflict.text); assert.equal(conflict.json.code, 'conflict')
  const imported = await invoke(map.get(base), 'POST', base + '/import', { package: exported.json.package, onCollision: 'rename' })
  assert.equal(imported.status, 200, imported.text); assert.equal(imported.json.result.action, 'renamed'); assert.equal(imported.json.result.template.id, id + '-imported')
  const badImport = await invoke(map.get(base), 'POST', base + '/import', { package: exported.json.package, onCollision: 'overwrite-everything' }); assert.equal(badImport.status, 400)
  const skipped = await invoke(map.get(base), 'POST', base + '/import', { package: exported.json.package, onCollision: 'skip' }); assert.equal(skipped.status, 200, skipped.text); assert.equal(skipped.json.result.action, 'skipped')
  // Instantiate forwards the validated plain variables object to the runtime (real staging is tested below).
  const inst = await invoke(map.get(base), 'POST', base + '/' + id + '/instantiate', { sessionId: 'cap-tpl', variables: { deliverable: 'the portal', audience: 'external' } })
  assert.equal(inst.status, 201, inst.text); assert.equal(inst.json.team_id, 'staged-flow'); assert.equal(inst.json.template_version, 2)
  assert.equal(staged.length, 1); assert.deepEqual(staged[0].variables, { deliverable: 'the portal', audience: 'external' }); assert.equal(staged[0].captain, captain)
  const badInst = await invoke(map.get(base), 'POST', base + '/' + id + '/instantiate', { sessionId: 'cap-tpl', variables: ['portal'] }); assert.equal(badInst.status, 400); assert.equal(staged.length, 1)
  const noCap = await invoke(map.get(base), 'POST', base + '/' + id + '/instantiate', { sessionId: 'missing', variables: { deliverable: 'portal' } }); assert.equal(noCap.status, 409); assert.equal(noCap.json.code, 'captain_unavailable'); assert.equal(staged.length, 1)
  // Wrong methods return 405 with an Allow header and never mutate.
  for (const [url, method, allow] of [[base + '/' + id + '/preview', 'GET', 'POST'], [base + '/' + id + '/revisions', 'POST', 'GET'], [base + '/' + id + '/rollback', 'GET', 'POST'], [base + '/import', 'GET', 'POST']]) {
    const res = await invoke(map.get(base), method, url); assert.equal(res.status, 405, url); assert.equal(res.headers.allow, allow)
  }
  assert.equal(warnings.length, 0, warnings.join('\n'))
})


test('recorded report adapters, views, exports, compare and scorecards stay read-only and honest', async t => {
  const { workspace, stateRoot } = await fixture(t, 'reports')
  await makeTeam(stateRoot, 'alpha', { tasks: [{ id: 't1', subject: 'Ship searchable widget', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt: 1000, updatedAt: 2000, completedAt: 2000, output: 'Completed widget with retry hammer', changedPaths: ['src/widget.ts'] }] })
  await makeTeam(stateRoot, 'beta', { name: 'Beta Polish', tasks: [{ id: 'b1', subject: 'Only beta task', status: 'pending', dependencies: [], attempt: 0, createdAt: 1000, updatedAt: 1000 }] })
  const direct = await buildRecordedRunReport(stateRoot, 'alpha', { now: 5000 })
  assert.equal(direct.report.schema, 'agent-teams-run-report')
  assert.equal(direct.lifecycleState, 'live')
  assert.equal(direct.digest.algorithm, 'sha256'); assert.equal(direct.digest.value, sha256Hex(direct.serialized)); assert.equal(direct.serialized, renderReportJson(direct.report))
  // The usage adapter filters by recorded team id and carries provenance only for actual usage.
  const usage = { schema: 'ignored', requests: [
    { requestId: 'req-a', teamId: 'alpha', model: 'deepseek-chat', source: 'actual', atMs: 1200, updatedAtMs: 1300, totalTokens: 30, memberId: 'alice', tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 }, provenance: { authority: 'host', event: 'assistant.usage', schemaVersion: 1 } },
    { requestId: 'req-est', teamId: 'alpha', model: 'deepseek-chat', source: 'estimate', atMs: 1400, updatedAtMs: 1400, totalTokens: 99, tokens: { input: 50, output: 49, cacheRead: 0, cacheWrite: 0 }, provenance: { authority: 'host', event: 'should.not.leak', schemaVersion: 1 } },
    { requestId: 'req-other', teamId: 'beta', model: 'deepseek-chat', source: 'actual', atMs: 1500, updatedAtMs: 1500, totalTokens: 5, tokens: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } },
  ] }
  const adapted = recordedUsageInput(usage, 'alpha')
  assert.deepEqual(adapted.requests.map(item => item.requestId), ['req-a', 'req-est'])
  assert.deepEqual(adapted.requests[0].provenance, { authority: 'host', event: 'assistant.usage', schemaVersion: 1 })
  assert.equal(adapted.requests[1].provenance, undefined)
  assert.equal(adapted.requests[1].source, 'estimate')
  assert.equal(recordedUsageInput(undefined, 'alpha'), undefined)
  const withUsage = await buildRecordedRunReport(stateRoot, 'alpha', { now: 5000, usageReport: usage, branch: 'feat/report' })
  assert.equal(withUsage.digest.value, sha256Hex(withUsage.serialized)); assert.notEqual(withUsage.digest.value, direct.digest.value)
  assert.ok(!withUsage.serialized.includes('req-other')); assert.ok(!withUsage.serialized.includes('should.not.leak'))

  const warnings = []; let explode = false
  const registered = []
  const hostDispose = { register(route) { registered.push(route); return () => {} } }
  // createReportRoutes returns routes, so use registerReportRoutes for one host and direct routes for auth failures.
  const { registerReportRoutes } = await import('../lib/report-routes.js')
  const unregister = registerReportRoutes(hostDispose, { resolveWorkspace: sessionId => { if (explode) throw new Error('disk offline secret=abc'); return sessionId === 'cap-t9' ? { workspace, stateRoot } : undefined }, usageReport: () => undefined, now: 5000, warn: message => warnings.push(message) })
  assert.equal(typeof unregister, 'function'); assert.equal(registered.length, 3); assert.ok(registered.every(route => route.kind === 'exact'))
  const map = routeMap(registered); const base = REPORT_ROUTE_PREFIX
  const reportUrl = base + '/report?' + qs({ sessionId: 'cap-t9', teamId: 'alpha' })
  const json = await invoke(map.get(base + '/report'), 'GET', reportUrl)
  assert.equal(json.status, 200, json.text); assert.equal(json.json.ok, true); assert.equal(json.json.teamId, 'alpha'); assert.equal(json.json.lifecycleState, 'live')
  assert.equal(json.json.kind, 'agent-teams-run-report'); assert.equal(json.json.report.schema, 'agent-teams-run-report'); assert.deepEqual(json.json.digest, direct.digest); assert.equal(json.headers['cache-control'], 'no-store'); assert.match(json.headers['content-type'], /application\/json/)
  const view = await invoke(map.get(base + '/report'), 'GET', base + '/report?' + qs({ sessionId: 'cap-t9', teamId: 'alpha', format: 'view' }))
  assert.equal(view.status, 200, view.text); assert.equal(view.json.kind, 'agent-teams-run-report'); assert.equal(view.json.view.schema, 'agent-teams-report-view'); assert.equal(view.json.pdf.producedByEngine, false); assert.equal(typeof view.json.pdf.note, 'string'); assert.equal(view.json.report, undefined)
  const markdown = await invoke(map.get(base + '/report'), 'GET', base + '/report?' + qs({ sessionId: 'cap-t9', teamId: 'alpha', format: 'markdown' }))
  assert.equal(markdown.status, 200, markdown.text); assert.equal(typeof markdown.json.markdown, 'string'); assert.match(markdown.json.markdown, /^# /); assert.ok(markdown.json.markdown.includes('Team alpha'))
  const exp = await invoke(map.get(base + '/report'), 'GET', base + '/report?' + qs({ sessionId: 'cap-t9', teamId: 'alpha', format: 'export' }))
  assert.equal(exp.status, 200, exp.text); assert.equal(exp.json.exports.json, direct.serialized); assert.equal(exp.json.exports.digest.value, sha256Hex(exp.json.exports.json)); assert.equal(exp.json.exports.pdf.producedByEngine, false); assert.match(exp.json.exports.markdown, /^# /)
  for (const [handler, peer, status] of [[json, GUEST, 403], [json, ABORTED, 401]]) { const denied = await invoke(map.get(base + '/report'), 'GET', reportUrl, undefined, peer); assert.equal(denied.status, status); assert.equal(denied.json.code, status === 403 ? 'forbidden' : 'unauthorized') }
  // Wrong methods and bad bounds never execute a report.
  const wrong = await invoke(map.get(base + '/report'), 'POST', reportUrl); assert.equal(wrong.status, 405); assert.equal(wrong.headers.allow, 'GET')
  for (const query of [{ sessionId: 'cap-t9', teamId: 'alpha', format: 'pdf' }, { sessionId: 'cap-t9', teamId: 'alpha', extra: '1' }, { sessionId: 'cap-t9', teamId: 'alpha', asOf: '1.5' }, { sessionId: 'cap-t9', teamId: '../alpha' }]) {
    const bad = await invoke(map.get(base + '/report'), 'GET', base + '/report?' + qs(query)); assert.equal(bad.status, 400, JSON.stringify(query)); assert.equal(bad.json.code, 'invalid_request')
  }
  const missing = await invoke(map.get(base + '/report'), 'GET', base + '/report?' + qs({ sessionId: 'cap-t9', teamId: 'ghost' })); assert.equal(missing.status, 404); assert.equal(missing.json.code, 'not_found')
  const unknownWorkspace = await invoke(map.get(base + '/report'), 'GET', base + '/report?' + qs({ sessionId: 'nobody', teamId: 'alpha' })); assert.equal(unknownWorkspace.status, 404); assert.equal(unknownWorkspace.json.code, 'workspace_not_found')
  // Archived state remains reportable and the digest of the same immutable facts is unchanged.
  await archiveTeam(stateRoot, 'alpha', { now: 5100, actor: 'tests' })
  const archived = await invoke(map.get(base + '/report'), 'GET', reportUrl)
  assert.equal(archived.status, 200, archived.text); assert.equal(archived.json.lifecycleState, 'archived'); assert.deepEqual(archived.json.digest, direct.digest)
  // Compare uses recorded state for both sides and deterministic labels.
  const cmp = await invoke(map.get(base + '/compare'), 'GET', base + '/compare?' + qs({ sessionId: 'cap-t9', baselineTeamId: 'alpha', candidateTeamId: 'beta', baselineLabel: 'before', candidateLabel: 'after' }))
  assert.equal(cmp.status, 200, cmp.text); assert.equal(cmp.json.ok, true); assert.equal(cmp.json.kind, 'agent-teams-run-comparison'); assert.equal(cmp.json.baselineLifecycleState, 'archived'); assert.equal(cmp.json.candidateLifecycleState, 'live')
  const directCmp = await buildRecordedComparison(stateRoot, 'alpha', 'beta', { now: 5000, baselineLabel: 'before', candidateLabel: 'after' })
  assert.deepEqual(cmp.json.digest, directCmp.digest); assert.equal(cmp.json.report.schema, 'agent-teams-run-comparison')
  const badCmp = await invoke(map.get(base + '/compare'), 'GET', base + '/compare?' + qs({ sessionId: 'cap-t9', baselineTeamId: 'alpha', candidateTeamId: 'alpha', format: 'zip' })); assert.equal(badCmp.status, 400)
  // Scorecards aggregate only explicitly selected or discovered recorded teams.
  const scores = await invoke(map.get(base + '/scorecards'), 'GET', base + '/scorecards?' + qs({ sessionId: 'cap-t9', teamIds: 'alpha,beta', minSamples: '1' }))
  assert.equal(scores.status, 200, scores.text); assert.equal(scores.json.kind, 'agent-teams-scorecards'); assert.deepEqual(scores.json.teamIds, ['alpha', 'beta']); assert.equal(scores.json.report.runCount, 2); assert.equal(scores.json.selectedByWorkspace, false)
  const directScores = await buildRecordedScorecards(stateRoot, ['alpha', 'beta'], { now: 5000, minSamples: 1 })
  assert.deepEqual(scores.json.digest, directScores.digest)
  const discovered = await invoke(map.get(base + '/scorecards'), 'GET', base + '/scorecards?' + qs({ sessionId: 'cap-t9' }))
  assert.equal(discovered.status, 200, discovered.text); assert.equal(discovered.json.selectedByWorkspace, true); assert.deepEqual([...discovered.json.teamIds].sort(), ['alpha', 'beta']); assert.deepEqual(discovered.json.lifecycleStates, { alpha: 'archived', beta: 'live' })
  const badScores = await invoke(map.get(base + '/scorecards'), 'GET', base + '/scorecards?' + qs({ sessionId: 'cap-t9', teamIds: '' })); assert.equal(badScores.status, 400)
  // Unexpected failures are logged without their raw message leaking to the caller.
  explode = true
  const broken = await invoke(map.get(base + '/report'), 'GET', reportUrl)
  assert.equal(broken.status, 500); assert.deepEqual(broken.json, { error: 'report request failed', code: 'internal_error' }); assert.ok(warnings.some(message => message.includes('agent-teams: report route failed:'))); assert.ok(!JSON.stringify(broken.json).includes('secret=abc'))
  assert.deepEqual(await listRecordedTeamIds(stateRoot).then(result => result.teamIds.sort()), ['alpha', 'beta'])
})


test('global search covers live/archived teams, tasks, messages and errors with redaction, bounds and owner scope', async t => {
  const { workspace, outside, stateRoot } = await fixture(t, 'search')
  await makeTeam(stateRoot, 'alpha', { tasks: [{ id: 't1', subject: 'Ship searchable widget', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt: 1000, updatedAt: 2000, completedAt: 2000, output: 'Completed widget with retry hammer', changedPaths: ['src/widget.ts'] }] })
  await makeTeam(stateRoot, 'beta', { name: 'Nebula Archive', tasks: [] })
  await archiveTeam(stateRoot, 'beta', { now: 4000, actor: 'tests' })
  const gammaTask = { id: 'g1', subject: 'Recover gamma', status: 'failed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'g-att', retryReason: 'Nebula retry token=supersecretvalue', retryCode: 'E_PROVIDER', createdAt: 1000, updatedAt: 2500, findings: [{ id: 'f1', severity: 'high', resolved: false, problem: 'Nebula unresolved Authorization: Bearer abcdefghijklmnop1234', requiredFix: 'Rotate the exposed credential and redact diagnostics' }, { id: 'f2', severity: 'low', resolved: true, problem: 'Nebula resolved finding hidden', requiredFix: 'Already addressed' }] }
  await makeTeam(stateRoot, 'gamma', { name: 'Gamma Reports', description: 'Nebula reporting workspace', members: [{ id: 'mem-alice', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle', lastError: 'Nebula member failure api_key=supersecretvalue' }], tasks: [gammaTask] })
  await mkdir(join(stateRoot, 'alpha', 'inbox'), { recursive: true })
  const messages = [
    { id: 'msg-1', from: 'alice', to: 'cap-t9', ts: 1500, content: 'Deploy Nebula token Authorization: Bearer abcdefghijklmnop1234 done' },
    { id: 'msg-2', from: 'bob', to: 'alice', ts: 1600, content: 'Second nebula note plain' },
  ]
  await writeFile(join(stateRoot, 'alpha', 'inbox', 'messages.jsonl'), messages.map(item => JSON.stringify(item)).join('\n') + '\nnot-json\n', 'utf8')
  const all = await globalSearch(stateRoot, 'NEBULA')
  assert.equal(all.ok, true); assert.equal(all.query.literalCaseInsensitive, true); assert.equal(all.query.ownerScoped, false); assert.equal(all.query.limit, 20)
  assert.ok(all.items.some(item => item.type === 'message' && item.id === 'msg-1')); assert.equal(all.items.filter(item => item.type === 'message').length, 2)
  const msg = all.items.find(item => item.id === 'msg-1'); assert.equal(msg.teamId, 'alpha'); assert.equal(msg.lifecycleState, 'live'); assert.equal(msg.from, 'alice'); assert.equal(msg.to, 'cap-t9'); assert.equal(msg.taskId, undefined)
  assert.ok(!msg.snippet.includes('abcdefghijklmnop1234')); assert.ok(msg.snippet.toLowerCase().includes('nebula')); assert.ok(all.items.some(item => item.type === 'team' && item.teamId === 'beta' && item.lifecycleState === 'archived'))
  const errors = all.items.filter(item => item.type === 'error'); assert.ok(errors.some(item => item.id === 'member:alice:lastError')); assert.ok(errors.some(item => item.id === 'task:g1:retryReason')); assert.ok(errors.some(item => item.id === 'task:g1:finding:f1')); assert.ok(!errors.some(item => item.id === 'task:g1:finding:f2'))
  for (const item of errors) { assert.ok(!item.snippet.includes('supersecretvalue'), item.id); assert.ok(!item.snippet.includes('abcdefghijklmnop1234'), item.id); assert.ok(item.snippet.length <= 241) }
  assert.equal(all.diagnostics.malformedRecords, 1)
  // Type filters, literal query, pagination and owner scope are independent and deterministic.
  const onlyMessages = await globalSearch(stateRoot, 'nebula', { types: ['message'] }); assert.equal(onlyMessages.totalMatched, 2); assert.ok(onlyMessages.items.every(item => item.type === 'message'))
  const page1 = await globalSearch(stateRoot, 'nebula', { limit: 3, offset: 0 }); const page2 = await globalSearch(stateRoot, 'nebula', { limit: 3, offset: 3 })
  assert.equal(page1.count, 3); assert.equal(page1.hasMore, true); assert.equal(page1.totalMatched, all.totalMatched); assert.equal(page1.totalMatched, page2.totalMatched)
  assert.ok(page2.items.every(item => !page1.items.some(first => first.type === item.type && first.id === item.id && first.teamId === item.teamId)))
  const scoped = await globalSearch(stateRoot, 'nebula', { ownerSessionId: 'another-captain' }); assert.equal(scoped.totalMatched, 0); assert.equal(scoped.query.ownerScoped, true)
  const own = await globalSearch(stateRoot, 'nebula', { ownerSessionId: 'cap-t9' }); assert.equal(own.totalMatched, all.totalMatched)
  for (const [query, options] of [['', {}], ['x'.repeat(201), {}], ['bad\u0000query', {}], ['nebula', { limit: 0 }], ['nebula', { limit: 51 }], ['nebula', { offset: -1 }], ['nebula', { offset: 10001 }], ['nebula', { types: ['files'] }], ['nebula', { teamId: '../alpha' }]]) {
    await assert.rejects(globalSearch(stateRoot, query, options), error => error.code === 'invalid_request' && error.status === 400)
  }
  // An inbox junction pointing outside the team is never read.
  await makeTeam(stateRoot, 'omega')
  await mkdir(join(outside, 'inbox'), { recursive: true })
  await writeFile(join(outside, 'inbox', 'escape.jsonl'), JSON.stringify({ id: 'escape-1', from: 'mallory', to: 'alice', ts: 1700, content: 'Nebula escape outside breach' }) + '\n', 'utf8')
  await rm(join(stateRoot, 'omega', 'inbox'), { recursive: true, force: true })
  await symlink(join(outside, 'inbox'), join(stateRoot, 'omega', 'inbox'), 'junction')
  const escaped = await globalSearch(stateRoot, 'outside breach')
  assert.equal(escaped.totalMatched, 0, JSON.stringify(escaped.items)); assert.ok(escaped.diagnostics.warnings.includes('skipped inbox resolving outside the team directory'))
  const recorded = await listRecordedTeamIds(stateRoot); assert.ok(recorded.teamIds.includes('alpha') && recorded.teamIds.includes('beta') && recorded.teamIds.includes('gamma')); assert.equal(recorded.truncated, false)

  const warnings = []; let explode = false; const registered = []
  const { registerSearchRoutes } = await import('../lib/search-routes.js')
  const dispose = registerSearchRoutes({ register(route) { registered.push(route); return () => {} } }, { resolveWorkspace: sessionId => { if (explode) throw new Error('search disk offline secret=xyz'); return sessionId === 'cap-t9' ? { workspace, stateRoot } : undefined }, warn: message => warnings.push(message) })
  assert.equal(typeof dispose, 'function'); assert.equal(registered.length, 1); assert.equal(registered[0].path, SEARCH_ROUTE_PATH); assert.equal(registered[0].kind, 'exact')
  const handler = registered[0].handler
  const search = async (params, peer = OWNER, method = 'GET') => invoke(handler, method, SEARCH_ROUTE_PATH + '?' + qs(params), undefined, peer)
  const res = await search({ sessionId: 'cap-t9', q: 'Nebula', types: 'messages,errors', limit: '2' })
  assert.equal(res.status, 200, res.text); assert.equal(res.json.ok, true); assert.equal(res.json.workspace, workspace); assert.deepEqual(res.json.query.types, ['message', 'error']); assert.deepEqual(res.json.query.types, ['message', 'error']); assert.equal(res.json.count, 2); assert.ok(res.json.items.every(item => item.type === 'message' || item.type === 'error')); assert.equal(res.json.query.ownerScoped, false); assert.equal(res.headers['cache-control'], 'no-store'); assert.match(res.headers['content-type'], /application\/json/)
  assert.ok(!res.text.includes('supersecretvalue'))
  const filterRes = await search({ sessionId: 'cap-t9', q: 'nebula', teamId: 'alpha', types: 'messages', limit: '10', offset: '0' }); assert.equal(filterRes.status, 200, filterRes.text); assert.equal(filterRes.json.totalMatched, 2); assert.ok(filterRes.json.items.every(item => item.teamId === 'alpha' && item.type === 'message'))
  assert.equal((await search({ sessionId: 'cap-t9', q: 'nebula' }, GUEST)).status, 403); assert.equal((await search({ sessionId: 'cap-t9', q: 'nebula' }, ABORTED)).status, 401)
  assert.equal((await search({ sessionId: 'cap-t9', q: 'nebula' }, OWNER, 'POST')).status, 405); assert.equal((await search({ sessionId: 'cap-t9', q: 'nebula' }, OWNER, 'POST')).headers.allow, 'GET')
  for (const params of [{ sessionId: 'cap-t9' }, { sessionId: 'cap-t9', q: '' }, { sessionId: 'cap-t9', q: 'nebula', types: 'teams,bogus' }, { sessionId: 'cap-t9', q: 'nebula', limit: '0' }, { sessionId: 'cap-t9', q: 'nebula', limit: '51' }, { sessionId: 'cap-t9', q: 'nebula', offset: '10001' }, { sessionId: 'cap-t9', q: 'nebula', extra: '1' }, { sessionId: 'cap-t9', q: 'nebula', teamId: '../alpha' }]) {
    const bad = await search(params); assert.equal(bad.status, 400, JSON.stringify(params) + ' ' + bad.text); assert.equal(bad.json.code, 'invalid_request')
  }
  const noWorkspace = await search({ sessionId: 'nobody', q: 'nebula' }); assert.equal(noWorkspace.status, 404); assert.equal(noWorkspace.json.code, 'workspace_not_found')
  explode = true
  const broken = await search({ sessionId: 'cap-t9', q: 'nebula' })
  assert.equal(broken.status, 500); assert.deepEqual(broken.json, { error: 'search request failed', code: 'internal_error' }); assert.ok(warnings.some(message => message.startsWith('agent-teams: global search route failed:'))); assert.ok(!broken.text.includes('secret=xyz'))
})

// ---------------------------------------------------------------------------
// Installed plugin: real authenticatedWebRoutes mounts + registered tools.
// The server is a loopback HTTP server over the test's fake webServer routes;
// host services (agents/llm/tools) are synthetic doubles, not a real desktop.
// ---------------------------------------------------------------------------
test('installed plugin mounts lifecycle/shared/reports/search behind authenticatedWebRoutes and registers captain-only surface tools', async t => {
  const f = await fixture(t, 't9-installed')
  const routes = new Map()
  const registeredRoutes = []
  const toolDefs = new Map()
  let allowRequest = false
  let simulatedPeer = OWNER
  const createdAt = 1000
  await makeTeam(f.stateRoot, 'acme')
  await makeTeam(f.stateRoot, 'quiet', {
    taskSeq: 1,
    tasks: [{ id: 'q1', subject: 'Quiet completed job', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-q1', createdAt, updatedAt: 2000, completedAt: 2000 }],
  })
  const events = []
  const model = { provider: 'deepseek-official', model: 'deepseek-chat' }
  const captain = {
    id: 'cap-t9', status: 'idle', options: model,
    session: {
      header: { cwd: f.workspace, seedLength: 0 }, events,
      requestHeader: () => ({ config: model }),
      append(type, data) { events.push({ type, data }) },
    },
    model: { current: () => model, select() {} },
    cancel() { this.status = 'idle' }, steer() {}, whenIdle: async () => {},
  }
  const ctx = new Context()
  // The installed runtime expects real agents to carry a Cordis fiber context.
  captain.ctx = ctx.extend()
  ctx.provide('agents', { get: id => (id === 'cap-t9' ? captain : undefined), list: () => [captain] })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('tools', {
    register(def) { toolDefs.set(def.name, def); return () => { toolDefs.delete(def.name) } },
    list: () => [...toolDefs.values()],
  })
  ctx.provide('systemPrompt', { section: () => () => {}, getSectionOrder: () => 10 })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    resolveCallConfig: async ({ provider, model: chosen, reasoningEffort }) => ({ provider, model: chosen, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }),
  })
  ctx.provide('subagents', {
    rootOf: caller => caller,
    prompt: async () => 'msg-ok',
    selectModel: async (_id, selection) => selection,
    manager: { resident: new Map(), deliverToMember: async () => 'msg-ok', dispose: async () => {} },
  })
  ctx.provide('compaction', { compactNow: async () => {} })
  ctx.provide('workspace', { list: () => [{ title: 'demo', path: f.workspace, sessionIds: ['cap-t9'] }] })
  ctx.provide('connection', { requestRejection: () => (allowRequest ? undefined : 401) })
  ctx.provide('webServer', {
    register(route) {
      registeredRoutes.push(route)
      // Real hosts prefer an exact route over a prefix dispatcher at the same path (templates registers both).
      const existing = routes.get(route.path)
      if (!(existing?.kind === 'exact' && route.kind === 'prefix')) routes.set(route.path, route)
      return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
    },
  })

  let server
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve))
  })
  installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false, maxMembers: 8 })
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route = routes.get(pathname)
    if (!route) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'route not mounted', code: 'not_found' })); return }
    Promise.resolve(route.handler(req, res, simulatedPeer)).catch(error => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const hit = async (method, path, body, peer = OWNER) => {
    // null models an older host that passes no admitted peer and relies on connection.requestRejection.
    simulatedPeer = peer === null ? undefined : peer
    const response = await fetch(base + path, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    const text = bytes.toString('utf8')
    let json
    try { json = JSON.parse(text) } catch { /* binary or empty */ }
    return { status: response.status, headers: response.headers, bytes, text, json }
  }

  const prefix = '/plugins/dsh-agent-teams'
  const expectedPaths = [
    prefix + '/lifecycle/team', prefix + '/lifecycle/storage', prefix + '/lifecycle/retention', prefix + '/lifecycle/actions',
    prefix + '/shared/workspace', prefix + '/shared/artifacts', prefix + '/shared/artifact', prefix + '/shared/artifact-preview', prefix + '/shared/handoff', prefix + '/shared/replay', prefix + '/shared/actions',
    prefix + '/reports/report', prefix + '/reports/compare', prefix + '/reports/scorecards',
    prefix + '/search', prefix + '/templates',
  ]
  for (const path of expectedPaths) {
    assert.ok(registeredRoutes.some(route => route.path === path), 'expected mounted route ' + path)
  }
  assert.ok(registeredRoutes.length > expectedPaths.length, 'templates registers both an exact list route and a prefix dispatcher')
  for (const route of registeredRoutes) assert.equal(route.auth, 'required', 'route ' + route.path + ' (' + route.kind + ') must require host authentication')

  // Every advertised team tool is registered by the installed plugin; the
  // new surface tools are captain-only and never member tools.
  for (const name of TEAM_TOOL_NAMES) assert.ok(toolDefs.has(name), 'missing registered tool ' + name)
  assert.equal(toolDefs.size >= TEAM_TOOL_NAMES.length, true)
  const newTools = ['agent_teams_lifecycle', 'agent_teams_retention', 'agent_teams_storage', 'agent_teams_notes', 'agent_teams_artifacts', 'agent_teams_handoff', 'agent_teams_template_preview', 'agent_teams_template_versions', 'agent_teams_template_package', 'agent_teams_team_report', 'agent_teams_compare_reports', 'agent_teams_team_scorecards', 'agent_teams_search']
  assert.equal(newTools.length, 13)
  for (const name of newTools) {
    assert.ok(CAPTAIN_TOOL_NAMES.includes(name), name + ' advertised to captain')
    assert.equal(MEMBER_TOOL_NAMES.includes(name), false, name + ' must not be advertised to members')
    assert.ok(toolDefs.has(name), name + ' registered')
  }

  // Host gate first: when authentication is not admitted the mounted
  // handler is never reached. Then admitted guest and aborted peers are
  // rejected by the route-level authorizer across every new route family.
  allowRequest = false
  let response = await hit('GET', prefix + '/lifecycle/team?sessionId=cap-t9&teamId=acme', undefined, null)
  assert.equal(response.status, 401)
  assert.match(response.text, /unauthorized/)
  allowRequest = true
  for (const path of ['/lifecycle/team?sessionId=cap-t9&teamId=acme', '/shared/workspace?sessionId=cap-t9&teamId=acme', '/reports/report?sessionId=cap-t9&teamId=acme', '/search?sessionId=cap-t9&q=widget', '/templates']) {
    response = await hit('GET', prefix + path, undefined, GUEST)
    assert.equal(response.status, 403, 'guest must be forbidden at ' + path)
    assert.equal(response.json.error, 'forbidden')
    response = await hit('GET', prefix + path, undefined, ABORTED)
    assert.equal(response.status, 401, 'aborted peer must be unauthorized at ' + path)
  }
  response = await hit('POST', prefix + '/shared/actions', { action: 'note_add', sessionId: 'cap-t9', teamId: 'acme', title: 'Guest attempt', body: 'must not land' }, GUEST)
  assert.equal(response.status, 403)
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'rename', sessionId: 'cap-t9', teamId: 'acme', name: 'Guest rename' }, GUEST)
  assert.equal(response.status, 403)

  // Lifecycle: reads and CSRF-safe JSON mutation through the mounted adapter.
  response = await hit('GET', prefix + '/lifecycle/team?sessionId=cap-t9&teamId=acme')
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.workspace, f.workspace)
  assert.equal(response.json.team.teamId, 'acme')
  assert.equal(response.json.team.state, 'live')
  assert.equal(response.json.team.active, true)
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.match(response.headers.get('content-type'), /application\/json/)
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'rename', sessionId: 'cap-t9', teamId: 'acme', name: 'Acme Renamed' })
  assert.equal(response.status, 200)
  assert.equal((await readTeam(f.stateRoot, 'acme')).name, 'Acme Renamed')
  response = await hit('POST', prefix + '/lifecycle/actions?debug=1', { action: 'rename', sessionId: 'cap-t9', teamId: 'acme', name: 'Nope' })
  assert.equal(response.status, 400)
  assert.equal((await readTeam(f.stateRoot, 'acme')).name, 'Acme Renamed')
  // A foreign session id cannot read or mutate this workspace's team.
  response = await hit('GET', prefix + '/lifecycle/team?sessionId=cap-other&teamId=acme')
  assert.equal(response.status, 404)
  assert.equal(response.json.code, 'team_not_found')
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'trash', sessionId: 'cap-t9', teamId: 'acme', reason: 'attempt while active' })
  assert.equal(response.status, 409)
  assert.equal(response.json.code, 'team_active')
  response = await hit('GET', prefix + '/lifecycle/storage?sessionId=cap-t9')
  assert.equal(response.status, 200)
  assert.equal(response.json.totals.teams, 2)
  assert.equal(response.json.totals.liveTeams, 2)
  assert.equal(response.json.workspace, f.workspace)
  response = await hit('GET', prefix + '/lifecycle/retention?sessionId=cap-t9')
  assert.equal(response.status, 200)
  assert.equal(response.json.retentionDays, 30)
  assert.equal(response.json.policy.retentionDays, 30)

  // Shared workspace: live mutation, search, artifact download, handoff and
  // replay. Quiet team is later trashed through the lifecycle route: reads
  // stay owner-visible and read-only, mutations are refused.
  response = await hit('POST', prefix + '/shared/actions', { action: 'note_add', sessionId: 'cap-t9', teamId: 'acme', title: 'Mount verification', body: 'Installed shared route records this note.', tags: ['release'] })
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'live')
  assert.equal(response.json.readOnly, false)
  assert.equal(response.json.note.title, 'Mount verification')
  assert.equal(response.json.note.author, 'owner-route')
  const noteId = response.json.note.id
  response = await hit('POST', prefix + '/shared/actions', { action: 'note_edit', sessionId: 'cap-t9', teamId: 'acme', noteId, expectedRevision: 1, body: 'Edited through the mounted route.' })
  assert.equal(response.status, 200)
  assert.equal(response.json.note.revision, 2)
  response = await hit('GET', prefix + '/shared/workspace?sessionId=cap-t9&teamId=acme&q=Mount%20verification')
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'live')
  assert.equal(response.json.readOnly, false)
  assert.equal(response.json.items.length, 1)
  assert.equal(response.json.items[0].id, noteId)
  assert.equal(response.json.items[0].type, 'note')
  response = await hit('POST', prefix + '/shared/actions', { action: 'decision_add', sessionId: 'cap-t9', teamId: 'acme', title: 'Adopt shared routes', body: 'Mounted behind authenticatedWebRoutes.', status: 'accepted' })
  assert.equal(response.status, 200)
  assert.equal(response.json.decision.title, 'Adopt shared routes')
  response = await hit('POST', prefix + '/shared/actions', { action: 'artifact_add', sessionId: 'cap-t9', teamId: 'acme', title: 'Mount log', kind: 'doc', content: 'artifact body for mounted route\n' })
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'live')
  const artifactId = response.json.artifact.id
  response = await hit('GET', prefix + '/shared/artifact?sessionId=cap-t9&teamId=acme&artifactId=' + encodeURIComponent(artifactId) + '&download=1')
  assert.equal(response.status, 200)
  assert.equal(response.text, 'artifact body for mounted route\n')
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  response = await hit('GET', prefix + '/shared/artifact-preview?sessionId=cap-t9&teamId=acme&artifactId=' + encodeURIComponent(artifactId))
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'live')
  response = await hit('GET', prefix + '/shared/artifacts?sessionId=cap-t9&teamId=acme&limit=10')
  assert.equal(response.status, 200)
  assert.equal(response.json.items.length, 1)
  response = await hit('GET', prefix + '/shared/handoff?sessionId=cap-t9&teamId=acme')
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'live')
  response = await hit('GET', prefix + '/shared/replay?sessionId=cap-t9&teamId=acme')
  assert.equal(response.status, 200)
  assert.equal(response.json.schema, 'agent-teams-replay')
  assert.equal(response.json.teamId, 'acme')
  assert.ok(response.json.events.length >= 1)
  response = await hit('GET', prefix + '/shared/replay?sessionId=cap-t9&teamId=acme&format=jsonl')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.match(response.headers.get('x-agent-teams-replay-events') ?? '', /^\d+$/)
  assert.ok(Number(response.headers.get('x-agent-teams-replay-events')) >= 1)
  assert.match(response.headers.get('content-disposition') ?? '', /^attachment;/)
  // GET cannot mutate; query strings are rejected on mutation endpoints.
  response = await hit('GET', prefix + '/shared/actions?action=note_add')
  assert.equal(response.status, 405)
  // Cross-team/session ownership: only the leading captain may read.
  response = await hit('GET', prefix + '/shared/workspace?sessionId=cap-other&teamId=acme')
  assert.equal(response.status, 404)

  // Archive enforcement on the mounted lifecycle + shared adapter.
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'trash', sessionId: 'cap-t9', teamId: 'quiet', reason: 'mount test' })
  assert.equal(response.status, 200)
  assert.equal(response.json.team.state, 'trash')
  response = await hit('GET', prefix + '/shared/workspace?sessionId=cap-t9&teamId=quiet')
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'trash')
  assert.equal(response.json.readOnly, true)
  response = await hit('POST', prefix + '/shared/actions', { action: 'note_add', sessionId: 'cap-t9', teamId: 'quiet', title: 'Blocked note', body: 'Trashed teams are read-only.' })
  assert.equal(response.status, 409)
  assert.equal(response.json.code, 'team_read_only')
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'restore', sessionId: 'cap-t9', teamId: 'quiet' })
  assert.equal(response.status, 200)
  assert.equal(response.json.team.state, 'live')
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'archive', sessionId: 'cap-t9', teamId: 'quiet' })
  assert.equal(response.status, 200)
  assert.equal(response.json.team.state, 'archived')
  response = await hit('GET', prefix + '/shared/workspace?sessionId=cap-t9&teamId=quiet')
  assert.equal(response.status, 200)
  assert.equal(response.json.lifecycleState, 'archived')
  assert.equal(response.json.readOnly, true)
  response = await hit('POST', prefix + '/shared/actions', { action: 'note_add', sessionId: 'cap-t9', teamId: 'quiet', title: 'Blocked note', body: 'Archived teams are read-only.' })
  assert.equal(response.status, 409)
  assert.equal(response.json.code, 'team_read_only')
  response = await hit('GET', prefix + '/search?sessionId=cap-t9&q=Quiet&types=task')
  assert.equal(response.status, 200)
  assert.equal(response.json.items[0].teamId, 'quiet')
  assert.equal(response.json.items[0].lifecycleState, 'archived')
  response = await hit('POST', prefix + '/lifecycle/actions', { action: 'restore', sessionId: 'cap-t9', teamId: 'quiet' })
  assert.equal(response.status, 200)
  assert.equal(response.json.team.state, 'live')

  // Reports built from recorded state on the mounted adapter. The run view
  // always carries a PDF descriptor (never binary PDF bytes).
  response = await hit('GET', prefix + '/reports/report?sessionId=cap-t9&teamId=acme&format=view')
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.kind, 'agent-teams-run-report')
  assert.equal(response.json.digest.algorithm, 'sha256')
  assert.match(response.json.digest.value, SHA_RE)
  assert.equal(response.json.view.exports.pdf.producedByEngine, false)
  response = await hit('GET', prefix + '/reports/report?sessionId=cap-t9&teamId=acme&format=json')
  assert.equal(response.status, 200)
  assert.equal(response.json.report.schema, 'agent-teams-run-report')
  assert.equal(response.json.report.team.halted, false)
  assert.equal(response.json.report.members.counts.total, 1)
  assert.equal(response.json.report.members.counts.working, 0)
  response = await hit('GET', prefix + '/reports/compare?sessionId=cap-t9&baselineTeamId=acme&candidateTeamId=quiet')
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.kind, 'agent-teams-run-comparison')
  response = await hit('GET', prefix + '/reports/scorecards?sessionId=cap-t9')
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.selectedByWorkspace, true)
  assert.equal(response.json.teamIds.length, 2)
  assert.equal(response.json.kind, 'agent-teams-scorecards')

  // Global search mounted route (live + archived), owner-scoped.
  response = await hit('GET', prefix + '/search?sessionId=cap-t9&q=searchable&types=task')
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.items[0].type, 'task')
  assert.equal(response.json.items[0].id, 't1')
  assert.match(response.headers.get('cache-control'), /no-store/)
  response = await hit('GET', prefix + '/search?sessionId=cap-t9&q=searchable&limit=1&offset=0')
  assert.equal(response.status, 200)
  assert.equal(response.json.items.length, 1)
  assert.equal(response.json.count, 1)
  response = await hit('GET', prefix + '/search?sessionId=cap-t9&q=searchable&types=task&limit=1&offset=1')
  assert.equal(response.status, 200)
  assert.equal(response.json.items.length, 0)
  response = await hit('GET', prefix + '/search?sessionId=cap-t9&q=searchable&limit=0')
  assert.equal(response.status, 400)
  assert.equal(response.json.code, 'invalid_request')
  response = await hit('GET', prefix + '/search?sessionId=cap-other&q=searchable')
  assert.equal(response.status, 404)

  // Template v2 is reachable from the installed mount as well.
  response = await hit('GET', prefix + '/templates')
  assert.equal(response.status, 200)
  assert.ok(Array.isArray(response.json.templates))

  // Registered captain tools execute against the same workspace state.
  const exec = { agent: captain }
  const execAs = agent => ({ agent })
  const raw = async (name, args, runner = exec) => await toolDefs.get(name).execute(args, runner)
  let value = await raw('agent_teams_lifecycle', { action: 'view', team_id: 'acme' })
  assert.equal(value.teamId, 'acme')
  value = await raw('agent_teams_storage', {})
  assert.equal(value.totals.teams, 2)
  value = await raw('agent_teams_retention', { action: 'get' })
  assert.equal(value.retentionDays, 30)
  value = await raw('agent_teams_notes', { action: 'add_note', team_id: 'acme', title: 'Tool note', body: 'Recorded by the captain tool surface.', tags: ['tool'] })
  assert.equal(value.note.title, 'Tool note')
  assert.equal(value.note.author, 'captain:cap-t9')
  value = await raw('agent_teams_notes', { action: 'search', team_id: 'acme', q: 'Tool note' })
  assert.equal(value.items.length, 1)
  value = await raw('agent_teams_artifacts', { action: 'add', team_id: 'acme', title: 'Tool artifact', kind: 'doc', content: 'artifact from tool surface' })
  assert.equal(value.artifact.title, 'Tool artifact')
  const toolArtifactId = value.artifact.id
  value = await raw('agent_teams_artifacts', { action: 'content', team_id: 'acme', artifact_id: toolArtifactId })
  assert.equal(value.encoding, 'base64')
  assert.equal(Buffer.from(value.contentBase64, 'base64').toString('utf8'), 'artifact from tool surface')
  value = await raw('agent_teams_artifacts', { action: 'list', team_id: 'acme' })
  assert.ok(value.items.length >= 2)
  value = await raw('agent_teams_handoff', { action: 'handoff', team_id: 'acme' })
  assert.equal(value.teamId, 'acme')
  value = await raw('agent_teams_handoff', { action: 'replay', team_id: 'acme', limit: 5 })
  assert.ok(Array.isArray(value.events) || Array.isArray(value.items))
  value = await raw('agent_teams_template_preview', { action: 'preview', template_id: 'builtin-research' }).catch(error => ({ previewError: error }))
  if (value.previewError !== undefined) throw value.previewError
  assert.ok(value.preview !== undefined)
  value = await raw('agent_teams_template_versions', { action: 'revisions', template_id: 'builtin-research' })
  assert.ok(Array.isArray(value.revisions))
  value = await raw('agent_teams_template_package', { action: 'export', template_id: 'builtin-research' })
  assert.equal(value.package.kind, 'agent-teams-template')
  value = await raw('agent_teams_team_report', { team_id: 'acme', format: 'json' })
  assert.equal(value.ok, true)
  assert.equal(value.teamId, 'acme')
  assert.equal(value.report.schema, 'agent-teams-run-report')
  assert.equal(value.report.team.halted, false)
  value = await raw('agent_teams_compare_reports', { baseline_team_id: 'acme', candidate_team_id: 'quiet', format: 'json' })
  assert.equal(value.ok, true)
  assert.equal(value.report.schema, 'agent-teams-run-comparison')
  value = await raw('agent_teams_team_scorecards', { team_ids: ['acme', 'quiet'], format: 'json' })
  assert.equal(value.ok, true)
  assert.equal(value.report.schema, 'agent-teams-scorecards')
  assert.equal(value.report.runCount, 2)
  value = await raw('agent_teams_search', { q: 'searchable', types: ['task'] })
  assert.equal(value.items[0].type, 'task')
  // Ownership is derived from the calling captain agent; a different
  // session cannot use these tools to read another captain's team.
  const foreign = { id: 'cap-other', status: 'idle', ctx: ctx.extend(), options: model, session: { header: { cwd: f.workspace, seedLength: 0 }, events: [], requestHeader: () => ({ config: model }), append() {} }, model: { current: () => model, select() {} }, cancel() {}, steer() {}, whenIdle: async () => {} }
  await assert.rejects(() => raw('agent_teams_lifecycle', { action: 'view', team_id: 'acme' }, execAs(foreign)), /not led by the calling session/)
  await assert.rejects(() => raw('agent_teams_notes', { action: 'search', team_id: 'acme', q: 'Tool' }, execAs(foreign)), /not led by the calling session/)
  await assert.rejects(() => raw('agent_teams_team_report', { team_id: 'acme' }, execAs(foreign)), /not led by the calling session/)
})
