import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile, readdir, stat, appendFile, utimes, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
// The same suite runs against the TypeScript source (default) and the generated
// JavaScript artifact (TRACE_TEST_TARGET=lib), so lib/ cannot drift unverified.
const TARGET_IS_LIB = process.env.TRACE_TEST_TARGET === 'lib'
const {
  TraceStore,
  TraceStoreError,
  TRACE_BUNDLE_SCHEMA,
  TRACE_BUNDLE_VERSION,
  TRACE_DEFAULT_MAX_EVENT_BYTES,
  TRACE_DEFAULT_MAX_SEGMENT_BYTES,
  TRACE_DEFAULT_MAX_SEGMENTS,
  TRACE_DEFAULT_QUERY_LIMIT,
  TRACE_EVENT_KINDS,
  TRACE_EVENT_STATUSES,
  TRACE_MAX_METADATA_VALUE_LENGTH,
  TRACE_TRUNCATED_SUFFIX,
  createTraceBundle,
  normalizeTraceEvent,
  parseTraceBundle,
  redactTraceString,
  sanitizeTraceMetadata,
  serializeTraceBundle,
  verifyTraceBundle,
} = await import(TARGET_IS_LIB ? '../lib/trace-store.js' : '../src/trace-store.ts')

const HERE = dirname(fileURLToPath(import.meta.url))
const MODULE_URL = pathToFileURL(join(HERE, '..', TARGET_IS_LIB ? 'lib/trace-store.js' : 'src/trace-store.ts')).href
const T0 = 1_700_000_000_000
const SEGMENT_RE = /^segment-(\d+)\.jsonl$/

async function tempDir(t, prefix = 'agent-teams-trace-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

function event(overrides = {}) {
  return { kind: 'status', at: T0, status: 'ok', teamId: 'team-1', memberId: 'alice', ...overrides }
}

async function segmentsOf(dir) {
  const names = (await readdir(dir).catch(() => [])).filter((name) => SEGMENT_RE.test(name))
  names.sort()
  return names
}

async function rawSegmentText(dir, index = 0) {
  const names = await segmentsOf(dir)
  return readFile(join(dir, names[index]), 'utf8')
}

function expectTraceError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TraceStoreError, 'expected TraceStoreError, got ' + String(error))
    assert.equal(error.code, code)
    return true
  })
}

/* -------------------------------------------------------------------------- */
/* Ordering, correlation and strict event typing                              */
/* -------------------------------------------------------------------------- */

test('all six event kinds round-trip with full correlation, duration and caller timestamps in seq order', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const store = new TraceStore({ dir })
  const common = {
    teamId: 'team-a', memberId: 'bob', taskId: 't-7', attemptId: 'attempt-2',
    requestId: 'req-9', spanId: 'span-1', parentSpanId: 'span-0', durationMs: 12.5,
  }
  const inputs = [
    { kind: 'model', at: T0 + 500, status: 'ok', ...common, model: 'deepseek-chat', provider: 'deepseek', metadata: { inputTokens: 120, outputTokens: 30 } },
    { kind: 'tool', at: T0 + 100, status: 'error', ...common, spanId: 'span-2', parentSpanId: 'span-1', toolName: 'bash', metadata: { exitCode: 2 } },
    { kind: 'approval', at: T0 + 300, status: 'pending', ...common, spanId: 'span-3', parentSpanId: 'span-1', approvalId: 'apr-1', decision: 'approved' },
    { kind: 'retry', at: T0 + 200, status: 'cancelled', ...common, spanId: 'span-4', parentSpanId: 'span-1', retryIndex: 2, errorCode: 'RATE_LIMITED' },
    { kind: 'task', at: T0 + 400, status: 'skipped', ...common, spanId: 'span-5', parentSpanId: 'span-1', taskAction: 'claimed' },
    { kind: 'status', at: T0 + 50, status: 'ok', ...common, spanId: 'span-6', parentSpanId: 'span-1', state: 'running' },
  ]
  for (const input of inputs) {
    const result = await store.append(input)
    assert.equal(result.rotated, false)
    assert.equal(result.repairedTail, false)
    assert.equal(result.recoveredTailBytes, 0)
    assert.equal(result.segment, 'segment-000000000001.jsonl')
  }
  const page = await store.query()
  assert.equal(page.hasMore, false)
  assert.equal(page.nextCursor, null)
  assert.deepEqual(page.diagnostics, { segmentsScanned: 1, linesScanned: 6, corruptLines: 0, oversizeLines: 0, outOfOrderLines: 0 })
  assert.deepEqual(page.records.map((record) => record.seq), [1, 2, 3, 4, 5, 6])
  // Append sequence is the total order; timestamps are preserved verbatim and may be out of order.
  assert.deepEqual(page.records.map((record) => record.at), inputs.map((input) => input.at))
  assert.deepEqual(page.records.map((record) => record.kind), TRACE_EVENT_KINDS.slice(0, 1).concat(['tool', 'approval', 'retry', 'task', 'status']))
  for (let i = 0; i < inputs.length; i += 1) {
    const record = page.records[i]
    const input = inputs[i]
    assert.equal(record.teamId, 'team-a')
    assert.equal(record.memberId, 'bob')
    assert.equal(record.taskId, 't-7')
    assert.equal(record.attemptId, 'attempt-2')
    assert.equal(record.requestId, 'req-9')
    assert.equal(record.status, input.status)
    for (const [key, value] of Object.entries(input.metadata ?? {})) {
      assert.equal(record.metadata[key], value)
    }
    for (const key of ['kind', 'at', 'status', 'model', 'provider', 'toolName', 'approvalId', 'decision', 'retryIndex', 'errorCode', 'taskAction', 'state']) {
      if (key in input) assert.equal(record[key], input[key], key)
    }
  }
  assert.equal(page.records[0].durationMs, 12.5)

  // Correlation and attribute filters.
  const toolOnly = await store.query({ kinds: ['tool'] })
  assert.deepEqual(toolOnly.records.map((r) => r.seq), [2])
  const statusFilter = await store.query({ statuses: ['ok', 'pending'] })
  assert.deepEqual(statusFilter.records.map((r) => r.seq), [1, 3, 6])
  assert.deepEqual((await store.query({ teamId: 'team-a', memberId: 'bob', taskId: 't-7', attemptId: 'attempt-2', requestId: 'req-9' })).records.length, 6)
  assert.deepEqual((await store.query({ teamId: 'team-b' })).records, [])
  assert.deepEqual((await store.query({ memberId: 'carol' })).records, [])
  assert.deepEqual((await store.query({ taskId: 't-8' })).records, [])
  assert.deepEqual((await store.query({ attemptId: 'attempt-1' })).records, [])
  assert.deepEqual((await store.query({ requestId: 'req-1' })).records, [])
  assert.deepEqual((await store.query({ spanId: 'span-2' })).records.map((r) => r.seq), [2])
  assert.deepEqual((await store.query({ parentSpanId: 'span-0' })).records.map((r) => r.seq), [1])
  assert.deepEqual((await store.query({ parentSpanId: 'span-1' })).records.map((r) => r.seq), [2, 3, 4, 5, 6])
  assert.deepEqual((await store.query({ from: T0 + 200, to: T0 + 400 })).records.map((r) => r.seq), [3, 4, 5])
  assert.deepEqual((await store.query({ afterSeq: 4 })).records.map((r) => r.seq), [5, 6])
  assert.deepEqual((await store.query({ kinds: [] })).records, [])
  assert.deepEqual((await store.query({ kinds: ['tool'], statuses: ['ok'] })).records, [])
})

