/** t21: authenticated fallback-policy API, revision-bound durable edits and live member effect. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  applyMemberFallbackPolicy, FallbackPolicyError, MemberFallbackPolicyService, memberFallbackPolicyRevision, memberFallbackPolicyView,
} from '../lib/fallback-policy.js'
import { createControlCenterRoutes, CONTROL_CENTER_ROUTE_PATHS } from '../lib/control-center-routes.js'
import { ControlCenterError } from '../lib/control-center.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { archiveTeamDir, createTeamDir, readTeam, writeTeam } from '../lib/state.js'
import { effectiveMemberRoute, installMemberSelectionRuntime } from '../lib/members.js'
import { installTeamScheduler } from '../lib/scheduler.js'

const PRIMARY = { provider: 'primary', model: 'p0' }
const B1 = { provider: 'backup', model: 'b1' }
const B2 = { provider: 'backup', model: 'b2' }
const B3 = { provider: 'backup', model: 'b3' }
const B4 = { provider: 'backup', model: 'b4' }

function initialMember(extra = {}) {
  return { id: 'child-a', name: 'alice', status: 'working', joinedAt: 1, provider: 'primary', model: 'p0', ...extra }
}

test('policy views separate configured primary, active route and ordered fallback; clears and no-op edits change revisions without touching the active route', () => {
  const plain = initialMember()
  const initial = memberFallbackPolicyView('alpha', plain)
  assert.deepEqual(initial, { memberId: 'child-a', name: 'alice', status: 'working', primary: PRIMARY, effective: { ...PRIMARY, routeSource: 'primary', fallbackActive: false }, fallbackChain: [], editable: true, revision: initial.revision })
  assert.match(initial.revision, /^fp1_[A-Za-z0-9_-]{16}$/)
  assert.equal(JSON.stringify(initial).includes('fallbackPolicyRevision'), false)
  assert.notEqual(memberFallbackPolicyRevision('alpha', plain), memberFallbackPolicyRevision('beta', plain))
  assert.notEqual(memberFallbackPolicyRevision('alpha', plain), memberFallbackPolicyRevision('alpha', initialMember({ id: 'child-b' })))
  assert.notEqual(memberFallbackPolicyView('alpha', initialMember({ fallback: B1 })).revision, initial.revision, 'legacy policy is already visible to CAS')
  const legacy = memberFallbackPolicyView('alpha', initialMember({ fallback: B1 }))
  assert.deepEqual(legacy.fallbackChain, [B1])
  assert.deepEqual(legacy.effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false })
  const explicit = memberFallbackPolicyView('alpha', initialMember({ fallback: B1, fallbackChain: [B2, B3] }))
  assert.deepEqual(explicit.fallbackChain, [B2, B3], 'explicit ordered chain supersedes legacy single fallback')
  const active = initialMember({ status: 'idle', activeProvider: 'backup', activeModel: 'b1', routeSource: 'fallback', fallbackActive: true, activeReasoningEffort: 'high', reasoningEffort: 'low', fallback: { provider: 'legacy', model: 'old' }, fallbackChain: [B1] })
  const before = structuredClone(active)
  const oldRevision = memberFallbackPolicyView('alpha', active).revision
  const switchedView = memberFallbackPolicyView('alpha', active)
  assert.deepEqual(switchedView.primary, PRIMARY, 'configured primary is never overwritten by the active fallback')
  assert.deepEqual(switchedView.effective, { provider: 'backup', model: 'b1', routeSource: 'fallback', fallbackActive: true })
  assert.equal('reasoningEffort' in switchedView.effective, false)
  assert.deepEqual(switchedView.fallbackChain, [B1])
  const newRevision = applyMemberFallbackPolicy('alpha', active, [B2, B3])
  assert.notEqual(newRevision, oldRevision)
  assert.equal(memberFallbackPolicyView('alpha', active).revision, newRevision)
  for (const field of ['provider', 'model', 'reasoningEffort', 'activeProvider', 'activeModel', 'activeReasoningEffort', 'routeSource', 'fallbackActive', 'status', 'id', 'name']) assert.deepEqual(active[field], before[field], field + ' must be preserved by a policy edit')
  assert.deepEqual(active.fallbackChain, [B2, B3]); assert.equal('fallback' in active, false, 'nonempty edit supersedes legacy fallback'); assert.equal(active.fallbackPolicyRevision, 1)
  assert.deepEqual(memberFallbackPolicyView('alpha', active).fallbackChain, [B2, B3])
  const clearedRevision = applyMemberFallbackPolicy('alpha', active, [])
  assert.notEqual(clearedRevision, newRevision); assert.equal(active.fallbackPolicyRevision, 2)
  assert.equal('fallbackChain' in active, false); assert.equal('fallback' in active, false)
  assert.deepEqual(memberFallbackPolicyView('alpha', active).fallbackChain, [])
  for (const field of ['provider', 'model', 'activeProvider', 'activeModel', 'activeReasoningEffort', 'routeSource', 'fallbackActive']) assert.deepEqual(active[field], before[field], field + ' must survive clearing too')
  const repeatedRevision = applyMemberFallbackPolicy('alpha', active, [])
  assert.notEqual(repeatedRevision, clearedRevision, 'a repeated clear is still a new generation and cannot resurrect an old CAS token')
  const manual = initialMember({ activeProvider: 'manual-provider', activeModel: 'manual-model', activeReasoningEffort: 'high', routeSource: 'manual', fallbackActive: false, fallbackChain: [B1] })
  const manualView = memberFallbackPolicyView('alpha', manual)
  assert.deepEqual(manualView.primary, PRIMARY); assert.deepEqual(manualView.effective, { provider: 'manual-provider', model: 'manual-model', routeSource: 'manual', fallbackActive: false })
})

function routeHarness(t, service, options = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-fallback-route-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ws = { workspace: dir, stateRoot: join(dir, '.agent-teams') }
  const routes = []
  const warnings = []
  const calls = []
  const api = options.api ?? {
    async list(input) { calls.push(['list', input]); return { teamId: input.teamId, members: [policyView] } },
    async update(input) { calls.push(['update', input]); if (options.fail !== undefined) throw options.fail; return { ...policyView, fallbackChain: input.fallbackChain, revision: 'fp1_updated0000000000' } },
  }
  const gate = { current: undefined }
  const server = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate.current)
  for (const route of createControlCenterRoutes({
    resolveTeamTarget: (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: ws.workspace, stateRoot: ws.stateRoot } : undefined,
    controlCenter: () => ({}), // /fallback must never need the control-center store
    warn: message => warnings.push(message),
    ...(options.noApi === true ? {} : { fallbackPolicy: api }),
  })) server.register({ kind: 'exact', path: route.path, handler: route.handler })
  async function call(method, path, body, peer) {
    const pathname = path.split('?')[0]
    const route = routes.find(item => item.path === pathname)
    if (route === undefined) return { status: 404, text: '', json: undefined, headers: {} }
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
    req.method = method; req.url = path; req.headers = {}
    const chunks = []; let status = 0; let headers = {}
    const res = { writeHead(code, extra = {}) { status = code; headers = { ...headers, ...extra }; return res }, end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) } }
    await route.handler(req, res, peer)
    const text = Buffer.concat(chunks).toString('utf8')
    let json; try { json = JSON.parse(text) } catch {}
    return { status, headers, text, json }
  }
  return { ws, routes, warnings, calls, gate, call }
}
const policyView = { memberId: 'child-a', name: 'alice', status: 'working', primary: PRIMARY, effective: { ...PRIMARY, routeSource: 'primary', fallbackActive: false }, fallbackChain: [B1], editable: true, revision: 'fp1_0123456789abcdef' }
const OWNER = { principal: { kind: 'owner' }, signal: new AbortController().signal }

test('fallback routes require the owner gate, stay scoped to the resolved team, reject unknown fields and map only policy errors', async t => {
  const h = routeHarness(t, undefined)
  assert.equal(h.routes.length, 8)
  assert.equal(h.routes.every(route => route.auth === 'required' && route.kind === 'exact'), true)
  const path = CONTROL_CENTER_ROUTE_PATHS.fallback
  const query = path + '?sessionId=captain-1&teamId=alpha'
  const valid = { sessionId: 'captain-1', teamId: 'alpha', memberId: ' child-a ', revision: policyView.revision, fallbackChain: [B2] }
  // No host gate, a rejecting gate, a guest or an aborted owner never reaches the API.
  let r = await h.call('GET', query)
  assert.equal(r.status, 503); assert.deepEqual(r.json, { error: 'authentication unavailable' }); assert.equal(r.headers['cache-control'], 'no-store')
  h.gate.current = { requestRejection: () => 401 }
  r = await h.call('POST', path, valid); assert.equal(r.status, 401); assert.deepEqual(r.json, { error: 'unauthorized' })
  h.gate.current = { requestRejection: () => 403 }
  r = await h.call('GET', query); assert.equal(r.status, 403); assert.deepEqual(r.json, { error: 'forbidden' })
  r = await h.call('POST', path, valid, { principal: { kind: 'guest' }, signal: new AbortController().signal }); assert.equal(r.status, 403)
  const aborted = new AbortController(); aborted.abort()
  r = await h.call('POST', path, valid, { principal: { kind: 'owner' }, signal: aborted.signal }); assert.equal(r.status, 401)
  assert.equal(h.calls.length, 0)
  // An explicit owner peer is admitted even without the legacy gate.
  r = await h.call('GET', query, undefined, OWNER)
  assert.equal(r.status, 200, r.text); assert.deepEqual(r.json, { teamId: 'alpha', members: [policyView] }); assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(h.calls[0][1].workspace, h.ws.workspace)
  r = await h.call('POST', path, valid, OWNER)
  assert.equal(r.status, 200, r.text); assert.deepEqual(r.json.fallbackChain, [B2]); assert.deepEqual(h.calls[1], ['update', { workspace: h.ws.workspace, teamId: 'alpha', memberId: 'child-a', revision: policyView.revision, fallbackChain: [B2] }])
  // Wrong caller/team bindings fail at resolveTeamTarget before any API call.
  for (const [method, p] of [['GET', path + '?sessionId=other&teamId=alpha'], ['GET', path + '?sessionId=captain-1&teamId=beta'], ['POST', { ...valid, teamId: 'beta' }]]) {
    r = await h.call(method, typeof p === 'string' ? p : path, typeof p === 'string' ? undefined : p, OWNER); assert.equal(r.status, 404); assert.equal(r.json.code, 'team_not_found')
  }
  const failures = [
    ['GET', path, undefined, OWNER, 400, 'invalid_request'],
    ['GET', path + '?sessionId=captain-1', undefined, OWNER, 400, 'invalid_request'],
    ['DELETE', path, undefined, OWNER, 405, undefined],
    ['PUT', path, undefined, OWNER, 405, undefined],
    ['GET', path + '?sessionId=captain-1&teamId=alpha', undefined, OWNER, 200, undefined],
    ['POST', path, '{bad json', OWNER, 400, 'invalid_request'],
    ['POST', path, '', OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, actor: 'captain' }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, editedBy: 'captain' }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, extra: true }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, memberId: undefined }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, memberId: 7 }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, memberId: '   ' }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, memberId: 'm'.repeat(257) }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, revision: undefined }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, revision: 7 }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, revision: '' }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, revision: 'r'.repeat(257) }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, fallbackChain: undefined }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, fallbackChain: 'backup/b1' }, OWNER, 400, 'invalid_request'],
    ['POST', path, { ...valid, fallbackChain: { provider: 'backup', model: 'b1' } }, OWNER, 400, 'invalid_request'],
  ]
  for (const [method, p, body, peer, status, code] of failures) {
    const before = h.calls.length
    r = await h.call(method, p, body, peer)
    assert.equal(r.status, status, method + ' ' + p + ' ' + JSON.stringify(body) + ' -> ' + r.text); assert.equal(r.headers['cache-control'], 'no-store')
    if (status !== 200) assert.equal(h.calls.length, before, 'rejected request must not reach the policy service')
    if (code !== undefined) assert.equal(r.json.code, code)
    if (method === 'DELETE' || method === 'PUT') assert.equal(r.headers.allow, 'POST')
    if (method === 'GET' && status === 405) assert.equal(r.headers.allow, 'GET')
  }
  assert.equal(h.routes.length, 8)
  // Legacy hosts that supply no adapter keep exactly the original seven routes; direct calls never expose a fallback handler.
  const legacy = routeHarness(t, undefined, { noApi: true }); assert.equal(legacy.routes.length, 7)
  // Explicit policy errors retain status/code/details; unknown errors reveal only their name to logs.
  for (const [failure, status, code] of [[new FallbackPolicyError(409, 'revision_conflict', 'fallback policy revision does not match', { currentRevision: 'fp1_current' }), 409, 'revision_conflict'], [new FallbackPolicyError(503, 'fallback_validation_unavailable', 'could not validate'), 503, 'fallback_validation_unavailable'], [new ControlCenterError(409, 'team_not_paused', 'paused required'), 409, 'team_not_paused']]) {
    const f = routeHarness(t, undefined, { fail: failure }); r = await f.call('POST', path, valid, OWNER); assert.equal(r.status, status); assert.equal(r.json.code, code); assert.equal(r.json.error, failure.message); if (code === 'revision_conflict') assert.deepEqual(r.json.details, { currentRevision: 'fp1_current' })
  }
  const crashed = routeHarness(t, undefined, { fail: new Error('raw sk-neverLogThisSecret1234567890 backend failure') })
  r = await crashed.call('POST', path, valid, OWNER); assert.equal(r.status, 500); assert.deepEqual(r.json, { error: 'control-center request failed', code: 'internal_error' }); assert.equal(r.text.includes('neverLogThisSecret'), false); assert.equal(crashed.warnings.length, 1); assert.match(crashed.warnings[0], /^agent-teams: control-center request failed: Error$/); assert.equal(crashed.warnings[0].includes('backend failure'), false)
})

// Real runtime harness: durable team state, the actual member fallback controller and its native continuation hooks.
async function runtimeHarness(t, options = {}) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-fallback-runtime-')))
  const stateRoot = join(dir, '.agent-teams')
  const recovery = []; const warnings = []; const records = []; const authorizations = []; const disposers = []; const listeners = new Map()
  const captain = { id: 'captain', status: 'idle', session: { append() {} }, steer() {} }
  const child = {
    id: 'child-a', status: 'running',
    session: { header: { cwd: dir, parentSession: captain.id, seedLength: 0 }, events: [{ type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'agent-teams:alpha:alice', agentProvider: 'primary', agentModel: 'p0' } }], append() {} },
    model: { select(selection) { recovery.push({ selection }) } },
    cancel(cause, opts) { recovery.push({ cause, options: opts }) },
    followup(message) { recovery.push({ continuation: message }) },
  }
  const chain = options.chain ?? []
  const legacy = options.legacyFallback
  const member = { id: child.id, name: 'alice', status: 'working', joinedAt: 1, provider: 'primary', model: 'p0', ...(options.member ?? {}) }
  if (chain.length > 0) member.fallbackChain = chain
  if (legacy !== undefined) member.fallback = legacy
  await createTeamDir(stateRoot, {
    id: 'alpha', name: 'Alpha', captainSessionId: captain.id, createdAt: 1, taskSeq: 1, phase: 'running',
    members: [member], tasks: [{ id: 't1', subject: 'work', assignee: 'alice', status: 'in_progress', dependencies: [], attempt: 1, attemptId: 'a1', createdAt: 1, updatedAt: 1 }],
  })
  const routes = new Map([
    ['primary/p0', PRIMARY], ['primary/alias-primary', PRIMARY], ['backup/b1', B1], ['backup/b2', B2], ['backup/b3', B3], ['backup/b4', B4],
    ...['b5', 'b6', 'b7', 'b8'].map(model => ['backup/' + model, { provider: 'backup', model }]),
    ['aliasA/alias1', B4], ['manual-provider/manual-model', { provider: 'manual-provider', model: 'manual-model' }],
  ])
  const llm = {
    state: { mode: 'ok' }, calls: [],
    async resolveCallConfig(input, signal) {
      this.calls.push({ provider: input.provider, model: input.model, signal })
      if (signal?.aborted === true) throw signal.reason ?? new Error('validation aborted')
      if (this.state.mode === 'offline') throw new Error('registry offline sk-offlineSecret1234567890')
      const key = input.provider + '/' + input.model
      if (routes.has(key)) return { ...routes.get(key) }
      if (input.provider === 'unknown') { const error = new Error('no adapter for unknown/' + input.model + ' api_key=routeSecret1234567890 sk-routeSecret1234567890'); error.code = 'NO_ADAPTER'; throw error }
      const error = new Error('unknown route ' + key); error.code = 'MODEL_NOT_FOUND'; throw error
    },
  }
  let setup
  const ctx = {
    logger: { debug() {}, warn(message) { warnings.push(message) } },
    agents: { list: () => [], get(id) { return id === child.id ? child : id === captain.id ? captain : undefined } },
    llm,
    on() { return () => {} },
    effect(callback) { const dispose = callback(); disposers.push(dispose); return dispose },
    subagents: { registerContinuableSetup(fn) { setup = fn }, async followup() { return 'accepted' } },
  }
  const scheduler = installTeamScheduler(ctx, { stateDir: '.agent-teams' })
  let dispose
  try {
    const runtime = installMemberSelectionRuntime(ctx, '.agent-teams', (workspace, teamId) => scheduler.kickTeam(workspace, teamId), undefined, {
      authorize: async input => { authorizations.push(input); return options.authorize ? options.authorize(input) : { allowed: true } },
      record: input => { records.push(input); options.record?.(input) },
    })
    const selection = { provider: member.activeProvider ?? member.provider, model: member.activeModel ?? member.model }
    if (member.activeReasoningEffort !== undefined) selection.reasoningEffort = member.activeReasoningEffort
    else if (member.reasoningEffort !== undefined) selection.reasoningEffort = member.reasoningEffort
    if (legacy !== undefined && chain.length === 0) selection.fallback = legacy
    else if (chain.length > 0 || options.explicitEmpty === true) selection.fallbackChain = chain
    dispose = await runtime.withPending(captain.id, 'agent-teams:alpha:alice', selection, () => setup({
      agent: child,
      effect(callback) { const cleanup = callback(); disposers.push(cleanup); return cleanup },
      on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    }))
    t.after(async () => { try { await dispose() } finally { rmSync(dir, { recursive: true, force: true }) } })
    const state = () => readTeam(stateRoot, 'alpha')
    const route = async () => effectiveMemberRoute((await state()).members.find(item => item.id === member.id))
    const finish = (turn, code, signal = new AbortController().signal, next = async () => 'delegated', agent = child) => listeners.get('agent/request-finish')({
      agent, turn, step: 0, provider: 'primary', reason: code === null ? { kind: 'complete' } : { kind: 'error', failure: { code, message: 'provider failed with api_key=sk-providerSecret1234567890' } }, signal,
    }, next)
    return { ctx, dir, stateRoot, captain, child, llm, runtime, records, authorizations, warnings, recovery, state, route, finish }
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
}
function policyService(h, audit = []) { return new MemberFallbackPolicyService({ ctx: h.ctx, stateRoot: h.stateRoot, selections: h.runtime, audit: event => audit.push(event) }) }

test('durable policy edits validate ordered host routes, canonicalize them, keep audit metadata redacted and survive a fresh service', async t => {
  const h = await runtimeHarness(t, { chain: [] }); const audit = []; const service = policyService(h, audit)
  let view = await service.list('alpha')
  assert.equal(view.teamId, 'alpha'); assert.equal(view.members.length, 1)
  const original = view.members[0]
  assert.equal(original.primary.provider, 'primary'); assert.deepEqual(original.fallbackChain, []); assert.equal(original.editable, true); assert.equal(original.status, 'working')
  // Invalid structure is rejected before host resolution or persistence.
  const bad = [
    [[{}], 'invalid_fallback_chain'], [[null], 'invalid_fallback_chain'], [[{ provider: ' backup ', model: '' }], 'invalid_fallback_chain'],
    [[{ provider: 'backup', model: 'b2', apiKey: 'raw-extra-secret' }], 'invalid_fallback_chain'],
    [[B2, { provider: ' backup ', model: ' b2 ' }], 'invalid_fallback_chain'],
    [[...Array(8).keys()].map(n => ({ provider: 'backup', model: 'm' + n })).concat([{ provider: 'backup', model: 'm8' }]), 'invalid_fallback_chain'],
  ]
  for (const [fallbackChain, code] of bad) await assert.rejects(() => service.update({ teamId: 'alpha', memberId: 'child-a', revision: original.revision, fallbackChain }), error => error instanceof FallbackPolicyError && error.status === 400 && error.code === code)
  assert.equal(h.llm.calls.length, 0); assert.equal(audit.length, 0)
  // Host canonical resolution and duplicate/unknown failures never persist partial candidates.
  await assert.rejects(() => service.update({ teamId: 'alpha', memberId: 'child-a', revision: original.revision, fallbackChain: [{ provider: 'aliasA', model: 'alias1' }, { provider: 'backup', model: 'b4' }] }), error => error.status === 400 && error.code === 'invalid_fallback_route' && /duplicates the primary or an earlier fallback/.test(error.message))
  await assert.rejects(() => service.update({ teamId: 'alpha', memberId: 'child-a', revision: original.revision, fallbackChain: [{ provider: 'unknown', model: 'missing' }] }), error => error.status === 400 && error.code === 'invalid_fallback_route' && /no adapter/.test(error.message) && error.message.includes('[REDACTED]') && !error.message.includes('routeSecret') && !error.message.includes('sk-routeSecret'))
  await assert.rejects(() => service.update({ teamId: 'alpha', memberId: 'child-a', revision: original.revision, fallbackChain: [{ provider: 'primary', model: 'alias-primary' }] }), error => error.status === 400 && /duplicates the primary/.test(error.message))
  assert.deepEqual((await service.list('alpha')).members[0], original, 'all rejected attempts leave revision, chain and active route untouched'); assert.equal(audit.length, 0)
  // An unavailable registry is a safe retryable refusal, not an invalid chain and not a persisted edit.
  h.llm.state.mode = 'offline'
  await assert.rejects(() => service.update({ teamId: 'alpha', memberId: 'child-a', revision: original.revision, fallbackChain: [B2] }), error => error.status === 503 && error.code === 'fallback_validation_unavailable' && /not changed/.test(error.message) && !error.message.includes('offlineSecret') && !error.message.includes('sk-offline'))
  assert.equal(h.warnings.some(line => line.includes('offlineSecret')), false); assert.equal(h.warnings.some(line => /^agent-teams: fallback policy validation failed \(Error\)$/.test(line)), true)
  assert.deepEqual((await service.list('alpha')).members[0], original)
  h.llm.state.mode = 'ok'
  // A valid edit stores canonical, ordered host routes and removes a legacy fallback in one durable write.
  const updated = await service.update({ teamId: 'alpha', memberId: ' child-a ', revision: original.revision, fallbackChain: [{ provider: ' aliasA ', model: ' alias1 ' }, { provider: 'backup', model: 'b2' }] })
  assert.deepEqual(updated.fallbackChain, [B4, B2]); assert.notEqual(updated.revision, original.revision); assert.deepEqual(updated.primary, PRIMARY); assert.deepEqual(updated.effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false }); assert.equal(updated.editable, true); assert.equal(updated.reason, undefined)
  let saved = (await h.state()).members[0]
  assert.deepEqual(saved.fallbackChain, [B4, B2]); assert.equal(saved.fallbackPolicyRevision, 1); assert.equal('fallback' in saved, false); assert.equal(saved.provider, 'primary'); assert.equal(saved.model, 'p0'); assert.equal(saved.activeProvider, undefined)
  assert.deepEqual(h.recovery, [{ selection: PRIMARY }], 'only initial selection; changing policy of a primary-running member must not select another model')
  assert.equal(audit.length, 1); assert.deepEqual(audit[0], { teamId: 'alpha', memberId: 'child-a', memberName: 'alice', outcome: 'updated', previousRevision: original.revision, newRevision: updated.revision, routeCount: 2, liveUpdated: true })
  assert.equal(JSON.stringify(audit[0]).includes('backup'), false, 'audit carries no provider/model names'); assert.equal(JSON.stringify(h.records).includes('backup'), false)
  // A fresh service reads the committed policy and revision; one live runtime update was already generated, so no recovery step or hook is triggered by reads.
  const fresh = policyService(h)
  assert.deepEqual((await fresh.list('alpha')).members[0], updated)
  assert.equal(h.recovery.length, 1); assert.equal(h.records.length, 0); assert.equal(h.authorizations.length, 0)
  // Missing team/member and uneditable live states are explicit; a removed member is never listed.
  await assert.rejects(() => fresh.list('missing'), error => error.status === 404 && error.code === 'team_not_found')
  await assert.rejects(() => fresh.update({ teamId: 'missing', memberId: 'child-a', revision: updated.revision, fallbackChain: [] }), error => error.status === 404 && error.code === 'team_not_found')
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'ghost', revision: updated.revision, fallbackChain: [] }), error => error.status === 404 && error.code === 'member_not_found')
  const team = await h.state()
  team.members.push({ id: 'cold-session', name: 'cold', status: 'idle', joinedAt: 1, provider: 'primary', model: 'p0' }, { id: 'orphan-session', name: 'orphan', status: 'idle', joinedAt: 1, provider: 'primary', model: 'p0' }, { id: 'removed-session', name: 'removed', status: 'removed', joinedAt: 1 })
  await writeTeam(h.stateRoot, team)
  const originalGet = h.ctx.agents.get
  h.ctx.agents.get = id => id === 'orphan-session' ? { id, status: 'idle' } : originalGet(id)
  const views = (await fresh.list('alpha')).members
  assert.deepEqual(views.map(item => item.name), ['alice', 'cold', 'orphan'])
  const cold = views.find(item => item.name === 'cold'); assert.equal(cold.editable, true)
  const orphan = views.find(item => item.name === 'orphan'); assert.equal(orphan.editable, false); assert.match(orphan.reason, /resident member is not managed by the live fallback runtime/)
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'orphan-session', revision: orphan.revision, fallbackChain: [] }), error => error.status === 409 && error.code === 'member_not_editable' && error.details.reason === orphan.reason)
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'removed-session', revision: original.revision, fallbackChain: [] }), error => error.status === 409 && error.code === 'member_removed')
  const coldUpdated = await fresh.update({ teamId: 'alpha', memberId: 'cold-session', revision: cold.revision, fallbackChain: [B3] })
  assert.deepEqual(coldUpdated.fallbackChain, [B3]); assert.deepEqual((await h.state()).members.find(item => item.id === 'cold-session').fallbackPolicyRevision, 1)
  h.ctx.agents.get = originalGet
  // Staged teams cannot yet have live controllers: their members are structurally present but not editable.
  const stagedTeam = await readTeam(h.stateRoot, 'alpha'); stagedTeam.phase = 'staged'; await writeTeam(h.stateRoot, stagedTeam)
  const staged = (await fresh.list('alpha')).members.find(item => item.name === 'alice'); assert.equal(staged.editable, false); assert.equal(staged.reason, 'team is not running yet')
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'child-a', revision: staged.revision, fallbackChain: [B1] }), error => error.status === 409 && error.code === 'member_not_editable')
  // The supported maximum is exactly eight distinct validated routes; nine is refused before host work.
  const resumedTeam = await readTeam(h.stateRoot, 'alpha'); resumedTeam.phase = 'running'; await writeTeam(h.stateRoot, resumedTeam)
  const eight = Array.from({ length: 8 }, (_, index) => ({ provider: 'backup', model: 'b' + (index + 1) }))
  const callsBeforeEight = h.llm.calls.length
  const atLimit = await fresh.update({ teamId: 'alpha', memberId: 'cold-session', revision: coldUpdated.revision, fallbackChain: eight })
  assert.deepEqual(atLimit.fallbackChain, eight); assert.equal(atLimit.fallbackChain.length, 8); assert.notEqual(atLimit.revision, coldUpdated.revision); assert.equal(atLimit.primary.model, 'p0')
  const coldSaved = (await h.state()).members.find(item => item.id === 'cold-session'); assert.deepEqual(coldSaved.fallbackChain, eight); assert.equal(coldSaved.fallbackPolicyRevision, 2); assert.equal(h.llm.calls.length, callsBeforeEight + 8)
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'cold-session', revision: atLimit.revision, fallbackChain: [...eight, { provider: 'backup', model: 'b9' }] }), error => error.status === 400 && error.code === 'invalid_fallback_chain')
  assert.equal(h.llm.calls.length, callsBeforeEight + 8, 'nine candidates are structurally rejected without touching the host registry'); assert.deepEqual((await fresh.list('alpha')).members.find(item => item.memberId === 'cold-session').fallbackChain, eight)
  // Archiving moves the live team out of the state root: an archived target is a clear not-found, never an edit to archive history.
  await archiveTeamDir(h.stateRoot, 'alpha')
  await assert.rejects(() => fresh.list('alpha'), error => error instanceof FallbackPolicyError && error.status === 404 && error.code === 'team_not_found' && error.message === 'team not found')
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'child-a', revision: atLimit.revision, fallbackChain: [] }), error => error.status === 404 && error.code === 'team_not_found')
})

test('concurrent policy writers serialize on the team lock: one revision wins and every stale token is a conflict without host work', async t => {
  const h = await runtimeHarness(t, { chain: [] }); const audit = []; const service = policyService(h, audit)
  const start = (await service.list('alpha')).members[0]
  const candidates = [[B1], [B2], [B3], [B4], [{ provider: 'aliasA', model: 'alias1' }], [], [B1, B2], [B4, B2]]
  const settled = await Promise.allSettled(candidates.map(fallbackChain => service.update({ teamId: 'alpha', memberId: 'child-a', revision: start.revision, fallbackChain })))
  const winners = settled.map((outcome, index) => ({ outcome, index })).filter(item => item.outcome.status === 'fulfilled')
  assert.equal(winners.length, 1, 'exactly one concurrent writer commits with the current revision')
  const winner = winners[0]; const winningChain = winner.outcome.value.fallbackChain; const winRevision = winner.outcome.value.revision
  assert.notEqual(winRevision, start.revision); assert.equal(new Set(candidates.map(value => JSON.stringify(value))).size, candidates.length)
  for (const [index, { status, reason }] of settled.entries()) if (index !== winner.index) {
    assert.equal(status, 'rejected'); assert.equal(reason instanceof FallbackPolicyError, true); assert.equal(reason.status, 409); assert.equal(reason.code, 'revision_conflict'); assert.deepEqual(reason.details, { currentRevision: winRevision })
  }
  assert.equal(h.llm.calls.length, 1, 'losers reject on CAS before querying the host registry')
  assert.equal(audit.length, 1); assert.equal(audit[0].newRevision, winRevision); assert.equal(audit[0].routeCount, winningChain.length); assert.equal(audit[0].liveUpdated, true)
  let saved = (await h.state()).members[0]; assert.equal(saved.fallbackPolicyRevision, 1); assert.deepEqual(saved.fallbackChain ?? [], winningChain); assert.deepEqual(await h.route(), PRIMARY); assert.equal(h.records.length, 0); assert.deepEqual(h.recovery, [{ selection: PRIMARY }])
  // A fresh instance observes the winner; the old token can never win later even after values cycle.
  const fresh = policyService(h, audit); assert.notEqual((await fresh.list('alpha')).members[0].revision, start.revision); assert.equal((await fresh.list('alpha')).members[0].revision, winRevision)
  const cleared = await fresh.update({ teamId: 'alpha', memberId: 'child-a', revision: winRevision, fallbackChain: [] })
  assert.notEqual(cleared.revision, winRevision); assert.notEqual(cleared.revision, start.revision, 'clearing does not resurrect the original token'); assert.deepEqual(cleared.fallbackChain, [])
  const reAdded = await fresh.update({ teamId: 'alpha', memberId: 'child-a', revision: cleared.revision, fallbackChain: [B2] })
  assert.notEqual(reAdded.revision, cleared.revision); assert.deepEqual(reAdded.fallbackChain, [B2])
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'child-a', revision: start.revision, fallbackChain: [B3] }), error => error instanceof FallbackPolicyError && error.status === 409 && error.code === 'revision_conflict' && error.details.currentRevision === reAdded.revision)
  await assert.rejects(() => fresh.update({ teamId: 'alpha', memberId: 'child-a', revision: winRevision, fallbackChain: [] }), error => error.status === 409 && error.code === 'revision_conflict')
  saved = (await h.state()).members[0]; assert.equal(saved.fallbackPolicyRevision, 3); assert.deepEqual(saved.fallbackChain, [B2]); assert.equal(audit.length, 3); assert.deepEqual((await policyService(h).list('alpha')).members[0], reAdded)
})

test('a live policy edit redirects future fallback turns, never resets exhaustion or the active route, and clears can still exhaust and recover onto newly added routes', async t => {
  const h = await runtimeHarness(t, { chain: [B1] }); const audit = []; const service = policyService(h, audit)
  const initial = (await service.list('alpha')).members[0]
  assert.deepEqual(initial.fallbackChain, [B1]); assert.deepEqual(initial.primary, PRIMARY); assert.deepEqual(initial.effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false })
  assert.deepEqual(h.recovery, [{ selection: PRIMARY }]); assert.equal(h.records.length, 0)
  // Turn 1: primary -> b1.
  assert.equal(await h.finish(1, 'RATE_LIMIT'), undefined)
  assert.deepEqual(await h.route(), B1); assert.equal(h.recovery.length, 4, 'one select + cancel + followup continuation')
  assert.equal(h.records.length, 1); assert.equal(h.records[0].outcome, 'switched'); assert.deepEqual(h.records[0].from, PRIMARY); assert.deepEqual(h.records[0].to, B1)
  let view = (await service.list('alpha')).members[0]
  assert.deepEqual(view.primary, PRIMARY); assert.deepEqual(view.effective, { ...B1, routeSource: 'fallback', fallbackActive: true }); assert.deepEqual(view.fallbackChain, [B1])
  // Edit 1 while b1 is active: new ordered candidates are validated and installed, but b1 stays the active route until it fails.
  const first = await service.update({ teamId: 'alpha', memberId: view.memberId, revision: view.revision, fallbackChain: [B2, B3] })
  assert.deepEqual(first.fallbackChain, [B2, B3]); assert.deepEqual(first.effective, { ...B1, routeSource: 'fallback', fallbackActive: true }); assert.deepEqual(first.primary, PRIMARY)
  assert.equal(audit.at(-1).liveUpdated, true); assert.equal(audit.at(-1).routeCount, 2)
  let saved = (await h.state()).members[0]; assert.deepEqual(await h.route(), B1); assert.equal(saved.routeSource, 'fallback'); assert.equal(saved.fallbackActive, true); assert.deepEqual(saved.fallbackChain, [B2, B3]); assert.equal(saved.provider, 'primary'); assert.equal(saved.model, 'p0'); assert.equal(saved.fallbackPolicyRevision, 1)
  assert.equal(h.recovery.length, 4, 'a policy edit must not invoke model selection'); assert.equal(h.records.length, 1)
  // b1 is no longer in the chain; its failure starts at the newly configured first candidate b2, not the removed b1 and not b3.
  assert.equal(await h.finish(2, 'RATE_LIMIT'), undefined)
  assert.deepEqual(await h.route(), B2); assert.deepEqual(h.recovery.filter(entry => entry.selection).map(entry => entry.selection), [PRIMARY, B1, B2])
  assert.equal(h.records.length, 2); assert.equal(h.records[1].outcome, 'switched'); assert.deepEqual(h.records[1].from, B1); assert.deepEqual(h.records[1].to, B2)
  view = (await service.list('alpha')).members[0]; assert.deepEqual(view.fallbackChain, [B2, B3]); assert.deepEqual(view.effective, { ...B2, routeSource: 'fallback', fallbackActive: true })
  // Edit 2 trims the tail while b2 runs. Turn 3 now exhausts b2's only remaining route and reports it once; the active route and continuation history are not reset by the edit.
  const second = await service.update({ teamId: 'alpha', memberId: view.memberId, revision: view.revision, fallbackChain: [B2] })
  assert.deepEqual(second.fallbackChain, [B2]); assert.deepEqual(second.effective, { ...B2, routeSource: 'fallback', fallbackActive: true }); assert.equal(audit.at(-1).routeCount, 1); assert.equal(audit.at(-1).liveUpdated, true)
  const recoveryBeforeExhaustion = h.recovery.length
  assert.equal(await h.finish(3, 'QUOTA'), 'delegated')
  assert.equal(h.recovery.length, recoveryBeforeExhaustion); assert.equal(h.records.length, 3); assert.equal(h.records[2].outcome, 'exhausted'); assert.deepEqual(h.records[2].from, B2); assert.equal(h.records[2].to, undefined); assert.match(h.records[2].detail, /all configured fallback routes failed/)
  assert.deepEqual(await h.route(), B2, 'exhaustion does not rewrite the effective route')
  assert.equal(await h.finish(3, 'AUTH'), 'delegated'); assert.equal(await h.finish(3, 'RATE_LIMIT'), 'delegated'); assert.equal(h.records.length, 3, 'exhaustion for the same turn is reported once'); assert.equal(h.recovery.length, recoveryBeforeExhaustion)
  // Edit 3 after exhaustion adds b3 and removes b2. The exhausted latch for turn 3 must not suppress a future turn on the new policy, and the edit itself does not switch the active route.
  view = (await service.list('alpha')).members[0]
  const third = await service.update({ teamId: 'alpha', memberId: view.memberId, revision: view.revision, fallbackChain: [B3] })
  assert.deepEqual(third.fallbackChain, [B3]); assert.deepEqual(third.effective, { ...B2, routeSource: 'fallback', fallbackActive: true }); assert.equal(audit.at(-1).liveUpdated, true); assert.equal(h.recovery.length, recoveryBeforeExhaustion)
  // A duplicate host notification for already-exhausted turn 3 arriving after the edit must still be inert.
  assert.equal(await h.finish(3, 'AUTH'), 'delegated'); assert.equal(h.records.length, 3, 'the edit preserves the per-turn exhaustion latch'); assert.equal(h.recovery.length, recoveryBeforeExhaustion); assert.deepEqual(await h.route(), B2)
  // Turn 4 starts on the active b2 which is absent from the new chain: it advances directly to b3.
  assert.equal(await h.finish(4, 'RATE_LIMIT'), undefined)
  assert.deepEqual(await h.route(), B3); assert.deepEqual(h.recovery.filter(entry => entry.selection).map(entry => entry.selection), [PRIMARY, B1, B2, B3])
  assert.equal(h.records.length, 4); assert.equal(h.records[3].outcome, 'switched'); assert.deepEqual(h.records[3].from, B2); assert.deepEqual(h.records[3].to, B3)
  saved = (await h.state()).members[0]; assert.equal(saved.activeProvider, 'backup'); assert.equal(saved.activeModel, 'b3'); assert.deepEqual((await h.route()), B3); assert.equal(saved.provider, 'primary'); assert.equal(saved.model, 'p0'); assert.equal(saved.fallbackPolicyRevision, 3); assert.deepEqual(saved.fallbackChain, [B3])
  // Turn 5 exhausts the last candidate once; another policy read/turn cannot duplicate the report or add continuations.
  const recoveryBeforeFinal = h.recovery.length
  assert.equal(await h.finish(5, 'AUTH'), 'delegated'); assert.equal(h.records.length, 5); assert.deepEqual({ outcome: h.records[4].outcome, from: h.records[4].from, to: h.records[4].to }, { outcome: 'exhausted', from: B3, to: undefined })
  assert.equal(await h.finish(5, 'QUOTA'), 'delegated'); assert.equal(h.records.length, 5); assert.equal(h.recovery.length, recoveryBeforeFinal)
  const final = (await policyService(h).list('alpha')).members[0]; assert.deepEqual(final, { ...third, effective: { ...B3, routeSource: 'fallback', fallbackActive: true } }); assert.deepEqual(final.primary, PRIMARY); assert.deepEqual(final.fallbackChain, [B3]); assert.deepEqual(final.effective, { ...B3, routeSource: 'fallback', fallbackActive: true })
  assert.equal(h.records.every(record => !JSON.stringify(record).includes('sk-')), true); assert.equal(h.warnings.some(line => line.includes('providerSecret')), false)
})

test('legacy fallback is superseded by a validated edit, and a live clear keeps the active route only until its next failure; manual routes are not rewritten by policy edits', async t => {
  const h = await runtimeHarness(t, { legacyFallback: B1 }); const audit = []; const service = policyService(h, audit)
  const initial = (await service.list('alpha')).members[0]
  assert.deepEqual(initial.fallbackChain, [B1]); assert.deepEqual(initial.effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false })
  assert.equal((await h.state()).members[0].fallback.provider, 'backup')
  const replaced = await service.update({ teamId: 'alpha', memberId: 'child-a', revision: initial.revision, fallbackChain: [B2] })
  assert.deepEqual(replaced.fallbackChain, [B2]); assert.equal(audit.at(-1).liveUpdated, true)
  let saved = (await h.state()).members[0]; assert.equal('fallback' in saved, false); assert.deepEqual(saved.fallbackChain, [B2]); assert.equal(saved.fallbackPolicyRevision, 1)
  assert.equal(await h.finish(1, 'RATE_LIMIT'), undefined); assert.deepEqual(await h.route(), B2); assert.equal(h.records.length, 1); assert.equal(h.records[0].outcome, 'switched'); assert.deepEqual(h.records[0].to, B2); assert.deepEqual(h.recovery.filter(entry => entry.selection).map(entry => entry.selection), [PRIMARY, B2], 'the old legacy b1 route was never selected')
  // Clear while b2 is active: its effective route remains, but there is no fallback policy left to trigger another hop.
  const view = (await service.list('alpha')).members[0]; assert.deepEqual(view.effective, { ...B2, routeSource: 'fallback', fallbackActive: true })
  const cleared = await service.update({ teamId: 'alpha', memberId: 'child-a', revision: view.revision, fallbackChain: [] })
  assert.deepEqual(cleared.fallbackChain, []); assert.deepEqual(cleared.effective, { ...B2, routeSource: 'fallback', fallbackActive: true }); assert.equal(audit.at(-1).liveUpdated, true); assert.equal(audit.at(-1).routeCount, 0); assert.equal(h.llm.calls.length, 1, 'empty edits never call host validation')
  saved = (await h.state()).members[0]; assert.equal('fallback' in saved, false); assert.equal('fallbackChain' in saved, false); assert.equal(saved.activeProvider, 'backup'); assert.equal(saved.activeModel, 'b2'); assert.equal(saved.fallbackPolicyRevision, 2); assert.deepEqual(saved.fallbackPolicyRevision, 2)
  const before = h.recovery.length
  assert.equal(await h.finish(2, 'AUTH'), 'delegated'); assert.equal(h.records.length, 1); assert.equal(h.recovery.length, before); assert.deepEqual(await h.route(), B2)
  // A manual active route is effective and read-only to policy edits; the next eligible failure may use the newly configured chain.
  const manual = await runtimeHarness(t, { chain: [B1], member: { provider: 'primary', model: 'p0', status: 'working', activeProvider: 'manual-provider', activeModel: 'manual-model', activeReasoningEffort: 'high', reasoningEffort: 'low', routeSource: 'manual', fallbackActive: false } })
  const manualAudit = []; const manualService = policyService(manual, manualAudit)
  assert.deepEqual(manual.recovery, [{ selection: { provider: 'manual-provider', model: 'manual-model', reasoningEffort: 'high' } }]); assert.deepEqual(await manual.route(), { provider: 'manual-provider', model: 'manual-model', reasoningEffort: 'high' })
  const manualInitial = (await manualService.list('alpha')).members[0]
  assert.deepEqual(manualInitial.primary, PRIMARY); assert.deepEqual(manualInitial.effective, { provider: 'manual-provider', model: 'manual-model', routeSource: 'manual', fallbackActive: false }); assert.deepEqual(manualInitial.fallbackChain, [B1])
  const manualEdit = await manualService.update({ teamId: 'alpha', memberId: 'child-a', revision: manualInitial.revision, fallbackChain: [B2, B3] })
  assert.deepEqual(manualEdit.primary, PRIMARY); assert.deepEqual(manualEdit.effective, { provider: 'manual-provider', model: 'manual-model', routeSource: 'manual', fallbackActive: false }); assert.deepEqual(manualEdit.fallbackChain, [B2, B3]); assert.equal(manualAudit.at(-1).liveUpdated, true)
  let manualSaved = (await manual.state()).members[0]
  for (const field of ['provider', 'model', 'reasoningEffort', 'activeProvider', 'activeModel', 'activeReasoningEffort', 'routeSource', 'fallbackActive']) assert.deepEqual(manualSaved[field], manual.ctx ? { provider: 'primary', model: 'p0', reasoningEffort: 'low', activeProvider: 'manual-provider', activeModel: 'manual-model', activeReasoningEffort: 'high', routeSource: 'manual', fallbackActive: false }[field] : undefined, field + ' must be preserved')
  assert.deepEqual(await manual.route(), { provider: 'manual-provider', model: 'manual-model', reasoningEffort: 'high' }); assert.equal(manual.recovery.length, 1); assert.equal(manual.records.length, 0)
  assert.equal(await manual.finish(1, 'RATE_LIMIT'), undefined)
  assert.deepEqual(await manual.route(), B2); assert.deepEqual(manual.recovery.filter(entry => entry.selection).map(entry => entry.selection), [{ provider: 'manual-provider', model: 'manual-model', reasoningEffort: 'high' }, B2])
  assert.equal(manual.records.length, 1); assert.equal(manual.records[0].outcome, 'switched'); assert.deepEqual(manual.records[0].from, { provider: 'manual-provider', model: 'manual-model' }); assert.deepEqual(manual.records[0].to, B2)
  manualSaved = (await manual.state()).members[0]; assert.equal(manualSaved.routeSource, 'fallback'); assert.equal(manualSaved.fallbackActive, true); assert.deepEqual(manualSaved.fallbackChain, [B2, B3]); assert.equal(manualSaved.provider, 'primary'); assert.equal(manualSaved.model, 'p0'); assert.deepEqual((await manualService.list('alpha')).members[0].primary, PRIMARY)
})

test('a policy edit committed while an older fallback is awaiting authorization makes that stale switch a no-op; only the next failure uses the new generation', async t => {
  let enteredResolve; const entered = new Promise(resolve => { enteredResolve = resolve })
  let releaseResolve; const blocked = new Promise(resolve => { releaseResolve = resolve })
  const h = await runtimeHarness(t, { chain: [B1], authorize: async input => { if (input.turn === 1) { enteredResolve(); await blocked } return { allowed: true } } })
  const audit = []; const service = policyService(h, audit)
  const view = (await service.list('alpha')).members[0]
  const pending = h.finish(1, 'RATE_LIMIT')
  await entered
  // The fallback handler is suspended inside authorize and holds no team lock: the edit commits concurrently.
  const updated = await service.update({ teamId: 'alpha', memberId: 'child-a', revision: view.revision, fallbackChain: [B2] })
  assert.deepEqual(updated.fallbackChain, [B2]); assert.deepEqual(updated.effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false }); assert.equal(audit.length, 1); assert.equal(audit[0].liveUpdated, true); assert.equal(h.llm.calls.length, 1); assert.deepEqual(h.recovery, [{ selection: PRIMARY }])
  releaseResolve()
  assert.equal(await pending, 'delegated', 'the stale switch does not continue on the superseded model and delegates the failed turn instead')
  assert.deepEqual(h.recovery, [{ selection: PRIMARY }], 'the superseded fallback never selects or cancels the live agent')
  assert.deepEqual(await h.route(), { provider: 'primary', model: 'p0' }); const saved = (await h.state()).members[0]
  for (const field of ['activeProvider', 'activeModel', 'routeSource', 'fallbackActive']) assert.equal(saved[field], undefined, field + ' must remain untouched after the stale switch is refused')
  assert.deepEqual(saved.fallbackChain, [B2]); assert.equal(saved.fallbackPolicyRevision, 1); assert.equal(h.records.length, 0, 'a refused stale switch emits no switched report'); assert.equal(h.authorizations.length, 1)
  // A fresh turn reads the new generation and advances only to b2.
  assert.equal(await h.finish(2, 'RATE_LIMIT'), undefined); assert.deepEqual(await h.route(), B2)
  assert.deepEqual(h.recovery.filter(entry => entry.selection).map(entry => entry.selection), [PRIMARY, B2]); assert.equal(h.records.length, 1); assert.equal(h.records[0].outcome, 'switched'); assert.deepEqual(h.records[0].from, PRIMARY); assert.deepEqual(h.records[0].to, B2)
  assert.equal((await h.state()).members[0].fallbackPolicyRevision, 1); assert.equal(audit.length, 1)
})

test('the authenticated HTTP surface drives the real policy service and controller end to end: canonical edit, effective routes, stale revision and auth failures', async t => {
  const h = await runtimeHarness(t, { chain: [B1] }); const audit = []; const service = policyService(h, audit)
  let rh
  rh = routeHarness(t, undefined, { api: {
    async list(input) { assert.equal(input.workspace, rh.ws.workspace); return service.list(input.teamId) },
    async update(input) { assert.equal(input.workspace, rh.ws.workspace); return service.update({ teamId: input.teamId, memberId: input.memberId, revision: input.revision, fallbackChain: input.fallbackChain }) },
  } })
  const path = CONTROL_CENTER_ROUTE_PATHS.fallback; const query = path + '?sessionId=captain-1&teamId=alpha'
  rh.gate.current = { requestRejection: () => 401 }
  let response = await rh.call('POST', path, { sessionId: 'captain-1', teamId: 'alpha', memberId: 'child-a', revision: 'fp1_whatever00000000', fallbackChain: [B2] })
  assert.equal(response.status, 401); assert.equal(audit.length, 0); assert.deepEqual(await h.route(), PRIMARY)
  rh.gate.current = undefined
  response = await rh.call('GET', query, undefined, OWNER)
  assert.equal(response.status, 200, response.text); const initial = response.json; assert.equal(initial.teamId, 'alpha'); assert.equal(initial.members.length, 1)
  assert.deepEqual(initial.members[0].fallbackChain, [B1]); assert.deepEqual(initial.members[0].effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false }); assert.match(initial.members[0].revision, /^fp1_/)
  const revision = initial.members[0].revision
  response = await rh.call('POST', path, { sessionId: 'captain-1', teamId: 'alpha', memberId: ' child-a ', revision, fallbackChain: [{ provider: ' aliasA ', model: ' alias1 ' }, { provider: ' backup ', model: ' b2 ' }] }, OWNER)
  assert.equal(response.status, 200, response.text); const updated = response.json
  assert.deepEqual(updated.fallbackChain, [B4, B2]); assert.notEqual(updated.revision, revision); assert.deepEqual(updated.primary, PRIMARY); assert.deepEqual(updated.effective, { ...PRIMARY, routeSource: 'primary', fallbackActive: false })
  assert.equal(audit.length, 1); assert.equal(audit[0].liveUpdated, true); assert.equal(audit[0].routeCount, 2); assert.deepEqual(h.recovery, [{ selection: PRIMARY }])
  // The real next failures follow the canonical host order stored by the HTTP edit: primary -> backup/b4 -> backup/b2.
  assert.equal(await h.finish(1, 'RATE_LIMIT'), undefined); assert.deepEqual(await h.route(), B4); assert.equal(h.records[0].outcome, 'switched'); assert.deepEqual(h.records[0].to, B4)
  response = await rh.call('GET', query, undefined, OWNER); assert.equal(response.status, 200)
  assert.deepEqual(response.json.members[0], { ...updated, effective: { ...B4, routeSource: 'fallback', fallbackActive: true } }, 'GET keeps the committed policy revision and primary while reporting the actual active route persisted by the switch')
  assert.deepEqual(response.json.members[0].primary, PRIMARY); assert.deepEqual(response.json.members[0].fallbackChain, [B4, B2])
  // Replay the old HTTP revision: the service compares against durable state and refuses without mutating anything.
  response = await rh.call('POST', path, { sessionId: 'captain-1', teamId: 'alpha', memberId: 'child-a', revision, fallbackChain: [B3] }, OWNER)
  assert.equal(response.status, 409, response.text); assert.equal(response.json.code, 'revision_conflict'); assert.equal(response.json.error, 'fallback policy revision does not match the latest member policy'); assert.deepEqual(response.json.details, { currentRevision: updated.revision }); assert.equal(audit.length, 1)
  assert.deepEqual((await h.state()).members[0].fallbackChain, [B4, B2]); assert.deepEqual(await h.route(), B4); assert.equal(h.records.length, 1)
  assert.equal(await h.finish(2, 'QUOTA'), undefined); assert.deepEqual(await h.route(), B2); assert.equal(h.records.length, 2); assert.deepEqual(h.records[1].to, B2)
  assert.equal(await h.finish(3, 'AUTH'), 'delegated'); assert.equal(h.records.length, 3); assert.equal(h.records[2].outcome, 'exhausted'); assert.deepEqual(h.records[2].from, B2)
  // No auth/validation errors or audit records contain provider secrets supplied through the host failure path.
  for (const entry of [...h.records, ...audit]) assert.equal(/sk-|providerSecret/.test(JSON.stringify(entry)), false)
  assert.equal(rh.warnings.length, 0); assert.equal(h.warnings.some(line => /providerSecret|sk-/.test(line)), false)
})


