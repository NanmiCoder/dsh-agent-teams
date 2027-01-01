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
const loc = await import('../lib/client/v05-locales.js')
const api = await import('../lib/client/v05-api.js')
const model = await import('../lib/client/v05-model.js')
const { SharedWorkspacePanel } = await import('../lib/client/V05WorkspacePanel.js')
const { ReplayPanel } = await import('../lib/client/V05ReplayPanel.js')
const { ReportsPanel } = await import('../lib/client/V05ReportsPanel.js')
const { TemplateStudio } = await import('../lib/client/V05TemplateStudio.js')
hook.deregister()
const SESSION = 'sess-ui'
const TEAM = 'team-a'
const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
function fake(effect) {
  const calls = []
  const fetchImpl = async (url, init = {}) => { calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body === undefined ? undefined : JSON.parse(init.body), init }); return effect(String(url), init, calls.length) }
  return { calls, fetchImpl }
}

test('v05 dictionaries: tri-lingual parity, placeholders and complete audit literals', () => {
  const source = readFileSync(new URL('../src/client/v05-locales.ts', import.meta.url), 'utf8')
  const rows = [...source.matchAll(/^\s+\[([^\]]+)\],$/gm)].map((m) => m[1]).filter((row) => row.startsWith("'"))
  assert.ok(rows.length >= 530, 'expected a broad v05 dictionary, got ' + rows.length)
  const parsed = rows.map((row) => [...row.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]))
  for (const cells of parsed) {
    if (cells.length !== 4) continue // code fragments such as parameter arrays are not dictionary rows
    const [key, vi, en, zh] = cells
    assert.ok(vi && en && zh, 'empty translation ' + key)
    assert.equal(placeholders(vi), placeholders(en), 'vi/en placeholders ' + key)
    assert.equal(placeholders(vi), placeholders(zh), 'vi/zh placeholders ' + key)
    assert.equal(loc.v05HasMessage(key), true, 'duplicate or unindexed ' + key)
    for (const lc of ['vi', 'en', 'zh']) assert.ok(loc.v05Message(lc, key).length > 0, lc + ' ' + key)
  }
  const root = new URL('../src/client/', import.meta.url)
  const literals = new Set()
  for (const file of ['V05WorkspacePanel.tsx', 'V05ReplayPanel.tsx', 'V05ReportsPanel.tsx', 'V05TemplateStudio.tsx']) {
    const text = readFileSync(new URL(file, root), 'utf8')
    for (const m of text.matchAll(/\b(?:t|tr)\('([^']+)'/g)) { if (!m[1].endsWith('.')) literals.add(m[1]) }
  }
  assert.ok(literals.size > 300, 'expected many literal lookups, got ' + literals.size)
  for (const key of literals) assert.ok(loc.v05HasMessage(key), 'missing UI key: ' + key)
  for (const prefix of ['t2.varType.', 't2.rev.', 't2.importAction.', 't2.transfer.collision.']) {
    const keys = parsed.filter((cells) => cells.length === 4 && cells[0].startsWith(prefix)).map((cells) => cells[0])
    assert.ok(keys.length >= 4, prefix)
  }
  assert.equal(loc.v05ErrorText({ code: 'report_invalid_input_placeholder' }, 'en'), loc.v05Message('en', 'err.generic'))
})
test('v05 error mapping localizes backend codes and safely falls back for unknown values', () => {
  for (const code of ['invalid_request', 'invalid_content', 'limit_exceeded', 'storage_limit', 'unsupported_media_type', 'team_read_only', 'revision_conflict', 'not_found', 'team_not_found', 'team_purged', 'team_purging', 'network_error', 'workspace_not_found', 'report_invalid_input', 'report_limit', 'immutable', 'conflict', 'limit', 'invalid', 'captain_unavailable', 'corrupt_store', 'io_error', 'unsafe_path', 'download_failed', 'invalid_json']) {
    for (const lc of ['vi', 'en', 'zh']) {
      const text = loc.v05ErrorText({ code }, lc)
      assert.notEqual(text, 'err.' + code)
      assert.ok(text.length > 2)
    }
  }
  assert.equal(loc.v05ErrorText({ code: 'future_backend_code' }, 'vi'), loc.v05Message('vi', 'err.generic'))
  assert.equal(loc.v05ErrorText(new Error('boom'), 'en'), loc.v05Message('en', 'err.generic'))
  assert.equal(loc.v05ErrorText(null, 'zh'), loc.v05Message('zh', 'err.generic'))
})
test('v05 backend enum values are localized, unknown values remain verbatim data', () => {
  const sets = [
    ['status.', ['staged', 'halted', 'active', 'blocked', 'ready', 'completed', 'partial', 'failed', 'cancelled', 'empty', 'pending', 'claimed', 'in_progress', 'running', 'idle', 'working', 'removed']],
    ['rep.verdict.', ['pass', 'needs_revision', 'reject']],
    ['rep.kind.', ['work', 'requirements', 'implementation', 'verification', 'review', 'repair', 'integration']],
    ['rep.severity.', ['high', 'medium', 'low', 'info']],
    ['rep.priority.', ['high', 'normal', 'low']],
    ['cmp.dir.', ['higher_is_better', 'lower_is_better', 'neutral']],
    ['cmp.assess.', ['improved', 'regressed', 'unchanged', 'changed', 'not_assessed', 'not_comparable']],
    ['cmp.outcome.', ['improved', 'regressed', 'mixed', 'unchanged', 'incomparable']],
    ['rp.kind.', ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace', 'error']],
    ['ws.status.', ['proposed', 'accepted', 'rejected', 'superseded']],
    ['art.kind.', ['doc', 'diff', 'report', 'image', 'commit']],
  ]
  for (const [prefix, values] of sets) for (const value of values) for (const lc of ['vi', 'en', 'zh']) {
    assert.ok(loc.v05HasMessage(prefix + value), 'missing ' + prefix + value)
    assert.equal(model.enumText(prefix, value, lc), loc.v05Message(lc, prefix + value))
  }
  assert.equal(model.enumText('rep.verdict.', 'pass', 'vi'), 'Đạt')
  assert.equal(model.enumText('rep.verdict.', 'needs_revision', 'en'), 'Needs revision')
  assert.equal(model.taskKindText('en', 'implementation'), loc.v05Message('en', 'rep.kind.implementation'))
  assert.equal(model.replayKindLabel('vi', 'trace'), loc.v05Message('vi', 'rp.kind.trace'))
  assert.equal(model.artifactKindText('zh', 'diff'), loc.v05Message('zh', 'art.kind.diff'))
  assert.equal(model.replayKindLabel('vi', 'future-kind'), 'future-kind')
  assert.equal(model.replayKindLabel('vi', undefined), '—')
})
test('v05 number, duration, money and bounded raw-data formatting', () => {
  assert.equal(model.formatNumber(1234567, 'en'), '1,234,567')
  assert.equal(model.formatNumber(Infinity, 'en'), '—')
  assert.equal(model.formatBytes(0, 'en'), '0 B')
  assert.equal(model.formatBytes(1536, 'en'), '1.5 KB')
  assert.equal(model.formatBytes(-1, 'en'), '—')
  assert.match(model.formatDurationMs(850, 'en'), /850 ms/)
  assert.match(model.formatDurationMs(1500, 'en'), /1\.5 s/)
  assert.match(model.formatDurationMs(90000, 'vi'), /1,5 phút/)
  assert.match(model.formatDurationMs(90000, 'zh'), /分钟/)
  assert.match(model.formatDurationMs(7200000, 'en'), /^2 h/)
  assert.match(model.formatDurationMs(259200000, 'en'), /^3 d/)
  assert.equal(model.formatDurationMs(-1, 'en'), '—')
  assert.equal(model.formatPercent(0.75, 'en'), '75%')
  assert.equal(model.formatPercent(null, 'en'), '—')
  assert.match(model.formatUsd(0.42, 'en'), /\$0\.42/)
  assert.equal(model.formatUsd(null, 'en'), '—')
  assert.equal(model.formatDateTime('not-a-date', 'en'), '—')
  assert.equal(model.formatClock(undefined, 'en'), '—')
  assert.match(model.formatMinutesRange(30, 90, 'en'), / – /)
  assert.equal(model.formatMinutesRange(null, 3, 'en'), '—')
  assert.equal(model.formatMetricValue(2, 'count', 'en'), '2')
  assert.equal(model.formatMetricValue(null, 'count', 'en'), '—')
  assert.match(model.formatMetricDelta(0.5, 'usd', 'en'), /^\+\$0\.50/)
  assert.match(model.formatMetricDelta(-1000, 'ms', 'en'), /^−/)
  assert.equal(model.boundedJson({ a: 1 }).truncated, false)
  const big = model.boundedJson({ value: 'x'.repeat(50) }, 20)
  assert.equal(big.truncated, true)
  assert.ok(big.text.length <= 22)
  assert.equal(model.safeFileSlug('../..\\a b'), '..-..-a-b'); assert.ok(!/[\\/]/.test(model.safeFileSlug('../../a b'))); assert.equal(model.safeFileSlug('a b'), 'a-b'); assert.equal(model.safeFileSlug('x'.repeat(200)).length, 80)
  assert.equal(model.safeFileSlug('***', 'fallback'), 'fallback')
})
test('printable report is self-contained, localized and escapes untrusted report content', () => {
  const view = { schema: 'agent-teams-report-view', version: 1, kind: 'run', title: '<Team & "synthetic">', subtitle: '<script>alert(1)</script>', notice: 'Notice <b>x</b>', generatedAtMs: 1700000000000, metadata: [{ key: 'branch', label: 'Branch <x>', value: 'fix/a&b' }], sections: [{ id: 'summary', heading: 'Summary <img src=x onerror=1>', paragraphs: ['One <script>x</script>'], bullets: ['Bullet & more'], table: { columns: [{ key: 'name', label: 'Name <x>', align: 'left' }], rows: [['<i>cell</i>'], [null]] } }], exports: {} }
  const html = model.buildReportPrintDocument(view, 'vi', 1700000000000)
  assert.ok(html.startsWith('<!doctype html><html lang="vi">'))
  assert.ok(html.includes('&lt;Team &amp; &quot;synthetic&quot;&gt;'))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(!html.includes('<script>alert(1)'))
  assert.ok(!html.includes('<img src=x'))
  assert.ok(html.includes('&lt;i&gt;cell&lt;/i&gt;'))
  assert.ok(html.includes(loc.v05Message('vi', 'print.pdfNote')))
  assert.ok(html.includes(loc.v05Message('en', 'print.title')) === false)
  assert.ok(model.buildReportPrintDocument(view, 'en').includes('<html lang="en">'))
  assert.ok(model.buildReportPrintDocument(view, 'zh').includes('<html lang="zh">'))
  assert.ok(!/<(script|img|iframe|link)[^>]/i.test(html), 'print document must not contain active or remote elements')
})
test('shared workspace, artifact and action URLs encode scope and default to same-origin read-only requests', async () => {
  const wsUrl = new URL(api.sharedWorkspaceUrl(SESSION, TEAM, { q: 'ghi chú', type: 'decision', status: 'accepted', limit: 100, offset: 0 }), 'http://local')
  assert.equal(wsUrl.pathname, '/plugins/dsh-agent-teams/shared/workspace')
  assert.equal(wsUrl.searchParams.get('sessionId'), SESSION); assert.equal(wsUrl.searchParams.get('teamId'), TEAM)
  assert.equal(wsUrl.searchParams.get('q'), 'ghi chú'); assert.equal(wsUrl.searchParams.get('type'), 'decision'); assert.equal(wsUrl.searchParams.get('status'), 'accepted')
  assert.equal(new URL(api.sharedArtifactUrl(SESSION, TEAM, 'art/1'), 'http://local').searchParams.get('artifactId'), 'art/1')
  assert.equal(new URL(api.sharedArtifactUrl(SESSION, TEAM, 'art/1', true), 'http://local').searchParams.get('download'), '1')
  const { calls, fetchImpl } = fake(async (url, _init, call) => { if (url.includes('/shared/workspace')) return json({ schema: 'agent-teams-workspace-search', version: 1, teamId: TEAM, lifecycleState: 'live', readOnly: false, query: {}, total: 0, limit: 100, offset: 0, counts: { notes: 1, decisions: 2 }, items: [] }); if (url.includes('/shared/actions')) return call === 2 ? json({ ok: true, teamId: TEAM, note: { id: 'n1' } }) : json({ ok: false, code: 'team_read_only', error: 'read only' }, 409); return json({ ok: false, code: 'team_read_only', error: 'read only' }, 409) })
  const result = await api.fetchSharedWorkspace(SESSION, TEAM, { q: undefined, type: 'all', limit: 100, fetchImpl })
  assert.equal(result.counts.decisions, 2)
  assert.equal(calls[0].init.credentials, 'same-origin'); assert.equal(calls[0].init.method, 'GET'); assert.equal(calls[0].init.headers.accept, 'application/json')
  const mutated = await api.runSharedAction(SESSION, TEAM, 'note_add', { title: 'T', body: 'B', tags: ['a'], taskId: null }, { fetchImpl })
  assert.equal(mutated.note.id, 'n1')
  assert.deepEqual(calls[1].body, { title: 'T', body: 'B', tags: ['a'], taskId: null, sessionId: SESSION, teamId: TEAM, action: 'note_add' })
  assert.equal(calls[1].init.method, 'POST')
  const rejected = await api.runSharedAction(SESSION, '', 'note_add', {}, { fetchImpl }).catch((error) => error)
  assert.equal(calls.length, 2, 'invalid scope must fail before any network call')
  assert.equal(rejected.code, 'invalid_request')
  const refused = await api.runSharedAction(SESSION, TEAM, 'note_edit', { title: 'bad' }, { fetchImpl }).catch((error) => error)
  assert.equal(refused.code, 'team_read_only'); assert.equal(refused.status, 409)
  const offline = await api.fetchSharedWorkspace(SESSION, TEAM, { fetchImpl: async () => { const e = new Error('offline'); e.name = 'TypeError'; throw e } }).catch((error) => error)
  assert.equal(offline.code, 'network_error')
})
test('artifact download verifies status and sanitizes attachment file names', async () => {
  const blobText = 'SGVsbG8='
  const ok = fake(async () => new Response(new Blob(['hello'], { type: 'text/plain' }), { status: 200, headers: { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="notes.txt"' } }))
  const file = await api.fetchSharedArtifactDownload(SESSION, TEAM, 'art-1', ok.fetchImpl)
  assert.equal(file.fileName, 'notes.txt'); assert.equal(file.contentType, 'text/plain'); assert.equal(await file.blob.text(), 'hello')
  assert.equal(new URL(ok.calls[0].url, 'http://local').searchParams.get('download'), '1')
  const traversal = fake(async () => new Response(new Blob([blobText]), { status: 200, headers: { 'content-disposition': 'attachment; filename="../../evil.exe"' } }))
  assert.equal((await api.fetchSharedArtifactDownload(SESSION, TEAM, 'art-1', traversal.fetchImpl)).fileName, 'artifact.bin')
  const denied = fake(async () => json({ ok: false, code: 'team_read_only', error: 'read-only' }, 409))
  const failure = await api.fetchSharedArtifactDownload(SESSION, TEAM, 'art-1', denied.fetchImpl).catch((error) => error)
  assert.equal(failure.code, 'team_read_only'); assert.equal(failure.status, 409)
})
test('replay paging/export URL contracts, attachment headers and backend errors', async () => {
  const u = new URL(api.replayQueryUrl('s 1', 'team/a', { kinds: ['task', 'trace'], q: 'foo bar', from: 100, to: 200, limit: 25, offset: 50 }), 'http://local')
  assert.equal(u.pathname, '/plugins/dsh-agent-teams/shared/replay')
  assert.equal(u.searchParams.get('sessionId'), 's 1'); assert.equal(u.searchParams.get('teamId'), 'team/a')
  assert.equal(u.searchParams.get('kinds'), 'task,trace'); assert.equal(u.searchParams.get('q'), 'foo bar'); assert.equal(u.searchParams.get('from'), '100'); assert.equal(u.searchParams.get('limit'), '25'); assert.equal(u.searchParams.get('offset'), '50')
  assert.equal(u.searchParams.get('format'), null)
  const { calls, fetchImpl } = fake(async () => json({ ok: true, schema: 'agent-teams-replay', version: 1, teamId: TEAM, teamName: 'A', lifecycleState: 'live', readOnly: false, generatedAt: 1, filters: { kinds: null, from: null, to: null, taskId: null, member: null, q: null }, total: 0, offset: 0, limit: 25, hasMore: false, events: [], counts: {}, diagnostics: {} }))
  await api.fetchReplayPage(SESSION, TEAM, { kinds: [], fetchImpl })
  assert.equal(calls[0].url.includes('kinds='), false, 'empty kind selection is unfiltered, not filtered-to-nothing')
  const download = fake(async () => new Response('{"events":[]}', { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'content-disposition': "attachment; filename*=UTF-8''ph%C3%A1t-l%E1%BA%A1i.json", 'x-agent-teams-replay-events': '12', 'x-agent-teams-replay-truncated': 'true' } }))
  const exported = await api.fetchReplayExport(SESSION, TEAM, 'json', { kinds: ['task', 'attempt'], member: 'Chi', limit: 999, offset: 5, fetchImpl: download.fetchImpl })
  assert.equal(exported.fileName, 'phát-lại.json'); assert.equal(exported.events, 12); assert.equal(exported.truncated, true); assert.equal(exported.text, '{"events":[]}')
  const du = new URL(download.calls[0].url, 'http://local'); assert.equal(du.searchParams.get('format'), 'json'); assert.equal(du.searchParams.get('kinds'), 'task,attempt'); assert.equal(du.searchParams.get('member'), 'Chi'); assert.equal(du.searchParams.get('limit'), null); assert.equal(du.searchParams.get('offset'), null)
  const failure = fake(async () => json({ ok: false, code: 'report_invalid_input', error: 'bad filter' }, 422))
  const error = await api.fetchReplayExport(SESSION, TEAM, 'markdown', { fetchImpl: failure.fetchImpl }).catch((e) => e)
  assert.equal(error.code, 'report_invalid_input'); assert.equal(loc.v05ErrorText(error, 'vi'), loc.v05Message('vi', 'err.report_invalid_input'))
  const aborted = await api.fetchReplayExport(SESSION, TEAM, 'jsonl', { fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e } }).catch((e) => e)
  assert.equal(aborted.name, 'AbortError')
})
test('report render, compare and scorecards requests use real JSON/view/markdown/export formats', async () => {
  const ui = new URL(api.reportFormatUrl(SESSION, TEAM, 'view', { asOf: 123, branch: 'fix/a b' }), 'http://local')
  assert.equal(ui.pathname, '/plugins/dsh-agent-teams/reports/report'); assert.equal(ui.searchParams.get('sessionId'), SESSION); assert.equal(ui.searchParams.get('teamId'), TEAM); assert.equal(ui.searchParams.get('format'), 'view'); assert.equal(ui.searchParams.get('asOf'), '123'); assert.equal(ui.searchParams.get('branch'), 'fix/a b')
  const envelope = (format) => ({ ok: true, format, kind: 'run', digest: { algorithm: 'sha256', value: 'a'.repeat(64) }, generatedAtMs: 1, pdf: { producedByEngine: false, note: 'not generated' }, report: { status: 'completed' } })
  for (const format of ['json', 'view', 'markdown', 'export']) {
    const { calls, fetchImpl } = fake(async () => json(envelope(format)))
    const out = await api.fetchReportRender(SESSION, TEAM, format, { fetchImpl })
    assert.equal(out.format, format); assert.equal(out.pdf.producedByEngine, false); assert.equal(calls.length, 1)
    assert.equal(new URL(calls[0].url, 'http://local').searchParams.get('format'), format)
  }
  const comparison = fake(async () => json({ ...envelope('json'), baselineTeamId: 'a', candidateTeamId: 'b', baselineLifecycleState: 'archived', candidateLifecycleState: 'live', baselineDigest: envelope('json').digest, candidateDigest: envelope('json').digest, report: { schema: 'agent-teams-run-comparison' } }))
  const compared = await api.fetchReportComparisonRender(SESSION, 'team-old', 'team-new', 'markdown', { baselineLabel: 'Trước', candidateLabel: 'Sau', asOf: 42, fetchImpl: comparison.fetchImpl })
  assert.equal(compared.report.schema, 'agent-teams-run-comparison')
  const cu = new URL(comparison.calls[0].url, 'http://local'); assert.equal(cu.pathname, '/plugins/dsh-agent-teams/reports/compare'); assert.equal(cu.searchParams.get('format'), 'markdown'); assert.equal(cu.searchParams.get('baselineTeamId'), 'team-old'); assert.equal(cu.searchParams.get('candidateTeamId'), 'team-new'); assert.equal(cu.searchParams.get('baselineLabel'), 'Trước'); assert.equal(cu.searchParams.get('candidateLabel'), 'Sau'); assert.equal(cu.searchParams.get('asOf'), '42')
  const cards = fake(async () => json({ ...envelope('view'), teamIds: ['team-a', 'team-b'], selectedByWorkspace: false, discoveryTruncated: false, lifecycleStates: {}, report: { schema: 'agent-teams-scorecards' } }))
  const scored = await api.fetchScorecardsRender(SESSION, 'view', { teamIds: ['team-a', 'team-b'], minSamples: 7, fetchImpl: cards.fetchImpl })
  assert.equal(scored.report.schema, 'agent-teams-scorecards')
  const su = new URL(cards.calls[0].url, 'http://local'); assert.equal(su.pathname, '/plugins/dsh-agent-teams/reports/scorecards'); assert.equal(su.searchParams.get('format'), 'view'); assert.equal(su.searchParams.get('teamIds'), 'team-a,team-b'); assert.equal(su.searchParams.get('minSamples'), '7')
  const limited = await api.fetchReportView(SESSION, TEAM, { fetchImpl: async () => json({ ok: false, code: 'report_limit', error: 'too large' }, 422) }).catch((e) => e)
  assert.equal(limited.code, 'report_limit'); assert.equal(limited.status, 422); assert.equal(loc.v05ErrorText(limited, 'en'), loc.v05Message('en', 'err.report_limit'))
})
test('template studio v2 API: list, preview variables, dry-run, revisions, diff, import/export, rollback and clone', async () => {
  const template = { id: 'tpl', name: 'Mẫu <an toàn>', builtin: false, readOnly: false, schemaVersion: 2, version: 3, definition: { goal: 'Ship {{target}}', taskPlanning: 'seed', members: [{ name: 'Minh', role: 'engineer' }], tasks: [], variables: [{ name: 'target', type: 'string', required: true }] } }
  const { calls, fetchImpl } = fake(async (url, init) => {
    const method = init.method ?? 'GET'; const path = new URL(url, 'http://local').pathname
    if (path === '/plugins/dsh-agent-teams/templates' && method === 'GET') return json({ templates: [template] })
    if (path.endsWith('/templates/tpl') && method === 'PUT') return json({ template: { ...template, version: 4, ...JSON.parse(init.body) } })
    if (path === '/plugins/dsh-agent-teams/templates' && method === 'POST') return json({ template: { ...template, id: 'tpl-clone', version: 1, ...JSON.parse(init.body) } }, 201)
    if (path.endsWith('/preview')) return json({ preview: { ready: true, definition: template.definition, variables: [], unresolved: [], issues: [] } })
    if (path.endsWith('/dry-run')) return json({ estimate: { estimate: true, label: 'estimate', basis: 'synthetic', ready: true, definition: template.definition, variables: [], unresolved: [], issues: [] } })
    if (path.endsWith('/revisions/2')) return json({ revision: { version: 2, definition: template.definition, digest: 'abc', action: 'update', name: template.name } })
    if (path.endsWith('/revisions')) return json({ templateId: 'tpl', revisions: [{ version: 1 }, { version: 2 }] })
    if (path.endsWith('/diff')) return json({ diff: { templateId: 'tpl', fromVersion: 1, toVersion: 2, identical: false, changes: [{ path: 'goal', kind: 'changed', before: 'A', after: 'B' }], summary: { total: 1, added: 0, removed: 0, changed: 1 } } })
    if (path.endsWith('/export')) return json({ package: { kind: 'agent-teams-template', packageVersion: 1, template, redaction: { applied: true, fields: ['executionPrompt'], warning: null }, warnings: [] } })
    if (path.endsWith('/import')) return json({ result: { action: 'renamed', collision: true, template: { ...template, id: 'tpl-2', name: 'Copy' }, warnings: ['renamed'] } })
    if (path.endsWith('/rollback')) return json({ rolledBack: true, template: { ...template, version: 4 } })
    return json({ ok: false, code: 'not_found', error: 'no route' }, 404)
  })
  assert.equal((await api.listTemplatesV2({ fetchImpl })).templates[0].version, 3)
  const previewed = await api.previewTemplateV2('tpl', { target: 'v0.5' }, { fetchImpl })
  assert.equal(previewed.ready, true)
  assert.deepEqual(calls.at(-1).body, { variables: { target: 'v0.5' } })
  await api.dryRunTemplateV2('tpl', { variables: { target: 'v0.5' }, assumptions: { minutesPerTaskLow: 2 } }, { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { variables: { target: 'v0.5' }, assumptions: { minutesPerTaskLow: 2 } })
  assert.equal(calls.at(-1).method, 'POST')
  assert.deepEqual(await api.listTemplateRevisionsV2('tpl', { fetchImpl }), [{ version: 1 }, { version: 2 }])
  const diff = await api.diffTemplateRevisionsV2('tpl', 1, 2, { fetchImpl })
  assert.equal(diff.changes[0].path, 'goal')
  assert.equal(new URL(calls.at(-1).url, 'http://local').searchParams.get('from'), '1')
  const pkg = await api.exportTemplatePackageV2('tpl', { fetchImpl })
  assert.equal(pkg.redaction.applied, true)
  const imported = await api.importTemplatePackageV2({ kind: 'agent-teams-template', packageVersion: 1 }, { onCollision: 'rename', name: '  Copy  ', id: ' tpl-2 ' }, { fetchImpl })
  assert.equal(imported.action, 'renamed')
  assert.deepEqual(calls.at(-1).body, { package: { kind: 'agent-teams-template', packageVersion: 1 }, onCollision: 'rename', name: 'Copy', id: 'tpl-2' })
  const rolled = await api.rollbackTemplateV2('tpl', 2, '  restore  ', { fetchImpl })
  assert.equal(rolled.version, 4); assert.deepEqual(calls.at(-1).body, { version: 2, note: 'restore' })
  await api.rollbackTemplateV2('tpl', 2, '   ', { fetchImpl })
  assert.deepEqual(calls.at(-1).body, { version: 2 })
  const updated = await api.saveTemplateV2('tpl', 'Mẫu mới', template.definition, { fetchImpl })
  assert.equal(updated.version, 4); assert.equal(calls.at(-1).method, 'PUT'); assert.equal(calls.at(-1).body.name, 'Mẫu mới'); assert.equal(calls.at(-1).body.goal, template.definition.goal)
  const created = await api.saveTemplateV2(undefined, 'Mẫu mới', template.definition, { fetchImpl })
  assert.equal(calls.at(-1).method, 'POST'); assert.equal(new URL(calls.at(-1).url, 'http://local').pathname, '/plugins/dsh-agent-teams/templates')
  const cloneCount = calls.length
  const cloned = await api.cloneTemplateRevisionV2('tpl', 2, { name: '  My clone  ' }, { fetchImpl })
  assert.equal(calls.length, cloneCount + 2); assert.equal(calls.at(-2).method, 'GET'); assert.ok(calls.at(-2).url.endsWith('/templates/tpl/revisions/2')); assert.equal(calls.at(-1).method, 'POST'); assert.equal(new URL(calls.at(-1).url, 'http://local').pathname, '/plugins/dsh-agent-teams/templates')
  assert.equal(calls.at(-1).body.name, 'My clone'); assert.equal(calls.at(-1).body.goal, template.definition.goal); assert.equal(calls.at(-1).body.id, undefined); assert.equal(calls.at(-1).body.version, undefined, 'a clone is created from definition only, never by posting read-only history fields')
  assert.equal(cloned.id, 'tpl-clone')
  const before = calls.length
  const invalid = await api.cloneTemplateRevisionV2('tpl', 2, { name: '   ' }, { fetchImpl }).catch((e) => e)
  assert.equal(invalid.code, 'invalid'); assert.equal(calls.length, before)
})
test('v05 SSR surfaces render localized loading shells without touching browser globals', () => {
  for (const locale of ['vi', 'en', 'zh']) {
    const a = renderToStaticMarkup(React.createElement(SharedWorkspacePanel, { workspaceSessionId: SESSION, teamId: TEAM, lifecycleState: 'live', locale }))
    assert.ok(a.includes(loc.v05Message(locale, 'ws.title')))
    const b = renderToStaticMarkup(React.createElement(ReplayPanel, { workspaceSessionId: SESSION, teamId: TEAM, lifecycleState: 'live', locale }))
    assert.ok(b.includes(loc.v05Message(locale, 'rp.title')))
    assert.ok(b.includes('data-rp-export="json"'))
    assert.ok(b.includes(loc.v05Message(locale, 'rp.export', { format: 'JSON' })))
    const c = renderToStaticMarkup(React.createElement(ReportsPanel, { workspaceSessionId: SESSION, teamId: TEAM, teamName: 'Đội > thử', lifecycleState: 'live', locale, teams: [{ teamId: TEAM, name: 'Đội > thử' }, { teamId: 'team-b', name: 'Đội B' }] }))
    assert.ok(c.includes(loc.v05Message(locale, 'rep.title').replace(/&/g, '&amp;')), 'SSR title should be HTML-escaped')
    assert.ok(!c.includes('undefined'), 'SSR output must not leak undefined')
    const s = renderToStaticMarkup(React.createElement(TemplateStudio, { locale, onInsertDraft: async () => true }))
    assert.ok(s.includes('data-v05-template-studio'))
    assert.ok(s.includes(loc.v05Message(locale, 't2.title')))
    assert.ok(!s.includes('undefined'))
  }
})


test('v05 regressions: Unicode export slugs stay readable while unsafe separators are removed', () => {
  assert.equal(model.safeFileSlug('Đội Bình Minh'), 'Đội-Bình-Minh')
  assert.equal(model.safeFileSlug('Phát hành sản phẩm đã sửa'), 'Phát-hành-sản-phẩm-đã-sửa')
  assert.equal(model.safeFileSlug('Đội > thử / mới'), 'Đội-thử-mới')
  assert.equal(model.safeFileSlug('团队 报告'), '团队-报告')
  assert.equal(model.safeFileSlug('Đội'.normalize('NFD')), 'Đội'.normalize('NFC'), 'names are normalized to NFC before export')
  assert.equal(model.safeFileSlug('../..\\a b'), '..-..-a-b')
  assert.equal(model.safeFileSlug('***', 'report'), 'report')
  assert.equal(model.safeFileSlug('  \t\n  ', 'fallback'), 'fallback')
  assert.equal(model.safeFileSlug('x'.repeat(200)).length, 80)
})
test('v05 regressions: scorecard percentages are formatted once, never as raw fractions', () => {
  for (const locale of ['vi', 'en', 'zh']) {
    assert.equal(model.formatPercent(0.75, locale), '75%')
    assert.equal(model.formatMetricValue(0.75, 'percent', locale), model.formatPercent(0.75, locale))
    assert.equal(model.formatMetricValue(0.25, 'percent', locale), '25%')
    assert.equal(model.formatMetricValue(0, 'percent', locale), '0%')
    assert.equal(model.formatMetricValue(0.1234, 'percent', locale), model.formatPercent(0.1234, locale))
    assert.equal(model.formatMetricValue(null, 'percent', locale), '—')
    assert.equal(model.formatMetricDelta(0.25, 'percent', locale), '+' + model.formatPercent(0.25, locale))
    assert.equal(model.formatMetricDelta(-0.25, 'percent', locale), '−' + model.formatPercent(0.25, locale))
    assert.equal(model.formatMetricDelta(0, 'percent', locale), '0%')
    assert.equal(model.formatMetricValue(2, 'count', locale), model.formatNumber(2, locale, 0))
  }
  assert.equal(model.formatMetricValue(0.75, 'percent', 'en'), '75%')
  assert.equal(model.formatMetricValue(0.75, 'percent', 'en') === model.formatPercent(0.75 * 100, 'en'), false, 'a fraction must not be multiplied by 100 twice')
})
test('v05 regressions: revision actions have localized labels in every supported language', () => {
  for (const action of ['create', 'update', 'rollback', 'import', 'clone']) {
    const key = 't2.rev.act.' + action
    assert.equal(loc.v05HasMessage(key), true)
    for (const locale of ['vi', 'en', 'zh']) {
      const label = loc.v05Message(locale, key)
      assert.notEqual(label, key)
      assert.notEqual(label, action)
    }
  }
})
test('v05 regressions: workspace editor wiring restores focus to its invoker on save and cancel', () => {
  const source = readFileSync(new URL('../src/client/V05WorkspacePanel.tsx', import.meta.url), 'utf8')
  assert.match(source, /if \(editor !== undefined \|\| !restoreEditorFocus\.current\) return[\s\S]{0,220}target\.isConnected\) target\.focus\(\)/, 'a closing editor restores focus to its still-connected trigger')
  assert.match(source, /editorReturnFocus\.current = trigger \?\? null/, 'editing records the trigger element')
  assert.ok(source.includes("openAdd('note', event.currentTarget)") && source.includes("openAdd('decision', event.currentTarget)"), 'add buttons pass their invoker')
  assert.ok(source.includes('openEdit(item, event.currentTarget)'), 'edit buttons pass their invoker')
  assert.match(source, /restoreEditorFocus\.current = true\s+setEditor\(undefined\); setNotice\(message\)/, 'successful save requests focus restoration')
  assert.ok(source.includes('onClick={() => { restoreEditorFocus.current = true; setEditor(undefined); setFieldErrors({}); setEditorError(undefined) }}'), 'cancel requests focus restoration')
})

test('v05 regressions: import warnings use their own localized label, not the export warning label', () => {
  const expected = { vi: 'Cảnh báo khi nhập', en: 'Import warnings', zh: '导入警告' }
  for (const locale of ['vi', 'en', 'zh']) {
    const imp = loc.v05Message(locale, 't2.transfer.importWarnings')
    const exp = loc.v05Message(locale, 't2.transfer.warnings')
    assert.equal(imp, expected[locale])
    assert.notEqual(imp, exp)
  }
  const source = readFileSync(new URL('../src/client/V05TemplateStudio.tsx', import.meta.url), 'utf8')
  assert.ok(source.includes("t('t2.transfer.importWarnings')") && source.includes("t('t2.transfer.warnings')"), 'import and export feedback labels are wired separately')
})
test('v05 regressions: template editor required-field errors are announced and associated with their controls', () => {
  const source = readFileSync(new URL('../src/client/V05TemplateStudio.tsx', import.meta.url), 'utf8')
  assert.match(source, /id="at-v2-editor-error"[^>]*role="alert"/)
  for (const field of ['name', 'goal']) {
    const errorKey = field === 'name' ? 'nameRequired' : 'goalRequired'
    const tag = source.split('\n').find(line => line.includes('data-v2-field="' + field + '"')) ?? ''
    assert.ok(tag.includes("aria-invalid={editorError === t('t2." + errorKey + "') ? true : undefined}"), field + ' marks invalid state')
    assert.ok(tag.includes("aria-describedby={editorError === t('t2." + errorKey + "') ? 'at-v2-editor-error' : undefined}"), field + ' points assistive technology at the error text')
  }
})
