import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('.module.css')) return { url: 'data:text/javascript,' + encodeURIComponent('export default new Proxy({}, { get: (_, key) => key })'), shortCircuit: true }
    return next(specifier, context)
  },
})
const loc = await import('../lib/client/safety-locales.js')
const api = await import('../lib/client/integration-api.js')
const model = await import('../lib/client/safety-model.js')
const { DashboardApiError } = await import('../lib/client/dashboard-api.js')
const { SafetyCenter } = await import('../lib/client/SafetyCenter.js')
hook.deregister()

const root = new URL('../src/client/', import.meta.url)
const source = (name) => readFileSync(new URL(name, root), 'utf8')
const tr = loc.safetyTranslator('vi')
const esc = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
const fake = (effect = () => ({ ok: true })) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body), init })
    return json(effect(String(url), init, calls.length))
  }
  return { calls, fetchImpl }
}

test('safety dictionary: 639 tri-lingual rows, parity of placeholders, no unknown literal lookups', () => {
  const raw = source('safety-locales.ts')
  const block = raw.slice(raw.indexOf('const ROWS = ['), raw.indexOf('] as const satisfies'))
  const rows = [...block.matchAll(/^\s*\[("(?:[^"\\]|\\.)*"(?:\s*,\s*"(?:[^"\\]|\\.)*"){3})\],?\s*$/gm)].map((m) => JSON.parse('[' + m[1] + ']'))
  assert.equal(rows.length, 639)
  assert.equal(rows.length, loc.SAFETY_TRANSLATION_KEYS.length)
  assert.equal(new Set(rows.map((r) => r[0])).size, rows.length, 'duplicate localization keys')
  for (const [key, vi, en, zh] of rows) {
    assert.ok(key && vi && en && zh, 'empty translation ' + key)
    assert.equal(placeholders(vi), placeholders(en), 'vi/en placeholder drift ' + key)
    assert.equal(placeholders(vi), placeholders(zh), 'vi/zh placeholder drift ' + key)
    assert.equal(loc.safetyHasMessage(key), true)
    for (const lc of ['vi', 'en', 'zh']) assert.ok(loc.safetyMessage(lc, key).length > 0, lc + ' ' + key)
    assert.equal(loc.safetyMessage('vi', key), loc.safetyMessage('vi-VN', key))
    assert.equal(loc.safetyMessage('zh-CN', key), loc.safetyMessage('zh', key))
  }
  const literals = new Set()
  for (const m of source('SafetyCenter.tsx').matchAll(/\btr\('([^']+)'/g)) { if (!m[1].endsWith('.')) literals.add(m[1]) }
  assert.ok(literals.size > 250, 'expected broad localized UI, got ' + literals.size)
  for (const key of literals) assert.equal(loc.safetyHasMessage(key), true, 'untranslated literal ' + key)
  for (const key of ['safety.cost.estimate.readOnly', 'safety.audit.verify.stale', 'safety.error.team_not_live', 'safety.error.revision_conflict', 'safety.sec.validation.referencePlaintext', 'safety.ov.sandbox.unavailable']) assert.equal(loc.safetyHasMessage(key), true, key)
  assert.equal(loc.normalizeSafetyLocale(undefined), 'vi')
  assert.equal(loc.normalizeSafetyLocale('fr'), 'vi')
  assert.equal(loc.normalizeSafetyLocale('EN-us'), 'en')
})

test('safety errors: broker upper-case codes, CAS conflicts and opaque failures map to localized guidance', () => {
  for (const locale of ['vi', 'en', 'zh']) {
    const info = model.safetyErrorInfo(new DashboardApiError('TEAM_NOT_LIVE', 409, 'raw'), locale)
    assert.equal(info.code, 'team_not_live')
    assert.equal(info.status, 409)
    assert.equal(info.text, loc.safetyMessage(locale, 'safety.error.team_not_live'))
    assert.notEqual(info.text, loc.safetyMessage(locale, 'safety.error.generic'))
    const cas = model.safetyErrorInfo({ code: 'revision_conflict', status: 409 }, locale)
    assert.equal(cas.isRevision, true)
    assert.equal(cas.text, loc.safetyMessage(locale, 'safety.error.revision_conflict'))
    const unknown = model.safetyErrorInfo({ code: 'synthetic_broker_fault', status: 418 }, locale)
    assert.equal(unknown.text, loc.safetyMessage(locale, 'safety.error.generic'))
    const network = model.safetyErrorInfo(new DashboardApiError('network_error', 0, 'fetch failed'), locale)
    assert.equal(network.code, 'network_error')
    assert.equal(network.status, 0)
    assert.equal(network.text, loc.safetyMessage(locale, 'safety.error.network_error'))
  }
  assert.match(model.safetyErrorDetail(model.safetyErrorInfo({ code: 'revision_conflict', status: 409 }, 'en'), loc.safetyTranslator('en')), /revision_conflict/)
  const keys = loc.SAFETY_TRANSLATION_KEYS.filter((k) => k.startsWith('safety.error.'))
  assert.ok(keys.length >= 20)
  for (const key of keys) {
    const code = key.slice('safety.error.'.length)
    if (['generic', 'recovery', 'recoveryConflict'].includes(code)) continue
    assert.equal(model.safetyErrorInfo({ code }, 'en').code, model.normalizeSafetyCode(code), code)
  }
})