test('invalid events and options are rejected with stable codes and nothing is written', async (t) => {
  const root = await tempDir(t)
  const store = new TraceStore({ dir: join(root, 'traces') })
  const bad = [
    [{ ...event(), prompt: 'raw prompt' }, 'invalid_event'],
    [{ ...event(), messages: [] }, 'invalid_event'],
    [{ ...event(), kind: 'unknown' }, 'invalid_event'],
    [{ ...event(), status: 'done' }, 'invalid_event'],
    [{ ...event(), teamId: '' }, 'invalid_event'],
    [{ ...event(), teamId: 'bad\nid' }, 'invalid_event'],
    [{ ...event(), at: -1 }, 'invalid_event'],
    [{ ...event(), at: 1.5 }, 'invalid_event'],
    [{ ...event(), durationMs: -2 }, 'invalid_event'],
    [{ ...event(), durationMs: Number.POSITIVE_INFINITY }, 'invalid_event'],
    [{ ...event(), retryIndex: -1 }, 'invalid_event'],
    [{ ...event(), approvalId: 'a', decision: 'maybe' }, 'invalid_event'],
    [{ ...event(), metadata: { nested: { a: 1 } } }, 'invalid_event'],
    [{ ...event(), metadata: { list: [1, 2] } }, 'invalid_event'],
    [{ ...event(), metadata: { count: Number.NaN } }, 'invalid_event'],
    [{ ...event(), metadata: { 'bad key': 'x' } }, 'invalid_event'],
    [{ ...event(), metadata: Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['k' + i, i])) }, 'invalid_event'],
    [event({ metadata: 'not-an-object' }), 'invalid_event'],
    [null, 'invalid_event'],
  ]
  for (const [input, code] of bad) {
    await assert.rejects(() => store.append(input), (error) => error instanceof TraceStoreError && error.code === code)
  }
  assert.deepEqual(await segmentsOf(store.dir), [])
  for (const options of [
    { dir: '' },
    { dir: store.dir, maxSegments: 0 },
    { dir: store.dir, maxSegmentBytes: 100, maxEventBytes: 100 },
    { dir: store.dir, maxSegmentBytes: 100, maxEventBytes: 200 },
    { dir: store.dir, maxQueryLimit: 0 },
    { dir: store.dir, lockStaleMs: 10 },
    { dir: store.dir, bogus: 1 },
  ]) {
    expectTraceError(() => new TraceStore(options), 'invalid_config')
  }
  assert.equal(TRACE_DEFAULT_MAX_EVENT_BYTES, 32768)
  assert.equal(TRACE_DEFAULT_MAX_SEGMENT_BYTES, 1048576)
  assert.equal(TRACE_DEFAULT_MAX_SEGMENTS, 8)
  assert.equal(TRACE_DEFAULT_QUERY_LIMIT, 100)
})

test('normalizeTraceEvent is canonical and rejects raw-content top-level fields', () => {
  const a = normalizeTraceEvent({ metadata: { zeta: 1, alpha: 'x' }, teamId: 't', status: 'ok', at: 5, kind: 'tool', toolName: 'grep' })
  const b = normalizeTraceEvent({ kind: 'tool', toolName: 'grep', at: 5, status: 'ok', teamId: 't', metadata: { alpha: 'x', zeta: 1 } })
  assert.deepEqual(a, b)
  assert.deepEqual(Object.keys(a.metadata), ['alpha', 'zeta'])
  assert.throws(() => normalizeTraceEvent({ ...a, reasoning: 'private' }), (error) => error.code === 'invalid_event')
})

/* -------------------------------------------------------------------------- */
/* Filtered cursor pagination                                                  */
/* -------------------------------------------------------------------------- */

test('filtered queries paginate with stable opaque cursors across new appends', async (t) => {
  const root = await tempDir(t)
  const store = new TraceStore({ dir: join(root, 'traces'), maxQueryLimit: 5 })
  const kinds = ['model', 'tool', 'task', 'model', 'tool', 'status', 'model', 'tool', 'task', 'model', 'tool', 'status']
  const expected = []
  for (let i = 0; i < kinds.length; i += 1) {
    const kind = kinds[i]
    const input = event({
      kind, at: T0 + i * 10, status: i % 4 === 0 ? 'error' : 'ok', memberId: i % 2 === 0 ? 'alice' : 'bob',
      ...(kind === 'tool' ? { toolName: 'read' } : {}),
    })
    await store.append(input)
    if ((kind === 'model' || kind === 'tool') && i % 2 === 0) expected.push(i + 1)
  }
  const collected = []
  let cursor = null
  let pages = 0
  const cursors = []
  for (;;) {
    const page = await store.query({ kinds: ['model', 'tool'], memberId: 'alice', limit: 2, cursor })
    pages += 1
    assert.ok(page.records.length <= 2)
    collected.push(...page.records)
    if (page.hasMore) {
      assert.ok(typeof page.nextCursor === 'string' && page.nextCursor.length > 0)
      assert.notEqual(page.nextCursor, cursor)
      cursors.push(page.nextCursor)
      cursor = page.nextCursor
    } else {
      assert.equal(page.nextCursor, null)
      break
    }
    assert.ok(pages < 20, 'pagination must terminate')
  }
  assert.ok(pages > 1)
  assert.deepEqual(collected.map((r) => r.seq), expected)
  assert.deepEqual(collected.map((r) => r.seq), [...collected.map((r) => r.seq)].sort((a, b) => a - b))

  // A new matching event appended between pages must not duplicate or skip earlier matches.
  const first = await store.query({ kinds: ['tool'], limit: 2 })
  assert.equal(first.records.length, 2)
  const appended = await store.append(event({ kind: 'tool', at: T0 + 999, toolName: 'late' }))
  const rest = []
  let next = first.nextCursor
  for (;;) {
    const page = await store.query({ kinds: ['tool'], limit: 2, cursor: next })
    rest.push(...page.records)
    if (!page.hasMore) break
    next = page.nextCursor
  }
  assert.deepEqual([...first.records, ...rest].map((r) => r.seq), [2, 5, 8, 11, appended.seq])

  // status + time range + afterSeq filters
  const errors = await store.query({ statuses: ['error'], from: T0 + 20, to: T0 + 70, limit: 5 })
  assert.deepEqual(errors.records.map((r) => r.seq), [5])
  const afterErrors = await store.query({ statuses: ['error'], afterSeq: 1, limit: 5 })
  assert.deepEqual(afterErrors.records.map((r) => r.seq), [5, 9])

  // Invalid queries.
  for (const filter of [
    { limit: 0 }, { limit: 6 }, { limit: 1.5 }, { limit: '2' },
    { cursor: 'not-a-cursor' }, { cursor: Buffer.from('{"v":2,"afterSeq":1}').toString('base64url') },
    { cursor: 123 }, { kinds: ['bogus'] }, { statuses: ['bogus'] }, { kinds: 'tool' },
    { from: 'yesterday' }, { afterSeq: -1 }, { teamId: '' }, { unknownFilter: true },
  ]) {
    await assert.rejects(() => store.query(filter), (error) => error instanceof TraceStoreError && error.code === 'invalid_query')
  }
  await assert.rejects(() => store.exportBundle({ limit: 2 }), (error) => error.code === 'invalid_query')
  await assert.rejects(() => store.exportBundle({ cursor: null }), (error) => error.code === 'invalid_query')
})

