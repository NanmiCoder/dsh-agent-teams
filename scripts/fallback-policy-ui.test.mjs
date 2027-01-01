/**
 * Fallback policy UI contract tests.
 * Boundary: synthetic HTTP responses and fixtures only; no live provider, host runtime or Desktop.
 * Browser evidence separately exercises the real compiled editor with a synthetic stateful API.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'

const here = dirname(fileURLToPath(import.meta.url))
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.module.css')) {
      return { url: 'data:text/javascript,' + encodeURIComponent('export default new Proxy({}, { get: (_, key) => key })'), shortCircuit: true }
    }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
      return { url: pathToFileURL(join(here, 'fixtures', 'host-modal-stub.mjs')).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const view = await import('../lib/client/fallback-policy-view.js')
const control = await import('../lib/client/control-center-view.js')
const { FallbackPolicyEditor } = await import('../lib/client/FallbackPolicyEditor.js')
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
hook.deregister()

const translate = (dict) => (key, values = {}) => {
  assert.ok(Object.hasOwn(dict, key), 'missing locale key ' + key)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en)
const tz = translate(zh)
const scope = { sessionId: 'sess_owner', teamId: 'team_demo' }
const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => body, text: async () => typeof body === 'string' ? body : JSON.stringify(body),
})
const primary = { provider: 'deepseek', model: 'deepseek-chat' }
const memberView = (overrides = {}) => ({
  memberId: 'backend-dev', name: 'backend-dev', status: 'running', primary,
  effective: { provider: 'anthropic', model: 'claude-sonnet-4', routeSource: 'fallback', fallbackActive: true },
  fallbackChain: [{ provider: 'anthropic', model: 'claude-sonnet-4' }, { provider: 'openai', model: 'gpt-5.2' }],
  editable: true, revision: 'fp1_AAAAAAAAAAAAAAAAAAAAAA', ...overrides,
})
const row = (id, provider, model) => ({ id, provider, model })
const editorSource = readFileSync(join(here, '..', 'src', 'client', 'FallbackPolicyEditor.tsx'), 'utf8')

// Localization and parsing ---------------------------------------------------

test('every fallback copy key and error kind exists in EN and ZH with matching placeholders', () => {
  const staticKeys = [...new Set([...editorSource.matchAll(/(?:t|keyOf)\('(fallback\.[a-zA-Z0-9_.]+)'/g)].map((m) => m[1]))]
    .filter((key) => !key.endsWith('.'))
  const kinds = ['conflict', 'not_editable', 'removed', 'invalid_chain', 'invalid_route', 'unavailable', 'team_not_found', 'unauthorized', 'forbidden', 'rate_limited', 'network', 'aborted', 'invalid_response', 'invalid_request', 'server_error', 'failed']
  const keys = [...staticKeys, ...kinds.map((kind) => 'fallback.error.' + kind), 'fallback.routes.source.primary', 'fallback.routes.source.fallback', 'fallback.routes.source.manual',
    'fallback.lock.not_running', 'fallback.lock.no_primary', 'fallback.lock.runtime_unavailable', 'fallback.lock.unmanaged'].filter((key) => !key.endsWith('.'))
  const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
  for (const key of new Set(keys)) {
    assert.equal(typeof en[key], 'string', 'EN missing ' + key)
    assert.equal(typeof zh[key], 'string', 'ZH missing ' + key)
    assert.ok(en[key].trim().length > 0 && zh[key].trim().length > 0, 'empty copy ' + key)
    assert.equal(placeholders(en[key]), placeholders(zh[key]), 'placeholder mismatch ' + key)
  }
  assert.ok(!Object.keys(en).some((key) => key.startsWith('fallback.') && typeof zh[key] !== 'string'))
  assert.ok(!Object.keys(zh).some((key) => key.startsWith('fallback.') && typeof en[key] !== 'string'))
  assert.match(en['control.routes.fallback_unavailable'], /member inspector/i)
  assert.match(zh['control.routes.fallback_unavailable'], /成员详情/)
})

test('member parser accepts the exact view, keeps ordered routes and optional reason only when supplied', () => {
  const parsed = view.parseMemberFallbackPolicy(memberView())
  assert.deepEqual(parsed, memberView())
  assert.ok(!Object.hasOwn(parsed, 'reason'))
  const locked = view.parseMemberFallbackPolicy(memberView({ editable: false, reason: 'live runtime state is unavailable', fallbackChain: [] }))
  assert.equal(locked.editable, false)
  assert.equal(locked.reason, 'live runtime state is unavailable')
  assert.deepEqual(locked.fallbackChain, [])
  for (const source of ['primary', 'fallback', 'manual']) {
    assert.equal(view.parseMemberFallbackPolicy(memberView({ effective: { ...memberView().effective, routeSource: source } })).effective.routeSource, source)
  }
})

test('member parser rejects malformed fields instead of inventing routes or editability', () => {
  const bad = [
    { effective: { ...memberView().effective, routeSource: 'automatic' } }, { effective: { ...memberView().effective, fallbackActive: 'yes' } },
    { editable: 'true' }, { status: 3 }, { memberId: '' }, { name: 9 }, { revision: '' }, { primary: { provider: 'x' } },
    { fallbackChain: 'anthropic' }, { fallbackChain: new Array(9).fill({ provider: 'a', model: 'b' }) },
    { fallbackChain: [{ provider: 'a', model: 3 }] }, { reason: 7 }, null, [],
  ]
  for (const change of bad) assert.throws(() => view.parseMemberFallbackPolicy(change === null || Array.isArray(change) ? change : { ...memberView(), ...change }), (error) => error instanceof control.ControlCenterRequestError && error.code === 'invalid_response')
})

test('snapshot parser binds the response to the requested team and rejects bad envelopes', () => {
  const snapshot = view.parseFallbackPolicySnapshot({ teamId: scope.teamId, members: [memberView()] }, scope.teamId)
  assert.equal(snapshot.teamId, scope.teamId)
  assert.equal(snapshot.members.length, 1)
  assert.deepEqual(snapshot.members[0].fallbackChain, memberView().fallbackChain)
  for (const raw of [{ teamId: 'other', members: [] }, { teamId: scope.teamId, members: {} }, { teamId: scope.teamId, members: [], ok: false }, { members: [] }, null]) {
    assert.throws(() => view.parseFallbackPolicySnapshot(raw, scope.teamId), (error) => error instanceof control.ControlCenterRequestError)
  }
})

// HTTP contract -------------------------------------------------------------

test('GET uses the exact route and owner/team query without caching or a request body', async () => {
  let seen
  const fetchImpl = async (url, init) => { seen = { url, init }; return jsonResponse({ teamId: scope.teamId, members: [memberView()] }) }
  const snapshot = await view.fetchFallbackPolicy(scope, fetchImpl)
  assert.equal(seen.url, '/plugins/dsh-agent-teams/control-center/fallback?sessionId=sess_owner&teamId=team_demo')
  assert.equal(seen.init.method, 'GET')
  assert.equal(seen.init.cache, 'no-store')
  assert.equal(seen.init.body, undefined)
  assert.deepEqual(seen.init.headers, { accept: 'application/json' })
  assert.equal(snapshot.members[0].memberId, 'backend-dev')
  assert.ok(view.FALLBACK_POLICY_PATH.endsWith('/control-center/fallback'))
})

test('POST sends exactly the five contract fields and returns the updated member view unwrapped', async () => {
  const chain = [{ provider: 'anthropic', model: 'claude-sonnet-4' }, { provider: ' google ', model: 'gemini-2.5-pro ' }]
  let seen
  const updated = { ...memberView(), fallbackChain: chain, revision: 'fp1_BBBBBBBBBBBBBBBBBBBBBB' }
  delete updated.reason
  const fetchImpl = async (url, init) => { seen = { url, init }; return jsonResponse(updated) }
  const parsed = await view.updateFallbackPolicy(scope, { memberId: 'backend-dev', revision: memberView().revision, fallbackChain: chain, actor: 'forbidden-extra', requestId: 'forbidden-id' }, fetchImpl)
  assert.deepEqual(parsed, updated)
  assert.equal(seen.url, '/plugins/dsh-agent-teams/control-center/fallback')
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.cache, 'no-store')
  assert.deepEqual(seen.init.headers, { accept: 'application/json', 'content-type': 'application/json' })
  const body = JSON.parse(seen.init.body)
  assert.deepEqual(Object.keys(body).sort(), ['fallbackChain', 'memberId', 'revision', 'sessionId', 'teamId'])
  assert.deepEqual(body, { sessionId: 'sess_owner', teamId: 'team_demo', memberId: 'backend-dev', revision: memberView().revision, fallbackChain: chain })
  assert.ok(!seen.init.body.includes('forbidden'))
})

test('POST clearing sends an explicit empty array, never omission', async () => {
  let body
  await view.updateFallbackPolicy(scope, { memberId: 'backend-dev', revision: 'fp1_old', fallbackChain: [] }, async (_url, init) => { body = JSON.parse(init.body); return jsonResponse(memberView({ fallbackChain: [] })) })
  assert.deepEqual(body.fallbackChain, [])
  assert.equal(body.memberId, 'backend-dev')
  assert.equal(body.revision, 'fp1_old')
})

test('update rejects a response for another member and never treats it as saved', async () => {
  let posts = 0
  await assert.rejects(view.updateFallbackPolicy(scope, { memberId: 'backend-dev', revision: 'fp1_old', fallbackChain: [] }, async () => { posts += 1; return jsonResponse(memberView({ memberId: 'reviewer' })) }), (error) => error.code === 'invalid_response')
  assert.equal(posts, 1)
})

test('error envelopes preserve raw codes, string conflict revisions and bounded server reasons', async () => {
  const cases = [
    [409, { error: 'redacted prose', code: 'revision_conflict', details: { currentRevision: 'fp1_CCCCCCCCCCCCCCCCCCCCCC' } }, 'conflict', 'revision_conflict', 'fp1_CCCCCCCCCCCCCCCCCCCCCC'],
    [409, { error: 'x', code: 'member_not_editable', details: { reason: 'resident member is not managed by the live fallback runtime' } }, 'not_editable', 'member_not_editable', null],
    [409, { error: 'x', code: 'member_removed' }, 'removed', 'member_removed', null],
    [400, { error: 'x', code: 'invalid_fallback_chain' }, 'invalid_chain', 'invalid_fallback_chain', null],
    [400, { error: 'host-secret redacted?', code: 'invalid_fallback_route' }, 'invalid_route', 'invalid_fallback_route', null],
    [503, { error: 'x', code: 'fallback_validation_unavailable' }, 'unavailable', 'fallback_validation_unavailable', null],
    [404, { error: 'x', code: 'team_not_found' }, 'team_not_found', 'team_not_found', null],
    [401, { error: 'x', code: 'unauthorized' }, 'unauthorized', 'unauthorized', null],
    [403, { error: 'x', code: 'forbidden' }, 'forbidden', 'forbidden', null],
    [429, { error: 'x', code: 'rate_limited' }, 'rate_limited', 'rate_limited', null],
  ]
  for (const [status, body, kind, code, revision] of cases) {
    await assert.rejects(view.updateFallbackPolicy(scope, { memberId: 'backend-dev', revision: 'fp1_old', fallbackChain: [] }, async () => jsonResponse(body, status)), (error) => {
      assert.ok(error instanceof control.ControlCenterRequestError)
      assert.equal(view.fallbackErrorKind(error), kind)
      assert.equal(view.fallbackErrorCode(error), code)
      assert.equal(view.fallbackConflictRevision(error), revision)
      return true
    })
  }
  const reasonError = new control.ControlCenterRequestError('member_not_editable', { status: 409, details: { reason: '  ' + 'x'.repeat(400) } })
  assert.equal(view.fallbackReason(reasonError).length, 240)
  assert.equal(view.fallbackReason(new control.ControlCenterRequestError('member_not_editable', { status: 409 })), null)
})

test('transport failures normalize to localized network/server categories with no leaked prose', async () => {
  await assert.rejects(view.updateFallbackPolicy(scope, { memberId: 'backend-dev', revision: 'fp1_old', fallbackChain: [] }, async () => { throw new TypeError('socket detail secret') }), (error) => view.fallbackErrorKind(error) === 'network' && error.code === 'network_error')
  await assert.rejects(view.fetchFallbackPolicy(scope, async () => jsonResponse({ error: 'database exploded secret' }, 500)), (error) => view.fallbackErrorKind(error) === 'server_error' && view.fallbackErrorCode(error) === 'request_failed')
  await assert.rejects(view.fetchFallbackPolicy(scope, async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => { throw new SyntaxError('not json secret') } })), (error) => view.fallbackErrorKind(error) === 'invalid_response')
  assert.equal(view.fallbackErrorKind(new Error('unexpected secret')), 'failed')
  assert.equal(view.fallbackErrorCode(new Error('unexpected secret')), 'request_failed')
  assert.equal(view.fallbackConflictRevision(new Error('x')), null)
})

test('conflict revisions reject non-string or control-character garbage before display', () => {
  const make = (currentRevision) => new control.ControlCenterRequestError('revision_conflict', { status: 409, details: { currentRevision } })
  assert.equal(view.fallbackConflictRevision(make(17)), null)
  assert.equal(view.fallbackConflictRevision(make('   ')), null)
  assert.equal(view.fallbackConflictRevision(make('fp1_x'.repeat(60))), null)
  assert.equal(view.fallbackConflictRevision(make(' fp1_ok\u0000 ')), 'fp1_ok')
  assert.equal(view.fallbackConflictRevision(make(' fp1_ok\u0007 ')), 'fp1_ok')
})

// Drafts --------------------------------------------------------------------

test('draft validation permits 0 through 8 routes and rejects the ninth before any POST', () => {
  assert.equal(view.validateFallbackDraft([], primary), null)
  const eight = Array.from({ length: 8 }, (_, index) => row(index + 1, 'provider-' + index, 'model-' + index))
  assert.equal(view.validateFallbackDraft(eight, primary), null)
  assert.deepEqual(view.validateFallbackDraft([...eight, row(9, 'provider-8', 'model-8')], primary), { kind: 'too_many', row: null })
  assert.equal(view.FALLBACK_POLICY_MAX_ROUTES, 8)
})

test('draft validation catches blank provider/model and reports the offending zero-based row', () => {
  assert.deepEqual(view.validateFallbackDraft([row(1, 'anthropic', 'claude-sonnet-4'), row(2, '  ', 'gpt-5.2')], primary), { kind: 'incomplete', row: 1 })
  assert.deepEqual(view.validateFallbackDraft([row(1, 'openai', '\t')], primary), { kind: 'incomplete', row: 0 })
})

test('draft validation rejects trimmed duplicate routes and a trimmed duplicate of the primary', () => {
  assert.deepEqual(view.validateFallbackDraft([row(1, ' anthropic ', ' claude-sonnet-4 '), row(2, 'anthropic', 'claude-sonnet-4')], primary), { kind: 'duplicate', row: 1, otherRow: 0 })
  assert.deepEqual(view.validateFallbackDraft([row(1, 'deepseek', 'deepseek-chat')], primary), { kind: 'duplicate_primary', row: 0 })
  assert.deepEqual(view.validateFallbackDraft([row(1, 'google', 'gemini-2.5-pro'), row(2, ' deepseek ', 'deepseek-chat ')], primary), { kind: 'duplicate_primary', row: 1 })
  assert.equal(view.validateFallbackDraft([row(1, 'provider/with spaces', 'model variant')], primary), null)
})

test('wire conversion trims values, preserves order and turns an empty draft into []', () => {
  const draft = [row(7, ' google ', ' gemini-2.5-pro '), row(2, 'anthropic', ' claude-sonnet-4')]
  assert.deepEqual(view.fallbackChainFromDraft(draft), [{ provider: 'google', model: 'gemini-2.5-pro' }, { provider: 'anthropic', model: 'claude-sonnet-4' }])
  assert.deepEqual(view.fallbackChainFromDraft([]), [])
  assert.deepEqual(view.fallbackChainFromDraft([row(1, '  ', '\t')]), [{ provider: '', model: '' }])
})

test('dirty comparison ignores row ids and trimmed whitespace but detects order and content edits', () => {
  const baseline = [{ provider: 'anthropic', model: 'claude-sonnet-4' }, { provider: 'openai', model: 'gpt-5.2' }]
  assert.equal(view.isFallbackDraftDirty([row(91, ' anthropic ', 'claude-sonnet-4 '), row(3, 'openai', 'gpt-5.2')], baseline), false)
  assert.equal(view.isFallbackDraftDirty([row(1, 'openai', 'gpt-5.2'), row(2, 'anthropic', 'claude-sonnet-4')], baseline), true)
  assert.equal(view.isFallbackDraftDirty([row(1, 'anthropic', 'claude-sonnet-4')], baseline), true)
  assert.equal(view.isFallbackDraftDirty([], baseline), true)
  assert.equal(view.isFallbackDraftDirty([row(1, 'anthropic', 'claude-sonnet-4 ') ], [{ provider: ' anthropic', model: 'claude-sonnet-4' }]), false)
  assert.equal(view.isFallbackDraftDirty([], []), false)
})

// SSR shape and integration --------------------------------------------------

test('active editor SSR renders a localized loading status, binds revisions, and offers no premature inputs', () => {
  for (const [dict, label] of [[en, t], [zh, tz]]) {
    const html = renderToStaticMarkup(React.createElement(FallbackPolicyEditor, { team: { captainSessionId: scope.sessionId, teamId: scope.teamId }, member: { id: 'backend-dev', name: 'backend-dev' }, active: true, t: label }))
    assert.match(html, /data-fallback-policy="true"/)
    assert.match(html, /data-fallback-status="loading"/)
    assert.match(html, /aria-busy="true"/)
    assert.ok(html.includes(dict['fallback.title']))
    assert.ok(html.includes(dict['fallback.loading']))
    assert.ok(html.includes(dict['fallback.eyebrow']))
    assert.ok(html.includes(dict['fallback.refresh']))
    assert.ok(!html.includes('data-fallback-editor'))
    assert.ok(!html.includes('data-fallback-input'))
    assert.ok(!/fallback.[a-z]+\.[a-z_]+/.test(html))
  }
})

test('read-only and historic views never render controls or live editor endpoints, and show only the recorded route', () => {
  assert.match(editorSource, /if \(!active\) return/)
  assert.match(editorSource, /if \(!active\)[\s\S]*?data-fallback-status="readonly"/)
  for (const [dict, label] of [[en, t], [zh, tz]]) {
    const html = renderToStaticMarkup(React.createElement(FallbackPolicyEditor, {
      team: { captainSessionId: scope.sessionId, teamId: scope.teamId }, member: { id: 'backend-dev', name: 'backend-dev', provider: 'anthropic', model: 'claude-sonnet-4', fallbackActive: true }, active: false, t: label,
      fetchImpl: async () => { throw new Error('read-only editor must not fetch') },
    }))
    assert.match(html, /data-fallback-status="readonly"/)
    assert.match(html, /data-fallback-poll="off"/)
    assert.ok(html.includes(dict['fallback.readonly.badge']))
    assert.ok(html.includes(dict['fallback.readonly.body']))
    assert.ok(html.includes('anthropic / claude-sonnet-4'))
    assert.ok(html.includes(dict['fallback.summary.fallback_active']))
    assert.ok(!html.includes('data-fallback-action='))
    assert.ok(!html.includes('data-fallback-editor'))
    assert.ok(!html.includes('data-fallback-revision'))
  }
})

test('real MemberInspector embeds the editor: active shows loading, readOnly and historic show read-only', () => {
  const team = { workspace: 'demo', teamId: scope.teamId, name: 'Release crew', captainSessionId: scope.sessionId, phase: 'running', members: [], tasks: [], messages: [] }
  const member = { id: 'backend-dev', name: 'backend-dev', role: 'backend-dev', status: 'running', provider: 'anthropic', model: 'claude-sonnet-4', fallbackActive: true, activity: 'working' }
  const base = { team, member, onClose: () => {}, onNavigate: () => {}, t }
  const active = renderToStaticMarkup(React.createElement(MemberInspector, { ...base, fetchImpl: async () => { throw new Error('effects do not run in SSR') } }))
  assert.match(active, /data-fallback-status="loading"/)
  const readonly = renderToStaticMarkup(React.createElement(MemberInspector, { ...base, readOnly: true }))
  assert.match(readonly, /data-fallback-status="readonly"/)
  assert.ok(!readonly.includes('data-fallback-action='))
  const historic = renderToStaticMarkup(React.createElement(MemberInspector, { ...base, historic: true }))
  assert.match(historic, /data-fallback-status="readonly"/)
  assert.ok(!historic.includes('data-fallback-action='))
})