test('integration API: real owner-route action payloads for security, approvals and emergency', async () => {
  const { calls, fetchImpl } = fake()
  const snapshot = await api.fetchSecuritySnapshot(' sess-1 ', 'team-a', { limit: 30, fetchImpl })
  assert.deepEqual(snapshot, { ok: true })
  let call = calls.at(-1)
  assert.equal(call.url, '/integration/actions')
  assert.equal(call.method, 'POST')
  assert.equal(call.init.credentials, 'same-origin')
  assert.match(call.init.headers['content-type'], /application\/json/)
  assert.deepEqual(call.body, { team_id: 'team-a', limit: 30, sessionId: 'sess-1', action: 'security_snapshot' })
  const policy = { allowedHosts: ['api.example.com'], allowedSchemes: ['https'], allowOpaqueTools: ['fetch'] }
  await api.setNetworkPolicy('s', 'team-a', policy, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', policy, sessionId: 's', action: 'network_set' })
  await api.clearNetworkPolicy('s', 'team-a', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', sessionId: 's', action: 'network_clear' })
  assert.equal('policy' in calls.at(-1).body, false)
  await api.activateEmergencyStop('s', 'team-a', 'Operator stopped the run', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', reason: 'Operator stopped the run', sessionId: 's', action: 'emergency_stop' })
  await api.clearEmergencyStop('s', 'team-a', '   ', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', sessionId: 's', action: 'emergency_clear' })
  await api.clearEmergencyStop('s', 'team-a', 'Reviewed', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', reason: 'Reviewed', sessionId: 's', action: 'emergency_clear' })
})

test('integration API: vault operations carry references only, never a plaintext value field', async () => {
  const { calls, fetchImpl } = fake()
  const request = { name: 'provider-key', provider: 'env', reference: 'OPENAI_API_KEY' }
  await api.registerSecretReference('s', 'team-a', request, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', request, sessionId: 's', action: 'secret_register' })
  assert.equal('value' in calls.at(-1).body.request, false)
  const lease = { secretId: 'sec-1', agentId: 'agent-1', taskId: 't-1', ttlMs: 60000, maxUses: 2 }
  await api.issueSecretLease('s', 'team-a', lease, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', request: lease, sessionId: 's', action: 'secret_issue_lease' })
  await api.revokeSecretLease('s', 'team-a', 'lease-7', undefined, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', lease_id: 'lease-7', sessionId: 's', action: 'secret_revoke_lease' })
  await api.revokeSecretLease('s', 'team-a', 'lease-7', 'agent-2', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', lease_id: 'lease-7', agent_id: 'agent-2', sessionId: 's', action: 'secret_revoke_lease' })
  await api.listSecretLeases('s', 'team-a', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', sessionId: 's', action: 'secret_list_leases' })
  const src = source('integration-api.ts')
  assert.equal(/registerSecretReference[\s\S]{0,500}value\s*:/.test(src), false, 'registration must not forward a raw secret value')
})

test('integration API: audit export/verify and actual usage endpoints follow the facade contract', async () => {
  const { calls, fetchImpl } = fake()
  await api.exportSecurityAudit('s', 'team-a', { limit: 75, fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', limit: 75, sessionId: 's', action: 'audit_export' })
  const audit = { schema: 'dsh-agent-teams/security-audit-export/v1', events: [] }
  await api.verifyExportedSecurityAudit('s', audit, undefined, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { audit, sessionId: 's', action: 'audit_verify' })
  assert.equal('team_id' in calls.at(-1).body, false)
  const head = { seq: 5, hash: '55'.repeat(16) }
  await api.verifyExportedSecurityAudit('s', audit, head, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { audit, trusted_head: head, sessionId: 's', action: 'audit_verify' })
  await api.fetchUsageReport('s', undefined, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { sessionId: 's', action: 'usage_report' })
  await api.fetchUsageReport('s', 'team-a', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', sessionId: 's', action: 'usage_report' })
  await api.fetchUsageForecast('s', '', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { sessionId: 's', action: 'usage_forecast' })
  await api.runUsagePreflight('s', 'team-a', { model: 'deepseek-chat', project_id: 'p-1', request_tokens: { input: 300, output: 100 } }, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', model: 'deepseek-chat', project_id: 'p-1', request_tokens: { input: 300, output: 100 }, sessionId: 's', action: 'usage_preflight' })
  const estimate = { request_id: 'req-1', model: 'deepseek-chat', tokens: { input: 300, output: 100 }, project_id: 'p-1', member_id: 'm-1' }
  await api.recordUsageEstimate('s', 'team-a', estimate, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { team_id: 'team-a', ...estimate, sessionId: 's', action: 'usage_record_estimate' })
  let failCalls = 0
  await assert.rejects(() => api.fetchSecuritySnapshot('  ', 'team-a', { fetchImpl: async () => { failCalls++; return json({ ok: true }) } }), /session id is required/)
  assert.equal(failCalls, 0)
})

test('integration API failures: HTTP status and ok:false envelopes become typed DashboardApiError', async () => {
  await assert.rejects(() => api.fetchUsageReport('s', 'team-a', { fetchImpl: async () => json({ ok: false, error: 'Team is not live', code: 'TEAM_NOT_LIVE' }, 409) }), (error) => {
    assert.ok(error instanceof DashboardApiError)
    assert.equal(error.code, 'TEAM_NOT_LIVE')
    assert.equal(error.status, 409)
    const info = model.safetyErrorInfo(error, 'vi')
    assert.equal(info.code, 'team_not_live')
    assert.equal(info.isRevision, false)
    assert.equal(info.text, loc.safetyMessage('vi', 'safety.error.team_not_live'))
    return true
  })
  await assert.rejects(() => api.activateEmergencyStop('s', 'team-a', 'stop', { fetchImpl: async () => json({ ok: false, error: 'stale' }, 409) }), (error) => error instanceof DashboardApiError && error.code === 'conflict' && model.safetyErrorInfo(error, 'en').isRevision === false || error.code === 'conflict')
  await assert.rejects(() => api.fetchUsageReport('s', undefined, { fetchImpl: async () => { throw new TypeError('offline') } }), (error) => error instanceof DashboardApiError && error.code === 'network_error' && error.status === 0)
  await assert.rejects(() => api.verifyExportedSecurityAudit('s', {}, undefined, { fetchImpl: async () => json({ ok: false, code: 'audit_unavailable', error: 'unavailable' }, 503) }), (error) => {
    assert.equal(error.code, 'audit_unavailable')
    assert.equal(error.status, 503)
    assert.equal(model.safetyErrorInfo(error, 'zh').code, 'audit_unavailable')
    return true
  })
})

test('permission matrix: role mapping is explicit, conservative for unknown roles and never claims enforcement without a hardened policy', () => {
  assert.deepEqual(model.resolvePolicyRole('lead'), { roleKey: 'lead', matched: 'exact' })
  assert.deepEqual(model.resolvePolicyRole('Team Captain'), { roleKey: 'lead', matched: 'keyword' })
  assert.deepEqual(model.resolvePolicyRole('QA reviewer'), { roleKey: 'reviewer', matched: 'keyword' })
  assert.deepEqual(model.resolvePolicyRole('Security Researcher'), { roleKey: 'observer', matched: 'keyword' })
  assert.deepEqual(model.resolvePolicyRole('Backend Engineer'), { roleKey: 'implementer', matched: 'keyword' })
  assert.deepEqual(model.resolvePolicyRole(''), { roleKey: 'member', matched: 'missing' })
  assert.deepEqual(model.resolvePolicyRole('mystery-wizard'), { roleKey: 'observer', matched: 'unknown' })
  assert.deepEqual(model.resolvePolicyRole('mystery-wizard', 'member', 'reviewer'), { roleKey: 'reviewer', matched: 'unknown' })
  const members = [{ id: 'm1', name: 'Minh', role: 'captain', fallbackActive: true }, { id: 'm2', name: 'New', role: 'mystery-wizard' }]
  const projected = model.projectMembers({ mode: 'sandbox', hardening: { rolePolicy: { enforced: true, defaultRole: 'member', unknownRole: 'observer', matrix: { observer: { tools: [], filesystem: 'read', network: 'none', process: 'none', secrets: 'none' } } } } }, members)
  assert.deepEqual(projected.map((p) => [p.declaredRole, p.roleKey, p.matched]), [['captain', 'lead', 'keyword'], ['mystery-wizard', 'observer', 'unknown']])
  assert.equal(projected[0].fallbackActive, true)
  assert.equal(projected[1].fallbackActive, false)
  assert.ok(projected[1].grant)
  assert.equal(projected[0].grant, undefined)
  const rows = model.roleMatrixRows(undefined)
  assert.deepEqual(rows.map((r) => r.role), ['lead', 'implementer', 'reviewer', 'observer', 'member'])
  assert.ok(rows.every((r) => r.grant === undefined))
  assert.equal(model.roleEnforced({ mode: 'sandbox', hardening: { rolePolicy: { enforced: true } } }), false, 'sandbox policy is not hardened enforcement')
  assert.equal(model.roleEnforced({ mode: 'hardened', hardening: { rolePolicy: { enforced: false } } }), false)
  assert.equal(model.roleEnforced({ mode: 'hardened', hardening: { rolePolicy: { enforced: true } } }), true)
  assert.equal(model.toolsGrantText(undefined, tr), '—')
  assert.equal(model.toolsGrantText({ tools: 'all', filesystem: 'write', network: 'egress', process: 'spawn', secrets: 'lease' }, tr), loc.safetyMessage('vi', 'safety.grant.all'))
})

test('network policy form mirrors host parser: valid hosts/schemes normalize; injection and malformed entries are rejected', () => {
  assert.deepEqual(model.networkDraftFromPolicy(null), model.DEFAULT_NETWORK_DRAFT)
  assert.deepEqual(model.networkDraftFromPolicy({ allowedHosts: ['api.example.com', '*.github.com'], allowedSchemes: ['https', 'http'], allowOpaqueTools: ['fetch'] }), { hosts: 'api.example.com, *.github.com', schemes: 'https, http', opaque: 'fetch' })
  const valid = model.validateNetworkDraft({ hosts: ' API.Example.com , *.github.com:443, [2001:db8::1]\napi.example.com ', schemes: 'HTTPS, http', opaque: 'fetch, web.search ' }, tr)
  assert.deepEqual(valid.errors, {})
  assert.deepEqual(valid.policy, { allowedHosts: ['api.example.com', '*.github.com:443', '[2001:db8::1]'], allowedSchemes: ['https', 'http'], allowOpaqueTools: ['fetch', 'web.search'] })
  const badHost = model.validateNetworkDraft({ hosts: 'https://evil.example/path', schemes: 'https', opaque: '' }, tr)
  assert.equal(badHost.policy, undefined)
  assert.equal(badHost.errors.hosts, tr('safety.netcfg.validation.host'))
  assert.ok(model.validateNetworkDraft({ hosts: 'user@example.com', schemes: 'https', opaque: '' }, tr).errors.hosts)
  assert.ok(model.validateNetworkDraft({ hosts: 'example.com', schemes: 'ftp', opaque: '' }, tr).errors.schemes)
  assert.equal(model.validateNetworkDraft({ hosts: 'example.com', schemes: 'https', opaque: 'bad tool;rm' }, tr).errors.opaque, tr('safety.netcfg.validation.opaque'))
  assert.equal(model.validateNetworkDraft({ hosts: 'example.com', schemes: 'https', opaque: 'bad tool;rm' }, tr).policy, undefined)
})

test('secret vault validators: reject credential-shaped or malformed input and build contract-shaped reference/lease requests', () => {
  assert.equal(model.secretLocatorProblem('env', 'OPENAI_API_KEY'), undefined)
  assert.equal(model.secretLocatorProblem('env', 'openai_api_key'), 'format')
  assert.equal(model.secretLocatorProblem('env', 'sk-proj-abcdefghijklmnopqrstuv'), 'plaintext')
  assert.equal(model.secretLocatorProblem('env', 'OPENAI_API_KEY=sk-test'), 'plaintext')
  assert.equal(model.secretLocatorProblem('env', 'A'.repeat(44)), 'plaintext')
  assert.equal(model.secretLocatorProblem('env', 'A B'), 'plaintext')
  assert.equal(model.secretLocatorProblem('host', 'host://keychain/openai/team-key'), undefined)
  assert.equal(model.secretLocatorProblem('vault', 'vault://kv/teams/alpha#provider-key'), undefined)
  assert.equal(model.secretLocatorProblem('opaque', 'ref://provider/account/key-1'), undefined)
  assert.equal(model.secretLocatorProblem('opaque', 'ab'), 'reference')
  assert.equal(model.secretLocatorProblem('opaque', 'plain-locator'), 'format')
  const bad = model.validateRegisterDraft({ name: 'openai', provider: 'env', reference: 'sk-proj-1234567890abcdefgh' }, tr)
  assert.equal(bad.request, undefined)
  assert.equal(bad.errors.reference, tr('safety.sec.validation.referencePlaintext'))
  assert.ok(model.validateRegisterDraft({ name: 'bad name', provider: 'env', reference: 'OPENAI_API_KEY' }, tr).errors.name)
  assert.ok(model.validateRegisterDraft({ name: 'openai', provider: 'file', reference: 'OPENAI_API_KEY' }, tr).errors.provider)
  const good = model.validateRegisterDraft({ name: ' openai ', provider: 'env', reference: ' OPENAI_API_KEY ' }, tr)
  assert.deepEqual(good.errors, {})
  assert.deepEqual(good.request, { name: 'openai', provider: 'env', reference: 'OPENAI_API_KEY' })
  const badLease = model.validateLeaseDraft({ secretId: '', agentId: '', taskId: '', ttlSeconds: '0', maxUses: '1001' }, tr)
  assert.ok(badLease.errors.secretId && badLease.errors.agentId && badLease.errors.ttlSeconds && badLease.errors.maxUses)
  const lease = model.validateLeaseDraft({ secretId: 'sec-1', agentId: 'agent-1', taskId: ' t-9 ', ttlSeconds: '60', maxUses: '2' }, tr)
  assert.deepEqual(lease.errors, {})
  assert.deepEqual(lease.request, { secretId: 'sec-1', agentId: 'agent-1', ttlMs: 60000, maxUses: 2, taskId: 't-9' })
})

test('audit parser and trusted-head pin: rejects malformed bundles/limits and normalizes valid pins', () => {
  assert.equal(model.parseAuditLimit(''), undefined)
  assert.equal(model.parseAuditLimit(' 25 '), 25)
  assert.equal(model.parseAuditLimit('500'), 500)
  for (const bad of ['0', '501', '-1', '1.5', 'abc', '1e3', '9'.repeat(30)]) assert.equal(model.parseAuditLimit(bad), null, bad)
  assert.equal(model.MAX_AUDIT_EXPORT_LIMIT, 500)
  assert.deepEqual(model.parseAuditBundle('not json'), { error: 'invalidJson' })
  for (const wrong of ['[]', 'null', '{}', '{"schema":"other","events":[]}', '{"schema":"security-audit-export/v1","events":{}}']) assert.deepEqual(model.parseAuditBundle(wrong), { error: 'notExport' }, wrong)
  const bundle = JSON.stringify({ schema: 'dsh-agent-teams/security-audit-export/v1', events: [], head: { seq: 0, hash: '00' } })
  assert.equal(model.parseAuditBundle(bundle).audit.schema, 'dsh-agent-teams/security-audit-export/v1')
  assert.deepEqual(model.parseTrustedHead('', '   '), {})
  assert.deepEqual(model.parseTrustedHead('5', 'ABCDEF0123456789abcdef0123456789'), { head: { seq: 5, hash: 'abcdef0123456789abcdef0123456789' } })
  for (const [seq, hash] of [['abc', 'abcdef0123456789'], ['5', 'short'], ['-1', 'abcdef0123456789'], ['5', 'z'.repeat(32)], ['9007199254740993', 'abcdef0123456789']]) assert.deepEqual(model.parseTrustedHead(seq, hash), { error: true }, seq + '/' + hash)
  assert.equal(model.verificationSummary(undefined).ok, false)
  assert.deepEqual(model.verificationSummary({ ok: true, records: 3, head: { seq: 2, hash: 'aa' } }), { ok: true, records: 3, headSeq: 2, headHash: 'aa' })
})

test('audit freshness regression: comparison key changes for ANY tampered exported field and remains safe for cyclic objects', () => {
  const base = { schema: 'dsh-agent-teams/security-audit-export/v1', exportedAt: '2026-01-01T00:00:00Z', events: [{ seq: 1, type: 'secret_registered', hash: 'aaa', data: { name: 'openai' } }], localVerification: { ok: true, records: 1, head: { seq: 1, hash: 'abc' } } }
  const key = model.auditComparisonKey(base)
  assert.ok(key.length > 100)
  assert.notEqual(key, model.auditComparisonKey({ ...base, events: [{ seq: 1, type: 'secret_registered', hash: 'bbb', data: { name: 'openai' } }] }), 'event hash tamper must invalidate result')
  assert.notEqual(key, model.auditComparisonKey({ ...base, events: [{ seq: 1, type: 'secret_registered', hash: 'aaa', data: { name: 'changed' } }] }), 'nested payload tamper must invalidate result')
  assert.notEqual(key, model.auditComparisonKey({ ...base, exportedAt: '2026-01-02T00:00:00Z' }))
  assert.equal(model.auditComparisonKey(undefined), '')
  const cyclic = { schema: 'security-audit-export/v1', exportedAt: 'x', events: [] }; cyclic.self = cyclic
  const fallback = model.auditComparisonKey(cyclic)
  assert.ok(typeof fallback === 'string' && fallback.length > 0)
  const ui = source('SafetyCenter.tsx')
  const modelSrc = source('safety-model.ts')
  assert.ok(modelSrc.includes('return JSON.stringify(audit)'), 'comparison must fingerprint the full export, not only its summary')
  assert.ok(ui.includes("const expectedKey = evidenceKey + '|pin:' + (pin.head === undefined ? '' : pin.head.seq + ':' + pin.head.hash)"), 'verified result is bound to pin and evidence')
  assert.ok(ui.includes('const resultFresh = verifyResult !== undefined && currentVerifyKey !== undefined && verifyCheckedKey === currentVerifyKey'), 'stale verification cannot display as fresh')
})

test('cost forms: estimate and preflight validation convert to bounded integer token payloads with provenance intact', () => {
  const estimate = { ...model.DEFAULT_ESTIMATE_DRAFT, requestId: ' req-1 ', model: ' deepseek-chat ', input: '300', output: '100', cacheRead: '20', cacheWrite: '10', projectId: ' p-1 ', memberId: ' m-1 ' }
  const okEstimate = model.validateEstimateDraft(estimate, tr)
  assert.deepEqual(okEstimate.errors, {})
  assert.deepEqual(okEstimate.input, { request_id: 'req-1', model: 'deepseek-chat', tokens: { input: 300, output: 100, cacheRead: 20, cacheWrite: 10 }, project_id: 'p-1', member_id: 'm-1' })
  assert.equal(model.validateEstimateDraft(model.DEFAULT_ESTIMATE_DRAFT, tr).input, undefined)
  assert.ok(model.validateEstimateDraft({ ...estimate, requestId: 'bad id' }, tr).errors.requestId)
  assert.ok(model.validateEstimateDraft({ ...estimate, requestId: 'bad$id' }, tr).errors.requestId)
  assert.ok(model.validateEstimateDraft({ ...estimate, model: '' }, tr).errors.model)
  assert.ok(model.validateEstimateDraft({ ...estimate, input: '0', output: '0' }, tr).errors.input)
  assert.ok(model.validateEstimateDraft({ ...estimate, input: '-1' }, tr).errors.input)
  assert.ok(model.validateEstimateDraft({ ...estimate, input: '1.5' }, tr).errors.input)
  assert.ok(model.validateEstimateDraft({ ...estimate, cacheRead: '-1' }, tr).errors.cacheRead)
  assert.ok(model.validateEstimateDraft({ ...estimate, cacheRead: 'abc' }, tr).errors.cacheRead, 'cache token counts must be integers')
  const draft = { teamId: ' team-a ', model: ' deepseek-chat ', projectId: 'p-1', memberId: 'm-1', input: '300', output: '100', cacheRead: '20', cacheWrite: '' }
  const ok = model.validatePreflightDraft(draft, tr)
  assert.deepEqual(ok.errors, {})
  assert.deepEqual(ok.input, { teamId: 'team-a', model: 'deepseek-chat', project_id: 'p-1', member_id: 'm-1', request_tokens: { input: 300, output: 100, cacheRead: 20 } })
  const optional = model.validatePreflightDraft({ teamId: 'team-a', model: 'deepseek-chat', projectId: '', memberId: '', input: '', output: '', cacheRead: '', cacheWrite: '' }, tr)
  assert.deepEqual(optional.input, { teamId: 'team-a', model: 'deepseek-chat' })
  assert.ok(model.validatePreflightDraft({ ...draft, teamId: ' ' }, tr).errors.teamId)
  assert.ok(model.validatePreflightDraft({ ...draft, model: '' }, tr).errors.model)
  assert.ok(model.validatePreflightDraft({ ...draft, input: '0', output: '0' }, tr).errors.input)
})

test('preflight and cost presentation: advisory versus hard gate, unavailable state and provenance are not fabricated', () => {
  assert.deepEqual(model.preflightView(undefined), { available: false, advisory: true, hardGate: false, verdict: 'block', reasons: [] })
  const unavailable = model.preflightView({ available: false, advisory: false, hardGate: true, verdict: 'block', code: 'state_unavailable', reason: 'runtime state missing' })
  assert.equal(unavailable.available, false)
  assert.equal(unavailable.advisory, false)
  assert.equal(unavailable.hardGate, true)
  assert.deepEqual(unavailable.reasons, [], 'no invented budget explanations when the host returns no decision')
  assert.equal(unavailable.code, 'state_unavailable')
  const allowed = model.preflightView({ available: true, decision: { verdict: 'allow', allowed: true, reasons: [] } })
  assert.equal(allowed.advisory, true, 'advisory default when host omits the field')
  assert.equal(allowed.hardGate, false, 'hard gate must be explicitly true')
  const warned = model.preflightView({ available: true, advisory: true, hardGate: false, decision: { verdict: 'warn', allowed: true, reasons: [{ code: 'budget_warning', scope: 'team', scopeId: 'team-a' }] } })
  assert.equal(warned.available, true)
  assert.equal(warned.verdict, 'warn')
  assert.equal(warned.reasons[0].code, 'budget_warning')
  assert.equal(warned.decision.allowed, true)
  const views = ['allow', 'warn', 'block'].map((v) => model.preflightVerdictText(v, tr))
  assert.equal(new Set(views).size, 3)
  for (const locale of ['vi', 'en', 'zh']) for (const verdict of ['allow', 'warn', 'block']) assert.equal(model.preflightVerdictText(verdict, loc.safetyTranslator(locale)), loc.safetyMessage(locale, 'safety.cost.preflight.' + verdict))
  assert.equal(model.reasonLabel('budget_exhausted', tr), tr('safety.cost.reason.budget_exhausted'))
  assert.equal(model.reasonLabel('new_provider_rule', tr, 'Raw provider rule'), 'Raw provider rule')
  assert.equal(model.gateText(true, tr), tr('safety.status.healthy'))
  assert.equal(model.gateText(false, tr), tr('safety.ov.sandbox.unavailable'))
})

test('cost formatting: unknown amounts stay em dash, currency follows locale, token/duration helpers are defensive', () => {
  assert.equal(model.safetyCostText(undefined, 'vi'), '—')
  assert.equal(model.safetyCostText(null, 'en'), '—')
  assert.equal(model.safetyCostText('not-a-number', 'zh'), '—')
  assert.equal(model.safetyCostText(Number.NaN, 'vi'), '—')
  assert.equal(model.safetyCostText(1.25, 'en'), '$1.25')
  assert.equal(model.safetyCost({ valueUsd: null }, 'vi'), '—')
  assert.match(model.safetyCost({ valueUsd: 0.42, exactUsd: '0.420000' }, 'vi'), /0,42/)
  assert.match(model.safetyCost({ valueUsd: 0.42, exactUsd: '0.420000' }, 'zh'), /0\.42/)
  assert.equal(api.costUsdText(null, 'en'), '—')
  assert.equal(api.costUsdText({ valueUsd: 1.5, exactUsd: '1.500000' }, 'en'), '$1.50')
  assert.equal(api.usageCurrency(undefined), 'USD')
  assert.equal(api.usageCurrency({ currency: 'EUR' }), 'EUR')
  assert.equal(model.aggregateTokens(undefined), 0)
  assert.equal(model.aggregateTokens({ totalTokens: Number.NaN }), 0)
  assert.equal(model.aggregateTokens({ totalTokens: 1234 }), 1234)
  assert.equal(model.safetyDuration(undefined), '—')
  assert.equal(model.safetyDuration(1500), '1.5s')
  assert.equal(model.safetyDuration(120000), '2m')
  assert.equal(model.safetyDuration(7200000), '2h')
  assert.equal(model.safetyDuration(172800000), '2d')
  assert.equal(model.budgetStateKey('exhausted'), 'exhausted')
  assert.equal(model.budgetStateKey('surprising'), 'unknown')
  const note = model.safetyCostNote({ lowerBound: true, complete: false, unpricedTokens: 5 }, tr)
  assert.ok(note.includes(tr('safety.cost.kpi.lowerBound')))
})

test('SafetyCenter server shell: renders in VI/EN/ZH with real ARIA tabs, live status and no undefined text', () => {
  const props = { workspaceSessionId: 'sess-1', teamId: 'team-a', teamName: 'Đội An Toàn', lifecycleState: 'live', members: [{ id: 'm1', name: 'Minh', role: 'lead' }] }
  let viHtml = ''
  for (const locale of ['vi', 'en', 'zh']) {
    const html = renderToStaticMarkup(React.createElement(SafetyCenter, { ...props, locale }))
    if (locale === 'vi') viHtml = html
    assert.ok(html.includes('data-safety-center'), locale + ' center marker')
    assert.ok(html.includes('data-safety-state="loading"'), locale + ' initial loading state')
    assert.ok(html.includes('role="tablist"'), locale + ' tablist')
    assert.equal((html.match(/role="tab"/g) ?? []).length, 5, locale + ' five safety modes')
    for (const mode of ['overview', 'approvals', 'secrets', 'audit', 'cost']) assert.ok(html.includes('data-safety-mode="' + mode + '"'), locale + ' ' + mode)
    assert.ok(html.includes('aria-selected="true"'), locale + ' selected tab')
    assert.ok(html.includes('aria-controls="at-safety-panel-overview"'), locale + ' tab panel relationship')
    assert.ok(html.includes('data-safety-loading') && html.includes('role="status"'), locale + ' loading status')
    assert.ok(html.includes(esc(loc.safetyMessage(locale, 'safety.title'))), locale + ' title')
    assert.ok(html.includes(esc(loc.safetyMessage(locale, 'safety.mode.overview'))), locale + ' localized overview label')
    assert.equal(html.includes('undefined'), false, locale + ' leaked undefined')
    assert.equal(html.includes('NaN'), false, locale + ' leaked NaN')
    assert.equal(html.includes('safety.' + 'mode.'), false, locale + ' leaked translation key')
  }
  assert.notEqual(viHtml, renderToStaticMarkup(React.createElement(SafetyCenter, { ...props, locale: 'en' })))
})

test('SafetyCenter accessibility and read-only gating: keyboard tabs, modal focus trap/Escape, no unsafe HTML or raw secrets', () => {
  const ui = source('SafetyCenter.tsx')
  assert.ok(ui.includes("if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeDialog(); return }"), 'Escape closes confirmation/detail dialog')
  assert.ok(ui.includes("if (event.key !== 'Tab') return;"), 'focus is trapped while modal is open')
  assert.ok(ui.includes('const target = dialogReturnFocus.current; dialogReturnFocus.current = null; if (target !== null && target.isConnected) target.focus()'), 'focus restoration on close')
  assert.ok(ui.includes("if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return"), 'arrow-key tab navigation')
  assert.ok(ui.includes("window.setTimeout(() => document.getElementById('at-safety-mode-' + next)?.focus(), 0)"), 'roving tab focus follows arrow selection')
  assert.ok(ui.includes('role="dialog" aria-modal="true"'), 'dialog is modal to assistive tech')
  assert.ok(ui.includes('aria-live'), 'async notices are announced')
  assert.ok(ui.includes("aria-busy={busy === 'network_set'}") && ui.includes("aria-busy={busy === 'secret_register'}") && ui.includes('aria-busy={busyNow}'), 'busy indicators wired to real mutations')
  assert.equal(ui.includes('dangerouslySetInnerHTML'), false)
  assert.equal(ui.includes('eval('), false)
  assert.equal(ui.includes('console.log'), false)
  assert.ok(ui.includes('data-safety-approvals-unwired'), 'approvals exposes unavailable adapter state instead of fake buttons')
  assert.ok(ui.includes('data-safety-vault-unwired'), 'vault exposes unavailable adapter state instead of fake storage')
  assert.ok(ui.includes('data-safety-stale'), 'audit result exposes stale state')
  assert.ok(ui.includes("if (estimateBusy || !live) return"), 'read-only teams cannot record estimates')
  assert.ok(ui.includes('disabled={!live || estimateBusy}'), 'estimate controls are disabled when not live')
  assert.ok(ui.includes('data-safety-estimate-readonly'), 'read-only cost reason is shown')
  assert.ok(ui.includes("const live = lifecycleState === 'live'"), 'live is derived from actual lifecycle state')
  assert.ok(ui.includes('setActionError(undefined)'), 'action errors are reset before new attempts')
  const dash = source('TeamDashboard.tsx')
  assert.ok(dash.includes("tab === 'safety'") && dash.includes('<SafetyCenter workspaceSessionId={sharedSessionId} teamId={teamId}'), 'safety center is mounted in the real dashboard tab')
  assert.ok(dash.includes("aria-controls={'at-panel-' + id}") && dash.includes("role=\"tabpanel\" id={'at-panel-' + tab}"), 'dashboard tab relationship remains wired')
  assert.ok(dash.includes("if (key === 'a') { event.preventDefault(); setTab('safety') }"), 'Alt+A shortcut still opens safety')
})

test('role policy matrix & effective member routes: closed-vocabulary translations, raw fallbacks and enforcement honesty', () => {
  const snapshot = {
    ok: true, mode: 'hardened',
    hardening: {
      rolePolicy: {
        version: 3, enforced: true, defaultRole: 'member', unknownRole: 'observer',
        matrix: {
          lead: { tools: 'all', filesystem: 'write', network: 'allowlist', process: 'confined', secrets: 'issue' },
          implementer: { tools: ['read_only', 'coordination', 'network', 'filesystem_write', 'shell'], filesystem: 'write', network: 'allowlist', process: 'confined', secrets: 'issue' },
          reviewer: { tools: ['read_only', 'coordination', 'network', 'shell'], filesystem: 'read', network: 'allowlist', process: 'confined', secrets: 'lease' },
          observer: { tools: ['read_only', 'coordination'], filesystem: 'read', network: 'none', process: 'none', secrets: 'none' },
          member: { tools: 'all', filesystem: 'write', network: 'any', process: 'any', secrets: 'issue' },
        },
      },
    },
  }
  const rows = model.roleMatrixRows(snapshot)
  assert.deepEqual(rows.map((r) => r.role), ['lead', 'implementer', 'reviewer', 'observer', 'member'])
  assert.ok(rows.every((r) => r.grant !== undefined), 'published grants are surfaced per role')
  assert.ok(model.roleMatrixRows(undefined).every((r) => r.grant === undefined), 'unpublished matrix is not invented')
  assert.equal(model.roleEnforced(snapshot), true)
  assert.equal(model.roleEnforced({ ...snapshot, mode: 'standard' }), false, 'standard mode is advisory even if the policy flag claims enforcement')
  assert.equal(model.roleEnforced({ ...snapshot, hardening: { ...snapshot.hardening, rolePolicy: { ...snapshot.hardening.rolePolicy, enforced: false } } }), false)
  assert.equal(model.roleEnforced(undefined), false)
  for (const locale of ['vi', 'en', 'zh']) {
    const tr = loc.safetyTranslator(locale)
    const levels = [
      ['filesystem', 'read', 'safety.fs.read'], ['filesystem', 'write', 'safety.fs.write'],
      ['network', 'none', 'safety.net.none'], ['network', 'allowlist', 'safety.net.allowlist'], ['network', 'any', 'safety.net.any'],
      ['process', 'none', 'safety.proc.none'], ['process', 'confined', 'safety.proc.confined'], ['process', 'any', 'safety.proc.any'],
      ['secrets', 'none', 'safety.secrets.none'], ['secrets', 'lease', 'safety.secrets.lease'], ['secrets', 'issue', 'safety.secrets.issue'],
    ]
    for (const [kind, value, key] of levels) {
      assert.equal(loc.safetyHasMessage(key), true, 'missing grant label ' + key)
      assert.equal(model.grantLevelText(kind, value, tr), loc.safetyMessage(locale, key), kind + '=' + value + ' ' + locale)
    }
    assert.equal(model.grantLevelText('network', 'future_level', tr), 'future_level', 'unknown host vocabulary stays raw instead of guessed')
    assert.equal(model.grantLevelText('secrets', '', tr), '—')
    assert.equal(model.grantLevelText('process', undefined, tr), '—')
    for (const [value, key] of [['primary', 'safety.route.primary'], ['fallback', 'safety.route.fallback'], ['manual', 'safety.route.manual']]) {
      assert.equal(model.routeSourceText(value, tr), loc.safetyMessage(locale, key))
    }
    assert.equal(model.routeSourceText('synthetic_future_route', tr), 'synthetic_future_route')
    assert.equal(model.routeSourceText('   ', tr), '—')
    for (const role of model.SAFETY_ROLE_KEYS) assert.equal(loc.safetyHasMessage('safety.role.' + role), true, 'role label ' + role)
    for (const kind of ['missing', 'keyword', 'exact', 'unknown']) assert.equal(loc.safetyHasMessage('safety.match.' + kind), true, 'mapping label ' + kind)
    assert.equal(tr('safety.grant.all').length > 0, true)
    assert.equal(model.toolsGrantText(snapshot.hardening.rolePolicy.matrix.implementer, tr), snapshot.hardening.rolePolicy.matrix.implementer.tools.map((risk) => model.riskText(risk, tr)).join(', '))
  }
  const projected = model.projectMembers(snapshot, [
    { id: 'm1', name: 'Minh', role: 'captain', provider: 'deepseek', model: 'deepseek-chat' },
    { id: 'm2', name: 'An', role: 'backend-dev', provider: 'deepseek', model: 'deepseek-chat', initialProvider: 'anthropic', initialModel: 'claude-sonnet-4', fallbackActive: true, routeSource: 'fallback' },
    { id: 'm3', name: 'Chi', role: 'reviewer' },
    { id: 'm4', name: 'Bình', role: 'tester' },
    { id: 'm5', name: 'Lan', role: 'research-analyst' },
    { id: 'm6', name: 'Khách', provider: 'deepseek', model: 'deepseek-chat' },
  ])
  assert.deepEqual(projected.map((m) => [m.id, m.roleKey, m.matched]), [['m1', 'lead', 'keyword'], ['m2', 'observer', 'unknown'], ['m3', 'reviewer', 'exact'], ['m4', 'reviewer', 'keyword'], ['m5', 'observer', 'keyword'], ['m6', 'member', 'missing']])
  assert.equal(projected[1].fallbackActive, true)
  assert.equal(projected[1].routeSource, 'fallback')
  assert.equal(projected[1].initialProvider, 'anthropic')
  assert.equal(projected[1].initialModel, 'claude-sonnet-4')
  assert.deepEqual(projected[1].grant, snapshot.hardening.rolePolicy.matrix.observer, 'unknown declared role receives the conservative observer grant, not a permissive default')
  assert.equal(projected[1].grant.secrets, 'none')
  assert.deepEqual(projected[0].grant, snapshot.hardening.rolePolicy.matrix.lead)
  assert.deepEqual(projected[5].grant, snapshot.hardening.rolePolicy.matrix.member, 'a missing role maps to the default role and uses that role grant')
  const sparse = { ...snapshot, hardening: { ...snapshot.hardening, rolePolicy: { ...snapshot.hardening.rolePolicy, matrix: { lead: snapshot.hardening.rolePolicy.matrix.lead } } } }
  const projectedSparse = model.projectMembers(sparse, [{ id: 'm7', name: 'Mới' }])
  assert.equal(projectedSparse[0].roleKey, 'member')
  assert.equal(projectedSparse[0].matched, 'missing')
  assert.equal(projectedSparse[0].grant, undefined, 'no grant is fabricated when the mapped role is unpublished')
  assert.equal(projected[0].fallbackActive, false)
  assert.equal(projected[1].declaredRole, 'backend-dev')
})

test('safety overview: role matrix & effective member routes are wired, accessible and responsive at 390px', () => {
  const ui = source('SafetyCenter.tsx')
  const css = source('SafetyCenter.module.css')
  const matrixAt = ui.indexOf('data-safety-card="role-matrix"')
  const membersAt = ui.indexOf('data-safety-card="members"')
  const limitsAt = ui.indexOf('data-safety-limitations')
  assert.ok(matrixAt > 0 && membersAt > matrixAt && limitsAt > membersAt, 'overview order: matrix, members, then global limitations disclosure')
  for (const marker of ['data-safety-role-enforced={enforced ? \'true\' : \'false\'}', 'data-safety-enforcement={enforced ? \'enforced\' : \'advisory\'}', 'tr(\'safety.auth.enforced\')', 'tr(\'safety.auth.notEnforced\')']) assert.ok(ui.includes(marker), 'missing enforcement indicator: ' + marker)
  assert.ok(ui.includes('data-safety-matrix role="region" aria-label={tr(\'safety.auth.title\')} tabIndex={0}'), 'horizontal table scroll region is named and keyboard focusable')
  assert.ok(ui.includes('<caption className={css.srOnly}>{tr(\'safety.auth.title\')}</caption>'), 'table has a caption')
  assert.ok(ui.includes('<th scope="row">{tr(\'safety.role.\' + row.role)}</th>'), 'role header is a row header')
  for (const cap of ['tools', 'filesystem', 'network', 'process', 'secrets']) {
    assert.ok(ui.includes('data-grant-capability="' + cap + '"'), 'matrix cell missing for ' + cap)
    assert.ok(ui.includes('data-grant-value={g === undefined ? \'unpublished\' :'), 'missing grant must be marked unpublished for ' + cap)
  }
  assert.ok(ui.includes('matrixPublished = matrixRows.some(row => row.grant !== undefined)'), 'missing grants are not rendered as permissive defaults')
  assert.ok(ui.includes('data-safety-matrix-empty>{tr(\'safety.auth.emptyMatrix\')}'), 'unpublished matrix gets a clear empty state')
  assert.ok(ui.includes('grantLevelText(\'filesystem\', g.filesystem, tr)') && ui.includes('grantLevelText(\'network\', g.network, tr)') && ui.includes('grantLevelText(\'process\', g.process, tr)') && ui.includes('grantLevelText(\'secrets\', g.secrets, tr)'), 'capability values use pure localized mapping')
  assert.ok(ui.includes('toolsGrantText(g, tr)'), 'tool classes use existing localized risk labels')
  assert.ok(ui.includes('roleLimitations.length > 0 && <details className={css.disclosure} data-safety-role-limitations><summary>{tr(\'safety.auth.limitations\')}'), 'policy limitations stay available as disclosure')
  assert.ok(ui.includes('data-safety-member={member.id} data-fallback-active={member.fallbackActive ? \'true\' : \'false\'} data-policy-role={member.roleKey} data-role-match={member.matched}'), 'member rows expose effective policy mapping and fallback state')
  assert.ok(ui.includes('tr(\'safety.role.\' + member.roleKey)') && ui.includes('tr(\'safety.match.\' + member.matched)'), 'member policy role and mapping reason are localized')
  assert.ok(ui.includes('data-safety-member-fallback>{tr(\'safety.members.fallbackActive\')}'), 'active fallback is visibly labeled')
  assert.ok(ui.includes('data-safety-initial-route>{tr(\'safety.members.initialRoute\')}'), 'initial route is shown alongside active fallback')
  assert.ok(ui.includes('routeSourceText(source, tr)'), 'route source is localized through the pure helper')
  assert.ok(ui.includes('data-safety-members-empty>{tr(\'safety.members.empty\')}'), 'no-member state is explained')
  assert.equal(ui.includes('dangerouslySetInnerHTML'), false)
  assert.ok(css.includes('.matrixWrap { max-width: 100%; overflow-x: auto;'), 'wide matrix scrolls inside its own container')
  assert.ok(css.includes('.matrixWrap:focus-visible { outline: 2px solid'), 'scroll region has visible keyboard focus')
  assert.ok(css.includes('.grantShort { white-space: nowrap; }') && css.includes('min-width: 112px; max-width: 190px;'), 'short grant values stay on one line and tool grants keep readable width')
  assert.ok(css.includes('.memberRow { display: grid; grid-template-columns: minmax(120px, .75fr) minmax(190px, 1.1fr) minmax(210px, 1.35fr);'), 'members use compact three-column rows on desktop')
  assert.ok(css.includes('.memberRow { grid-template-columns: minmax(0, 1fr);'), 'members collapse to one column on narrow screens')
  assert.equal(css.includes('position: sticky'), false, 'matrix must not overlay unreadable columns while scrolling')
})