test('empty store queries and exports cleanly', async (t) => {
  const root = await tempDir(t)
  const store = new TraceStore({ dir: join(root, 'traces') })
  const page = await store.query()
  assert.deepEqual(page.records, [])
  assert.equal(page.hasMore, false)
  assert.equal(page.nextCursor, null)
  assert.deepEqual(page.diagnostics, { segmentsScanned: 0, linesScanned: 0, corruptLines: 0, oversizeLines: 0, outOfOrderLines: 0 })
  const bundle = parseTraceBundle(await store.exportBundle())
  assert.equal(bundle.eventCount, 0)
  assert.equal(bundle.firstSeq, null)
  assert.equal(bundle.lastSeq, null)
  assert.deepEqual(bundle.events, [])
  assert.equal(verifyTraceBundle(serializeTraceBundle(bundle)), true)
  assert.equal(serializeTraceBundle(bundle).endsWith('\n'), true)
})

/* -------------------------------------------------------------------------- */
/* Rotation bounds                                                            */
/* -------------------------------------------------------------------------- */

test('rotation keeps at most maxSegments and no segment exceeds maxSegmentBytes', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const options = { dir, maxSegmentBytes: 420, maxEventBytes: 380, maxSegments: 3 }
  const store = new TraceStore(options)
  const results = []
  for (let i = 0; i < 30; i += 1) {
    results.push(await store.append(event({ kind: 'tool', at: T0 + i, toolName: 'read', metadata: { i, pad: 'x'.repeat(80) } })))
  }
  assert.deepEqual(results.map((r) => r.seq), Array.from({ length: 30 }, (_, i) => i + 1))
  assert.equal(results[0].rotated, false)
  assert.ok(results.filter((r) => r.rotated).length > 0, 'expected capacity rotation')
  assert.ok(results.some((r) => r.prunedSegments > 0), 'expected pruning')
  assert.ok(results.every((r) => r.bytes <= 380 + 1), 'line bytes include newline')
  const names = await segmentsOf(dir)
  assert.ok(names.length >= 2 && names.length <= 3, 'segment count ' + names.length)
  let total = 0
  for (const name of names) {
    const info = await stat(join(dir, name))
    assert.ok(info.size > 0 && info.size <= 420, name + ' size ' + info.size)
    total += info.size
  }
  assert.ok(total <= 3 * 420)
  const page = await store.query({ limit: 100 })
  assert.equal(page.hasMore, false)
  assert.equal(page.records.length > 0, true)
  assert.equal(page.records[page.records.length - 1].seq, 30)
  for (let i = 1; i < page.records.length; i += 1) {
    assert.ok(page.records[i].seq > page.records[i - 1].seq)
    assert.equal(page.records[i].seq, page.records[i - 1].seq + 1)
  }
  assert.equal(page.diagnostics.corruptLines, 0)
  assert.equal(page.diagnostics.oversizeLines, 0)
  // Retained records correspond exactly to retained files; pruned older event payloads are gone.
  const raw = (await Promise.all(names.map((name) => readFile(join(dir, name), 'utf8')))).join('')
  assert.equal(raw.includes('"i":0,'), false)
  assert.equal(raw.includes('"i":29,'), true)
  for (const record of page.records) {
    assert.equal(raw.includes(JSON.stringify(record.metadata)), true)
  }

  // A single retained segment is strictly bounded too.
  const dirOne = join(root, 'traces-one')
  const one = new TraceStore({ dir: dirOne, maxSegmentBytes: 300, maxEventBytes: 260, maxSegments: 1 })
  for (let i = 0; i < 8; i += 1) {
    await one.append(event({ kind: 'tool', toolName: 'read', metadata: { i, pad: 'y'.repeat(80) } }))
  }
  const oneNames = await segmentsOf(dirOne)
  assert.equal(oneNames.length, 1)
  assert.ok((await stat(join(dirOne, oneNames[0]))).size <= 300)
  const onePage = await one.query({ limit: 100 })
  assert.ok(onePage.records.length >= 1)
  assert.equal(onePage.records[onePage.records.length - 1].seq, 8)
  assert.equal(onePage.diagnostics.corruptLines, 0)
})

/* -------------------------------------------------------------------------- */
/* Redaction                                                                  */
/* -------------------------------------------------------------------------- */

test('redactTraceString covers URL credentials, bearer/basic/token, env-like assignments and key formats', () => {
  assert.equal(redactTraceString('Authorization: Bearer super-secret-bearer'), 'Authorization: [REDACTED]')
  assert.equal(redactTraceString('Bearer abcdef123456'), 'Bearer [REDACTED]')
  assert.equal(redactTraceString('Basic dXNlcjpwYXNzd29yZA=='), 'Basic [REDACTED]')
  assert.equal(redactTraceString('https://user:pass@example.com/path?token=abc123&x=1#frag'), 'https://[REDACTED]@example.com/path?token=[REDACTED]&x=1#frag')
  assert.equal(redactTraceString('postgres://admin:s3cr3t@db.internal:5432/app'), 'postgres://[REDACTED]@db.internal:5432/app')
  assert.equal(redactTraceString('DB_PASSWORD=hunter2;HOST=db.local&API_KEY=abc123key'), 'DB_PASSWORD=[REDACTED];HOST=db.local&API_KEY=[REDACTED]')
  assert.equal(redactTraceString('export OPENAI_API_KEY="sk-proj-abcdef1234567890"'), 'export OPENAI_API_KEY="[REDACTED]"')
  assert.equal(redactTraceString('apiKey=abc123&user=bob'), 'apiKey=[REDACTED]&user=bob')
  assert.equal(redactTraceString('x-api-key: abcdef123456'), 'x-api-key: [REDACTED]')
  assert.equal(redactTraceString('token=abc123'), 'token=[REDACTED]')
  assert.equal(redactTraceString('password="two words"'), 'password="[REDACTED]"')
  assert.equal(redactTraceString('inputTokens=120,outputTokens=80,tokens=200'), 'inputTokens=120,outputTokens=80,tokens=200')
  assert.equal(redactTraceString('{"password":"hunter2"}'), '{"password":"[REDACTED]"}')
  assert.equal(redactTraceString('{\\"password\\":\\"hunter2\\"}'), '{\\"password\\":\\"[REDACTED]\\"}')
  assert.equal(redactTraceString('DB_PASSWORD=outer value=token=abc123'), 'DB_PASSWORD=[REDACTED] value=token=[REDACTED]')
  for (const secret of ['sk-proj-abcdef1234567890', 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', 'github_pat_ABCDEFGHIJKLMNOPQRSTUV_123456', 'xoxb-1234567890-abcdefghij', 'AKIAIOSFODNN7EXAMPLE', 'AIzaSyA1234567890abcdefghijk', 'hf_ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U']) {
    const output = redactTraceString('value ' + secret + ' end')
    assert.equal(output.includes(secret), false, 'secret leaked: ' + secret)
    assert.ok(output.includes('[REDACTED]'))
  }
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----'
  assert.equal(redactTraceString('key=' + pem), 'key=[REDACTED]')
  assert.equal(redactTraceString('plain telemetry value 42'), 'plain telemetry value 42')
})

test('stored events and raw segment files never contain secrets or private content fields', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const store = new TraceStore({ dir })
  const inputs = [{
    kind: 'model',
    at: T0,
    status: 'ok',
    teamId: 'team-1',
    memberId: 'alice',
    spanId: 'span-1',
    requestId: 'req-1',
    model: 'deepseek-chat',
    metadata: {
      authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.abcdefghijkl',
      password: 'hunter2-secret',
      apiKey: 'sk-live-abcdef1234567890',
      client_secret: 'topsecret-value',
      inputTokens: 120,
      outputTokens: 80,
      tokens: 200,
      model: 'deepseek-chat',
      note: 'Authorization: Bearer super-secret-bearer-token',
      databaseUrl: 'postgres://admin:s3cr3tPass@db.internal:5432/app?sslmode=require',
      env: 'DB_PASSWORD=hunter2-value;HOST=db.local&API_KEY=abc123key',
      exported: 'export OPENAI_API_KEY="sk-proj-abcdef1234567890"',
      upstreamHeader: 'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      authHeader: 'Basic dXNlcjpwYXNzd29yZA==',
      repoUrl: 'https://ghp_1234567890abcdef@github.com/org/repo.git',
      gitToken: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      slack: 'xoxb-1234567890-abcdefghij',
      aws: 'AKIAIOSFODNN7EXAMPLE',
      google: 'AIzaSyA1234567890abcdefghijk',
      jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      pem: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
      prompt: 'secret prompt text',
      systemPrompt: 'system secret prompt',
      messages: [],
      reasoning: 'private chain of thought step one',
      chainOfThought: 'private reasoning',
      content: 'raw output text',
      rawOutput: 'raw output text',
      toolArgs: '{"file":"secret.txt"}',
      responseText: 'model said something private',
      promptTokens: 99,
      tokenUsage: 200,
      maxTokens: 4096,
    },
  }, {
    kind: 'retry',
    at: T0 + 10,
    status: 'error',
    teamId: 'team-1',
    retryIndex: 1,
    errorCode: 'Authorization: Bearer leaked-token-value',
    metadata: { command: 'curl -H "Authorization: Bearer command-secret-token" https://example.com' },
  }, {
    kind: 'tool',
    at: T0 + 20,
    status: 'ok',
    teamId: 'team-1',
    toolName: 'https://user:pass@api.example.com/v1?api_key=sk-live-abcdef1234567890',
    metadata: { endpoint: 'https://user:pass@api.example.com/v1?api_key=sk-live-abcdef1234567890' },
  }]
  const results = await store.appendMany(inputs)
  assert.deepEqual(results.map((r) => r.seq), [1, 2, 3])
  const raw = await rawSegmentText(dir)
  const page = await store.query()
  const exported = await store.exportBundle()
  const everything = raw + JSON.stringify(page) + exported
  const secretFragments = [
    'hunter2-secret', 'topsecret-value', 'super-secret-bearer-token', 's3cr3tPass', 'hunter2-value', 'abc123key',
    'dXNlcjpwYXNzd29yZA==', 'ghp_1234567890abcdef', 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', 'xoxb-1234567890-abcdefghij',
    'AKIAIOSFODNN7EXAMPLE', 'AIzaSyA1234567890abcdefghijk', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC', 'super-secret-bearer', 'command-secret-token',
    'leaked-token-value', 'secret prompt text', 'system secret prompt', 'private chain of thought', 'private reasoning',
    'raw output text', 'model said something private', 'file":"secret.txt',
  ]
  for (const fragment of secretFragments) {
    assert.equal(everything.includes(fragment), false, 'leaked fragment: ' + fragment)
  }
  for (const droppedKey of ['"prompt"', '"systemPrompt"', '"messages"', '"reasoning"', '"chainOfThought"', '"content"', '"rawOutput"', '"toolArgs"', '"responseText"']) {
    assert.equal(raw.includes(droppedKey), false, 'raw file must not contain ' + droppedKey)
  }
  const model = page.records[0]
  assert.equal(model.metadata.authorization, '[REDACTED]')
  assert.equal(model.metadata.password, '[REDACTED]')
  assert.equal(model.metadata.apiKey, '[REDACTED]')
  assert.equal(model.metadata.client_secret, '[REDACTED]')
  assert.equal(model.metadata.inputTokens, 120)
  assert.equal(model.metadata.outputTokens, 80)
  assert.equal(model.metadata.tokens, 200)
  assert.equal(model.metadata.promptTokens, 99)
  assert.equal(model.metadata.tokenUsage, 200)
  assert.equal(model.metadata.maxTokens, 4096)
  assert.equal(model.metadata.model, 'deepseek-chat')
  assert.equal(model.metadata.note, 'Authorization: [REDACTED]')
  assert.equal(model.metadata.databaseUrl, 'postgres://[REDACTED]@db.internal:5432/app?sslmode=require')
  assert.equal(model.metadata.env, 'DB_PASSWORD=[REDACTED];HOST=db.local&API_KEY=[REDACTED]')
  assert.equal(model.metadata.exported, 'export OPENAI_API_KEY="[REDACTED]"')
  assert.equal(model.metadata.upstreamHeader, 'Authorization: [REDACTED]')
  assert.equal(model.metadata.authHeader, 'Basic [REDACTED]')
  assert.equal(model.metadata.repoUrl, 'https://[REDACTED]@github.com/org/repo.git')
  assert.equal(model.metadata.gitToken, '[REDACTED]')
  assert.equal(model.metadata.slack, '[REDACTED]')
  assert.equal(model.metadata.aws, '[REDACTED]')
  assert.equal(model.metadata.google, '[REDACTED]')
  assert.equal(model.metadata.jwt, '[REDACTED]')
  assert.equal(model.metadata.pem, '[REDACTED]')
  for (const dropped of ['prompt', 'systemPrompt', 'messages', 'reasoning', 'chainOfThought', 'content', 'rawOutput', 'toolArgs', 'responseText']) {
    assert.equal(dropped in model.metadata, false, dropped + ' must be dropped')
  }
  assert.equal(page.records[2].toolName, 'https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]')
  assert.equal(page.records[2].metadata.endpoint, 'https://[REDACTED]@api.example.com/v1?api_key=[REDACTED]')
  assert.equal(page.records[1].errorCode, 'Authorization: [REDACTED]')
  assert.equal(page.records[1].metadata.command, 'curl -H "Authorization: [REDACTED]" https://example.com')
})

test('metadata sanitization redacts secret-named keys, truncates long values and accepts usage counters', () => {
  const clean = sanitizeTraceMetadata({
    token: 123456,
    accessToken: 'abc',
    'x-api-key': 'k',
    dbPassword: 'p',
    privateKey: 'pem',
    authorization: 'Bearer abcdef',
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 3,
    tokens: 33,
    maxTokens: 1000,
    tokenUsage: 33,
    maxTokensPerRequest: 500,
    ok: true,
    nothing: null,
    score: 0.5,
    long: 'a'.repeat(800),
    promptTokens: 7,
  })
  for (const key of ['token', 'accessToken', 'x-api-key', 'dbPassword', 'privateKey', 'authorization']) {
    assert.equal(clean[key], '[REDACTED]', key)
  }
  for (const [key, value] of Object.entries({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 3, tokens: 33, maxTokens: 1000, tokenUsage: 33, maxTokensPerRequest: 500, ok: true, nothing: null, score: 0.5, promptTokens: 7 })) {
    assert.equal(clean[key], value, key)
  }
  assert.equal(clean.long.length, TRACE_MAX_METADATA_VALUE_LENGTH + TRACE_TRUNCATED_SUFFIX.length)
  assert.ok(clean.long.endsWith(TRACE_TRUNCATED_SUFFIX))
  assert.deepEqual(Object.keys(clean), [...Object.keys(clean)].sort())
  // Truncation happens after redaction, so a long secret prefix cannot survive by hiding past the cut.
  const longSecret = sanitizeTraceMetadata({ note: 'Bearer ' + 'z'.repeat(900) })
  assert.equal(longSecret.note.startsWith('Bearer [REDACTED]'), true)
  assert.equal(longSecret.note.includes('zzzz'), false)
})

test('read-time sanitization redacts secrets planted directly in a segment file', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  await mkdir(dir, { recursive: true })
  const planted = {
    v: 1, seq: 1, event: {
      kind: 'status', at: T0, status: 'ok', teamId: 'team-1',
      metadata: {
        password: 'planted-secret-password',
        note: 'Bearer plantedtoken12345',
        prompt: 'planted private prompt',
      },
    },
  }
  await writeFile(join(dir, 'segment-000000000001.jsonl'), JSON.stringify(planted) + '\n')
  const store = new TraceStore({ dir })
  const page = await store.query()
  assert.equal(page.records.length, 1)
  assert.equal(page.records[0].metadata.password, '[REDACTED]')
  assert.equal(page.records[0].metadata.note, 'Bearer [REDACTED]')
  assert.equal('prompt' in page.records[0].metadata, false)
  const exported = await store.exportBundle()
  assert.equal(exported.includes('planted-secret-password'), false)
  assert.equal(exported.includes('plantedtoken12345'), false)
  assert.equal(exported.includes('planted private prompt'), false)
})

/* -------------------------------------------------------------------------- */
/* Deterministic portable bundles                                             */
/* -------------------------------------------------------------------------- */

test('export bundles are deterministic, portable, filterable and cryptographically verifiable', async (t) => {
  const root = await tempDir(t)
  const storeA = new TraceStore({ dir: join(root, 'a', 'traces') })
  const storeB = new TraceStore({ dir: join(root, 'b', 'other-name') })
  const inputs = []
  for (let i = 0; i < 8; i += 1) {
    const kind = i % 2 === 0 ? 'model' : 'tool'
    inputs.push({
      kind, at: T0 + i * 100, status: i === 3 ? 'error' : 'ok', teamId: 'team-1', memberId: i % 2 === 0 ? 'alice' : 'bob',
      taskId: 't-' + (i % 3), requestId: 'req-' + i, spanId: 'span-' + i,
      ...(kind === 'tool' ? { toolName: 'read' } : { model: 'deepseek-chat' }),
      metadata: { i, ...(i === 2 ? { authorization: 'Bearer hidden-token-value' } : {}) },
    })
  }
  for (const input of inputs) await storeA.append(input)
  for (const input of inputs) await storeB.append(input)
  const textA1 = await storeA.exportBundle()
  const textA2 = await storeA.exportBundle()
  const textB = await storeB.exportBundle()
  assert.equal(textA1, textA2)
  assert.equal(textA1, textB, 'same events must yield identical bytes regardless of directory or instance')
  assert.equal(textA1.endsWith('\n'), true)
  assert.equal(textA1.slice(0, -1).includes('\n'), false)
  assert.equal(textA1.includes(root), false, 'bundle must not embed absolute paths')
  assert.equal(textA1.includes('exportedAt'), false)
  assert.equal(textA1.includes('traces'), false)
  assert.equal(textA1.includes('hidden-token-value'), false)
  const rawBundle = JSON.parse(textA1)
  assert.deepEqual(Object.keys(rawBundle), ['schema', 'version', 'digest', 'eventCount', 'firstSeq', 'lastSeq', 'events'])
  assert.equal(rawBundle.schema, TRACE_BUNDLE_SCHEMA)
  assert.equal(rawBundle.version, TRACE_BUNDLE_VERSION)
  assert.deepEqual(Object.keys(rawBundle.digest), ['algorithm', 'value'])
  assert.equal(rawBundle.digest.algorithm, 'sha256')
  assert.match(rawBundle.digest.value, /^[0-9a-f]{64}$/)
  const bundle = parseTraceBundle(textA1)
  assert.equal(bundle.eventCount, 8)
  assert.equal(bundle.firstSeq, 1)
  assert.equal(bundle.lastSeq, 8)
  assert.deepEqual(bundle.events.map((r) => r.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(verifyTraceBundle(textA1), true)
  assert.equal(verifyTraceBundle(Buffer.from(textA1, 'utf8')), true)
  // Independent digest check over the canonical events array.
  assert.equal(bundle.digest.value, createHash('sha256').update(JSON.stringify(bundle.events), 'utf8').digest('hex'))
  assert.equal(serializeTraceBundle(bundle), textA1)

  // Filtered export is deterministic and covers only matching events.
  const toolsText = await storeA.exportBundle({ kinds: ['tool'] })
  const tools = parseTraceBundle(toolsText)
  assert.deepEqual(tools.events.map((r) => r.seq), [2, 4, 6, 8])
  assert.equal(tools.firstSeq, 2)
  assert.equal(tools.lastSeq, 8)
  assert.equal(tools.eventCount, 4)
  assert.equal(toolsText, await storeB.exportBundle({ kinds: ['tool'] }))
  const errors = parseTraceBundle(await storeA.exportBundle({ statuses: ['error'] }))
  assert.deepEqual(errors.events.map((r) => r.seq), [4])
  const range = parseTraceBundle(await storeA.exportBundle({ memberId: 'bob', from: T0 + 250, to: T0 + 550 }))
  assert.deepEqual(range.events.map((r) => r.seq), [4, 6])
  const none = parseTraceBundle(await storeA.exportBundle({ teamId: 'nobody' }))
  assert.equal(none.eventCount, 0)
  assert.equal(none.firstSeq, null)
  assert.equal(none.lastSeq, null)
  assert.equal(verifyTraceBundle(await storeA.exportBundle({ teamId: 'nobody' })), true)

  // New events change the bundle; directory and time do not.
  await storeB.append(event({ kind: 'status', state: 'extra' }))
  assert.notEqual(await storeA.exportBundle(), await storeB.exportBundle())

  // writeBundle writes the identical bytes outside the segment directory.
  const target = join(root, 'exports', 'replay.json')
  const written = await storeA.writeBundle(target)
  assert.equal(await readFile(target, 'utf8'), textA1)
  assert.equal(written.eventCount, 8)
  assert.equal(written.digest, bundle.digest.value)
  assert.equal(written.bytes, Buffer.byteLength(textA1, 'utf8'))
  await assert.rejects(() => storeA.writeBundle(join(storeA.dir, 'bundle.json')), (error) => error.code === 'invalid_bundle')
  await assert.rejects(() => storeA.writeBundle(''), (error) => error.code === 'invalid_bundle')

  // Tampering and malformed bundles are rejected.
  const tampered = textA1.replace('"toolName":"read"', '"toolName":"write"')
  assert.notEqual(tampered, textA1)
  expectTraceError(() => parseTraceBundle(tampered), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(textA1.replace(bundle.digest.value, '0'.repeat(64))), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(textA1.slice(0, 50)), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(textA1 + 'garbage'), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle('{}'), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(JSON.stringify({ ...rawBundle, schema: 'other' })), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(JSON.stringify({ ...rawBundle, version: 2 })), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(JSON.stringify({ ...rawBundle, extra: true })), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(JSON.stringify({ ...rawBundle, eventCount: 99 })), 'invalid_bundle')
  expectTraceError(() => parseTraceBundle(JSON.stringify({ ...rawBundle, firstSeq: 2 })), 'invalid_bundle')
  assert.equal(verifyTraceBundle(tampered), false)
  expectTraceError(() => parseTraceBundle(42), 'invalid_bundle')

  // Pure createTraceBundle sorts by seq, rejects duplicates, and drops content-like fields before hashing.
  const records = bundle.events
  const shuffled = [records[2], records[0], records[1]]
  const sorted = createTraceBundle(shuffled)
  assert.deepEqual(sorted.events.map((r) => r.seq), [1, 2, 3])
  assert.equal(sorted.digest.value, createTraceBundle([records[0], records[1], records[2]]).digest.value)
  expectTraceError(() => createTraceBundle([records[0], records[0]]), 'invalid_bundle')
  expectTraceError(() => createTraceBundle([{ ...records[0], seq: 0 }]), 'invalid_bundle')
  expectTraceError(() => createTraceBundle([{ ...records[0], prompt: 'raw' }]), 'invalid_bundle')
  const withPrompt = { ...records[0], metadata: { ...records[0].metadata, prompt: 'private one' } }
  const withOtherPrompt = { ...records[0], metadata: { ...records[0].metadata, prompt: 'private two' } }
  assert.equal(createTraceBundle([withPrompt]).digest.value, createTraceBundle([withOtherPrompt]).digest.value)
  assert.equal(JSON.stringify(createTraceBundle([withPrompt]).events).includes('private one'), false)
  const canonicalAgain = parseTraceBundle(serializeTraceBundle(sorted))
  assert.equal(canonicalAgain.digest.value, sorted.digest.value)
})

/* -------------------------------------------------------------------------- */
/* Corrupt / partial / oversize recovery                                      */
/* -------------------------------------------------------------------------- */

test('partial tail and corrupt tail recovery preserves valid prefixes and continues seq', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const store = new TraceStore({ dir, maxEventBytes: 700, maxSegmentBytes: 4000 })
  await store.append(event({ kind: 'tool', toolName: 'one', spanId: 's1' }))
  await store.append(event({ kind: 'tool', toolName: 'two', spanId: 's2' }))
  const segPath = join(dir, 'segment-000000000001.jsonl')
  const partial = '{"v":1,"seq":3,"event":{"kind":"tool","at":'
  await appendFile(segPath, partial)
  const recovered = await store.append(event({ kind: 'tool', toolName: 'three', spanId: 's3', metadata: { note: 'after partial' } }))
  assert.equal(recovered.seq, 3)
  assert.equal(recovered.segment, 'segment-000000000001.jsonl')
  assert.equal(recovered.rotated, false)
  assert.equal(recovered.repairedTail, true)
  assert.equal(recovered.recoveredTailBytes, Buffer.byteLength(partial, 'utf8'))
  let page = await store.query()
  assert.deepEqual(page.records.map((r) => [r.seq, r.toolName]), [[1, 'one'], [2, 'two'], [3, 'three']])
  assert.equal(page.diagnostics.corruptLines, 0)

  // Corrupt newline-terminated tail: both bogus lines are trimmed before the next append.
  const garbage = 'this is not json\n{"still":"not a record"}\n'
  await appendFile(segPath, garbage)
  assert.equal((await store.query()).diagnostics.corruptLines, 2)
  const afterGarbage = await store.append(event({ kind: 'tool', toolName: 'four' }))
  assert.equal(afterGarbage.seq, 4)
  assert.equal(afterGarbage.repairedTail, true)
  assert.equal(afterGarbage.recoveredTailBytes, Buffer.byteLength(garbage, 'utf8'))
  page = await store.query()
  assert.deepEqual(page.records.map((r) => r.seq), [1, 2, 3, 4])
  assert.equal(page.diagnostics.corruptLines, 0)
  const cleanText = await readFile(segPath, 'utf8')
  assert.equal(cleanText.endsWith('\n'), true)
  for (const line of cleanText.split('\n').slice(0, -1)) {
    const parsed = JSON.parse(line)
    assert.equal(parsed.v, 1)
    assert.ok(Number.isInteger(parsed.seq))
  }

  // A complete valid record without a trailing newline is preserved (not truncated); next append adds the newline.
  const validTail = JSON.stringify({ v: 1, seq: 5, event: { kind: 'status', at: T0 + 5, status: 'ok', teamId: 'team-1', spanId: 'tail-preserved' } })
  await appendFile(segPath, validTail)
  const afterValidTail = await store.append(event({ kind: 'status', spanId: 'after-tail' }))
  assert.equal(afterValidTail.seq, 6)
  assert.equal(afterValidTail.repairedTail, true)
  assert.equal(afterValidTail.recoveredTailBytes, 0)
  page = await store.query()
  assert.deepEqual(page.records.map((r) => r.seq), [1, 2, 3, 4, 5, 6])
  assert.equal(page.records[4].spanId, 'tail-preserved')
  assert.equal(page.records[5].spanId, 'after-tail')
  assert.equal(page.diagnostics.corruptLines, 0)

  // A corrupt tail after an entirely corrupt file falls back to the last valid seq in older segments.
  const dir2 = join(root, 'traces2')
  const store2 = new TraceStore({ dir: dir2, maxSegmentBytes: 260, maxEventBytes: 220, maxSegments: 3 })
  let last = null
  for (let i = 0; i < 12; i += 1) {
    last = await store2.append(event({ kind: 'tool', toolName: 'r' + i, metadata: { pad: 'p'.repeat(60) } }))
    if ((await segmentsOf(dir2)).length >= 2) break
  }
  const segs2 = await segmentsOf(dir2)
  assert.ok(segs2.length >= 2, 'need at least two segments')
  await writeFile(join(dir2, segs2[segs2.length - 1]), 'completely corrupt tail only\n')
  const beforeCorrupt = await store2.query({ limit: 100 })
  assert.ok(beforeCorrupt.records.length >= 1)
  const maxBefore = Math.max(...beforeCorrupt.records.map((r) => r.seq))
  const afterCorrupt = await store2.append(event({ kind: 'tool', toolName: 'after-corrupt' }))
  assert.equal(afterCorrupt.seq, maxBefore + 1)
  const afterPage = await store2.query({ limit: 100 })
  assert.equal(afterPage.records[afterPage.records.length - 1].seq, maxBefore + 1)
  assert.equal(afterPage.records[afterPage.records.length - 1].toolName, 'after-corrupt')
  assert.equal(afterPage.diagnostics.corruptLines, 0)
  assert.ok(last.seq >= maxBefore)
})

test('corrupt middle lines are skipped and counted but never rewritten; out-of-order and oversize lines are isolated', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const store = new TraceStore({ dir, maxEventBytes: 400, maxSegmentBytes: 4000 })
  const segPath = join(dir, 'segment-000000000001.jsonl')
  await mkdir(dir, { recursive: true })
  const line = (seq, toolName) => JSON.stringify({ v: 1, seq, event: { kind: 'tool', at: T0 + seq, status: 'ok', teamId: 'team-1', toolName } })
  const hugeEvent = { v: 1, seq: 4, event: { kind: 'tool', at: T0, status: 'ok', teamId: 'team-1', toolName: 'huge', metadata: { blob: 'z'.repeat(1200) } } }
  const tailPartial = '{"v":1,"seq":6,"event":'
  const content = [
    line(1, 'one'),
    '{"broken json',
    line(3, 'three'),
    JSON.stringify(hugeEvent),
    line(5, 'five'),
  ].join('\n') + '\n' + tailPartial
  await writeFile(segPath, content)
  // The huge line and tail partial are read anomalies; valid lines still load.
  let page = await store.query()
  assert.deepEqual(page.records.map((r) => [r.seq, r.toolName]), [[1, 'one'], [3, 'three'], [5, 'five']])
  // corrupt = broken json line + truncated tail partial; the huge line is counted separately as oversize.
  assert.equal(page.diagnostics.oversizeLines, 1)
  assert.equal(page.diagnostics.corruptLines, 2)
  assert.equal(page.diagnostics.outOfOrderLines, 0)

  // Appending repairs only the trailing partial line; the corrupt middle line and oversize line stay untouched.
  const result = await store.append(event({ kind: 'tool', toolName: 'six' }))
  assert.equal(result.seq, 6)
  assert.equal(result.repairedTail, true)
  assert.equal(result.recoveredTailBytes, Buffer.byteLength(tailPartial, 'utf8'))
  page = await store.query()
  assert.deepEqual(page.records.map((r) => r.seq), [1, 3, 5, 6])
  assert.equal(page.diagnostics.corruptLines, 1)
  assert.equal(page.diagnostics.oversizeLines, 1)
  const raw = await readFile(segPath, 'utf8')
  assert.equal(raw.includes('{"broken json\n'), true)
  assert.equal(raw.includes(JSON.stringify(hugeEvent)), true)
  const rawLines = raw.split('\n')
  assert.equal(rawLines.length, 7, 'five planted lines + one appended line + trailing empty')
  assert.equal(rawLines[rawLines.length - 1], '')
  const lastRecord = JSON.parse(rawLines[rawLines.length - 2])
  assert.equal(lastRecord.seq, 6)
  assert.equal(lastRecord.event.toolName, 'six')

  // Out-of-order seq lines are not returned.
  const dir2 = join(root, 'traces2')
  await mkdir(dir2, { recursive: true })
  await writeFile(join(dir2, 'segment-000000000001.jsonl'), [line(7, 'seven'), line(2, 'two')].join('\n') + '\n')
  const store2 = new TraceStore({ dir: dir2 })
  const outOfOrder = await store2.query()
  assert.deepEqual(outOfOrder.records.map((r) => [r.seq, r.toolName]), [[7, 'seven']])
  assert.equal(outOfOrder.diagnostics.outOfOrderLines, 1)
  assert.equal(outOfOrder.diagnostics.corruptLines, 0)

  // Non-record JSON lines (wrong version, missing/extra envelope keys, bad event shape) are corrupt.
  const dir3 = join(root, 'traces3')
  await mkdir(dir3, { recursive: true })
  await writeFile(join(dir3, 'segment-000000000001.jsonl'), [
    JSON.stringify({ v: 2, seq: 1, event: { kind: 'status', at: 1, status: 'ok', teamId: 't' } }),
    JSON.stringify({ v: 1, seq: 2, event: { kind: 'status', at: 1, status: 'ok', teamId: 't' }, extra: true }),
    JSON.stringify({ v: 1, seq: 3, event: { kind: 'status', at: 1, status: 'ok', teamId: 't', prompt: 'raw' } }),
    JSON.stringify({ v: 1, seq: 4, event: { kind: 'status', at: 1, status: 'ok', teamId: 't' } }),
  ].join('\n') + '\n')
  const badRecords = await new TraceStore({ dir: dir3 }).query()
  assert.deepEqual(badRecords.records.map((r) => r.seq), [4])
  assert.equal(badRecords.diagnostics.corruptLines, 3)
})

test('oversize events are rejected atomically and planted oversize lines are skipped safely', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const store = new TraceStore({ dir, maxEventBytes: 600, maxSegmentBytes: 2000 })
  const small = event({ kind: 'tool', toolName: 'small' })
  const bigMetadata = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['metricKey' + i, 'm'.repeat(20)]))
  const big = event({ kind: 'tool', toolName: 'big', metadata: bigMetadata })
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > 600)
  await assert.rejects(() => store.append(big), (error) => error instanceof TraceStoreError && error.code === 'event_too_large')
  assert.deepEqual(await segmentsOf(dir), [])
  // Batch is validated and size-checked before the first byte is written.
  await assert.rejects(() => store.appendMany([small, big]), (error) => error.code === 'event_too_large')
  assert.deepEqual(await segmentsOf(dir), [])
  const ok = await store.appendMany([small, event({ kind: 'tool', toolName: 'small2' })])
  assert.deepEqual(ok.map((r) => r.seq), [1, 2])
  assert.ok(ok.every((r) => r.bytes <= 601))
  assert.ok((await stat(join(dir, ok[0].segment))).size <= 2000)

  // A line whose record bytes exceed maxEventBytes is reported as oversize, never parsed as an event.
  const segPath = join(dir, ok[0].segment)
  const plantedHuge = JSON.stringify({ v: 1, seq: 3, event: { kind: 'tool', at: T0, status: 'ok', teamId: 'team-1', toolName: 'huge', metadata: { blob: 'q'.repeat(5000) } } })
  const validNext = JSON.stringify({ v: 1, seq: 4, event: { kind: 'tool', at: T0, status: 'ok', teamId: 'team-1', toolName: 'next' } })
  await appendFile(segPath, plantedHuge + '\n' + validNext + '\n')
  const page = await store.query()
  assert.deepEqual(page.records.map((r) => r.seq), [1, 2, 4])
  assert.equal(page.diagnostics.oversizeLines, 1)
  assert.equal(page.diagnostics.corruptLines, 0)
  assert.equal(page.diagnostics.linesScanned, 4)
  // Appending after the valid line keeps the huge middle line untouched and continues seq.
  const next = await store.append(event({ kind: 'tool', toolName: 'after-huge' }))
  assert.equal(next.seq, 5)
  assert.equal(next.repairedTail, false)
  const after = await store.query()
  assert.deepEqual(after.records.map((r) => r.seq), [1, 2, 4, 5])
  assert.equal(after.diagnostics.oversizeLines, 1)
})

/* -------------------------------------------------------------------------- */
/* Concurrency                                                                */
/* -------------------------------------------------------------------------- */

test('concurrent in-process appends across instances yield a gapless unique seq order', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const store = new TraceStore({ dir })
  const second = new TraceStore({ dir })
  const total = 48
  const pending = []
  for (let i = 0; i < total; i += 1) {
    const target = i % 2 === 0 ? store : second
    pending.push(target.append(event({ kind: 'task', at: T0 + i, taskAction: 'work', metadata: { index: i } })))
  }
  const results = await Promise.all(pending)
  const seqs = results.map((r) => r.seq).sort((a, b) => a - b)
  assert.deepEqual(seqs, Array.from({ length: total }, (_, i) => i + 1))
  const page = await store.query({ limit: total })
  assert.equal(page.records.length, total)
  assert.deepEqual(page.records.map((r) => r.seq), seqs)
  assert.deepEqual(page.records.map((r) => r.metadata.index).sort((a, b) => a - b), Array.from({ length: total }, (_, i) => i))
  assert.equal(page.diagnostics.corruptLines, 0)
  const names = await segmentsOf(dir)
  let lines = 0
  for (const name of names) {
    const text = await readFile(join(dir, name), 'utf8')
    assert.equal(text.endsWith('\n'), true)
    for (const raw of text.split('\n').slice(0, -1)) {
      const parsed = JSON.parse(raw)
      assert.ok(Number.isInteger(parsed.seq) && parsed.seq >= 1)
      lines += 1
    }
  }
  assert.equal(lines, total)
  assert.equal((await readdir(dir)).includes('.trace.lock'), false)
})

test('appendMany assigns consecutive seq values in input order and accepts an empty batch', async (t) => {
  const root = await tempDir(t)
  const store = new TraceStore({ dir: join(root, 'traces') })
  assert.deepEqual(await store.appendMany([]), [])
  const results = await store.appendMany([
    event({ kind: 'task', taskAction: 'a' }),
    event({ kind: 'task', taskAction: 'b' }),
    event({ kind: 'task', taskAction: 'c' }),
  ])
  assert.deepEqual(results.map((r) => r.seq), [1, 2, 3])
  const page = await store.query()
  assert.deepEqual(page.records.map((r) => r.taskAction), ['a', 'b', 'c'])
})

test('separate processes appending concurrently are serialized by the lock file', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  const script = join(root, 'worker.mjs')
  const workerSource = [
    'import { TraceStore } from ' + JSON.stringify(MODULE_URL),
    'const [dir, worker, count] = process.argv.slice(2)',
    'const store = new TraceStore({ dir, lockTimeoutMs: 30000, lockStaleMs: 20000, maxSegments: 12 })',
    'const results = await Promise.all(Array.from({ length: Number(count) }, (_, i) => store.append({',
    "  kind: 'task', at: 1700000000000 + Number(worker) * 1000 + i, status: 'ok', teamId: 'team-x',",
    "  memberId: 'worker-' + worker, metadata: { worker: Number(worker), i },",
    '})))',
    'if (results.length !== Number(count)) process.exit(3)',
    'process.exit(0)',
  ].join('\n')
  await writeFile(script, workerSource, 'utf8')
  const workers = 3
  const perWorker = 14
  const runWorker = (id) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, dir, String(id), String(perWorker)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', (code) => { if (code === 0) resolve(); else reject(new Error('worker ' + id + ' exited ' + code + ': ' + stderr)) })
  })
  await Promise.all(Array.from({ length: workers }, (_, id) => runWorker(id)))
  const store = new TraceStore({ dir })
  const page = await store.query({ limit: 200 })
  const total = workers * perWorker
  assert.equal(page.records.length, total)
  assert.deepEqual(page.records.map((r) => r.seq), Array.from({ length: total }, (_, i) => i + 1))
  assert.equal(page.diagnostics.corruptLines, 0)
  for (let id = 0; id < workers; id += 1) {
    const mine = page.records.filter((r) => r.memberId === 'worker-' + id)
    assert.equal(mine.length, perWorker)
    assert.deepEqual(mine.map((r) => r.metadata.i), Array.from({ length: perWorker }, (_, i) => i))
  }
  assert.equal((await readdir(dir)).includes('.trace.lock'), false)
})

test('a fresh lock times out, a stale lock is recovered, and the lock is always released', async (t) => {
  const root = await tempDir(t)
  const dir = join(root, 'traces')
  await mkdir(dir, { recursive: true })
  const lockPath = join(dir, '.trace.lock')
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'someone-else', at: Date.now() }))
  const store = new TraceStore({ dir, lockTimeoutMs: 80, lockStaleMs: 60_000 })
  await assert.rejects(() => store.append(event()), (error) => error instanceof TraceStoreError && error.code === 'lock_timeout')
  assert.deepEqual(await segmentsOf(dir), [])
  assert.equal(await readFile(lockPath, 'utf8').then((text) => JSON.parse(text).token), 'someone-else')
  const old = new Date(Date.now() - 120_000)
  await utimes(lockPath, old, old)
  const result = await store.append(event())
  assert.equal(result.seq, 1)
  assert.equal((await readdir(dir)).includes('.trace.lock'), false)
  const page = await store.query()
  assert.equal(page.records.length, 1)
})
