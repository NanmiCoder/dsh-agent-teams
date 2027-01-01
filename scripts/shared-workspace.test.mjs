// t2 shared workspace/replay: notes, decisions, search, artifacts, handoff, replay, lifecycle and authenticated routes.
// Tests run against compiled ../lib outputs (npx tsc -p tsconfig.json), using real filesystem fixtures in temp directories.
// No live desktop host/provider is exercised here: routes are driven through authenticatedWebRoutes with synthetic peers
// and gate stubs, and trace/message fixtures are synthetic. See docs/shared-workspace-replay-contract.md.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, renameSync, lstatSync, symlinkSync, unlinkSync, statSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  SHARED_LIMITS, SHARED_WORKSPACE_DIR, SHARED_WORKSPACE_FILE, SHARED_ARTIFACTS_FILE, SHARED_BLOB_DIR,
  SHARED_NOTE_ID_PATTERN, SHARED_DECISION_ID_PATTERN, SHARED_ARTIFACT_ID_PATTERN, SHARED_SHA256_PATTERN,
  SHARED_ARTIFACT_KINDS, SHARED_ARTIFACT_MEDIA_TYPES, SHARED_DECISION_STATUSES, SHARED_REPLAY_EVENT_KINDS, SHARED_REPLAY_EXPORT_FORMATS,
  SharedWorkspaceError, addNote, editNote, addDecision, editDecision, searchWorkspace, getSharedWorkspaceStats, redactWorkspaceText,
  addArtifact, listArtifacts, getArtifact, getArtifactPreview, readArtifactContent, buildHandoffSummary, buildReplay, exportReplay,
} from '../lib/shared-workspace.js'
import {
  registerSharedWorkspaceRoutes, createSharedWorkspaceRoutes, SHARED_WORKSPACE_ROUTE_PREFIX, SHARED_WORKSPACE_ROUTE_PATH, SHARED_ARTIFACTS_ROUTE_PATH,
  SHARED_ARTIFACT_ROUTE_PATH, SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, SHARED_HANDOFF_ROUTE_PATH, SHARED_REPLAY_ROUTE_PATH, SHARED_ACTIONS_ROUTE_PATH,
} from '../lib/shared-workspace-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir } from '../lib/state.js'
import { canonicalTeamWorkspace } from '../lib/workspace-identity.js'
import { archiveTeam, trashTeam, restoreTeam, previewPurge, confirmPurge } from '../lib/team-lifecycle.js'
import { TraceStore } from '../lib/trace-store.js'

const NOW = 1_900_000_000_000
const DAY_MS = 86_400_000
const sha256Hex = value => createHash('sha256').update(value).digest('hex')

function fixture(t, label) {
  const workspace = canonicalTeamWorkspace(mkdtempSync(join(tmpdir(), 'agent-sw-' + label + '-')))
  const stateRoot = join(workspace, '.agent-teams')
  mkdirSync(stateRoot, { recursive: true })
  t.after(() => { try { rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ } })
  return { workspace, stateRoot }
}

function makeTeam(id, overrides = {}) {
  const base = {
    id, name: 'Team ' + id, captainSessionId: 'captain-1', createdAt: NOW - 20 * DAY_MS, phase: 'running', taskSeq: 3,
    members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: NOW - 20 * DAY_MS, status: 'idle' }],
    tasks: [{ id: 't1', subject: 'Completed work', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-secret-a1', createdAt: NOW - 19 * DAY_MS, updatedAt: NOW - 18 * DAY_MS, completedAt: NOW - 18 * DAY_MS, output: 'finished output' }],
  }
  return { ...base, ...overrides }
}

async function addTeam(stateRoot, id, overrides = {}) {
  const team = makeTeam(id, overrides)
  await createTeamDir(stateRoot, team)
  mkdirSync(join(stateRoot, id, 'inbox'), { recursive: true })
  writeFileSync(join(stateRoot, id, 'inbox', 'messages.jsonl'), '')
  mkdirSync(join(stateRoot, id, 'history'), { recursive: true })
  return team
}

async function expectSw(promise, code, status) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof SharedWorkspaceError, 'expected SharedWorkspaceError, got ' + String(error))
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  })
}

/* -------------------------------------------------------------------------- */
/* Constants and redaction                                                    */
/* -------------------------------------------------------------------------- */

test('shared workspace constants pin storage names, id shapes and safe media types', () => {
  assert.equal(SHARED_WORKSPACE_DIR, 'workspace')
  assert.equal(SHARED_WORKSPACE_FILE, 'workspace.json')
  assert.equal(SHARED_ARTIFACTS_FILE, 'artifacts.json')
  assert.equal(SHARED_BLOB_DIR, 'blobs')
  assert.ok(SHARED_NOTE_ID_PATTERN.test('n_0123456789ab'))
  assert.ok(!SHARED_NOTE_ID_PATTERN.test('n_0123456789a'))
  assert.ok(!SHARED_NOTE_ID_PATTERN.test('n_0123456789AB'))
  assert.ok(SHARED_DECISION_ID_PATTERN.test('d_abcdef012345'))
  assert.ok(SHARED_ARTIFACT_ID_PATTERN.test('a_abcdef012345'))
  assert.ok(SHARED_SHA256_PATTERN.test('a'.repeat(64)))
  assert.ok(!SHARED_SHA256_PATTERN.test('A'.repeat(64)))
  assert.deepEqual([...SHARED_ARTIFACT_KINDS], ['doc', 'diff', 'report', 'image', 'commit'])
  assert.deepEqual([...SHARED_DECISION_STATUSES], ['proposed', 'accepted', 'rejected', 'superseded'])
  assert.deepEqual([...SHARED_REPLAY_EVENT_KINDS], ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace'])
  assert.deepEqual([...SHARED_REPLAY_EXPORT_FORMATS], ['json', 'jsonl', 'markdown'])
  for (const kind of SHARED_ARTIFACT_KINDS) {
    const allowed = SHARED_ARTIFACT_MEDIA_TYPES[kind]
    assert.ok(allowed.length > 0, kind + ' allows media types')
    for (const active of ['text/html', 'image/svg+xml', 'application/javascript', 'text/javascript', 'application/xhtml+xml']) assert.equal(allowed.includes(active), false, kind + ' must not allow ' + active)
  }
  assert.deepEqual([...SHARED_ARTIFACT_MEDIA_TYPES.image].sort(), ['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
  assert.deepEqual([...SHARED_ARTIFACT_MEDIA_TYPES.doc].sort(), ['application/json', 'application/pdf', 'text/csv', 'text/markdown', 'text/plain'])
  assert.deepEqual([...SHARED_ARTIFACT_MEDIA_TYPES.diff].sort(), ['text/plain', 'text/x-diff'])
  assert.deepEqual([...SHARED_ARTIFACT_MEDIA_TYPES.report].sort(), ['application/json', 'text/csv', 'text/markdown', 'text/plain'])
  assert.deepEqual([...SHARED_ARTIFACT_MEDIA_TYPES.commit].sort(), ['application/json', 'application/vnd.agent-teams.commit+json', 'text/plain'])
  assert.equal(SHARED_LIMITS.maxNotesPerTeam, 200)
  assert.equal(SHARED_LIMITS.maxDecisionsPerTeam, 200)
  assert.equal(SHARED_LIMITS.maxArtifactsPerTeam, 200)
  assert.equal(SHARED_LIMITS.maxArtifactTextBytes, 524288)
  assert.equal(SHARED_LIMITS.maxArtifactBinaryBytes, 1048576)
  assert.equal(SHARED_LIMITS.maxReplayTraceEvents, 3000)
  assert.equal(SHARED_LIMITS.maxReplayMessages, 2000)
  assert.equal(SHARED_LIMITS.maxReplayExportEvents, 5000)
})

test('redaction helper removes secret assignments and key material deterministically', () => {
  const clean = redactWorkspaceText('plain build notes with no credentials')
  assert.equal(clean.redacted, false)
  assert.equal(clean.redactions, 0)
  assert.equal(clean.text, 'plain build notes with no credentials')
  const assignment = redactWorkspaceText('Use api_key=supersecretvalue123456 and password: hunter2hunter2 for access')
  assert.equal(assignment.redacted, true)
  assert.ok(assignment.redactions >= 2)
  assert.equal(assignment.text.includes('supersecretvalue123456'), false)
  assert.equal(assignment.text.includes('hunter2hunter2'), false)
  assert.match(assignment.text, /api_key=\[REDACTED\]/)
  assert.match(assignment.text, /password: \[REDACTED\]/)
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7secretkeymaterial\n-----END PRIVATE KEY-----'
  const keyed = redactWorkspaceText('material: ' + pem)
  assert.equal(keyed.redacted, true)
  assert.equal(keyed.text.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7secretkeymaterial'), false)
  const token = redactWorkspaceText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNlY3JldA')
  assert.equal(token.redacted, true)
  assert.equal(token.text.includes('eyJhbGciOiJIUzI1NiJ9'), false)
  assert.equal(redactWorkspaceText('token=abc').text, 'token=[REDACTED]')
  // Assemble the synthetic Slack-shaped fixture at runtime so secret scanners do not flag a test literal.
  const slackFixture = ['xoxb', '123456789012', 'abcdefghijklmnopqrstuvwx'].join('-')
  const first = redactWorkspaceText(slackFixture)
  assert.equal(first.redacted, true)
  assert.equal(first.text.includes('abcdefghijklmnopqrstuvwx'), false)
})

/* -------------------------------------------------------------------------- */
/* Notes                                                                      */
/* -------------------------------------------------------------------------- */

test('notes: add redacts secrets, edit checks revisions, history is capped and links are validated', async (t) => {
  const f = fixture(t, 'notes')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const secret = 'supersecretpassword123'
  const added = await addNote(f.stateRoot, 'alpha', { title: 'Deploy plan', body: 'Line one\nUse password=' + secret + ' for now', tags: [' Plan ', 'API', 'plan'], author: 'alice', taskId: 't1' }, { now: NOW, actor: 'owner' })
  assert.equal(added.teamId, 'alpha')
  assert.equal(added.lifecycleState, 'live')
  assert.equal(added.readOnly, false)
  assert.equal(added.workspaceRevision, 1)
  const note = added.note
  assert.ok(SHARED_NOTE_ID_PATTERN.test(note.id))
  assert.equal(note.title, 'Deploy plan')
  assert.equal(note.body.includes(secret), false)
  assert.match(note.body, /password=\[REDACTED\]/)
  assert.equal(note.redacted, true)
  assert.ok(note.redactions >= 1)
  assert.deepEqual(note.tags, ['plan', 'api'])
  assert.equal(note.author, 'alice')
  assert.equal(note.taskId, 't1')
  assert.equal(note.createdAt, NOW)
  assert.equal(note.updatedAt, NOW)
  assert.equal(note.revision, 1)
  assert.deepEqual(note.history, [])
  assert.equal(note.lastEditedBy, undefined)
  // Title redaction also applies before Persian-style stored content is written.
  const titled = await addNote(f.stateRoot, 'alpha', { title: 'Rotate token=titleSecretValue1234 now', body: 'ok' }, { now: NOW + 1, actor: 'captain-1' })
  assert.equal(titled.note.author, 'captain-1')
  assert.equal(titled.note.title.includes('titleSecretValue1234'), false)
  assert.match(titled.note.title, /\[REDACTED\]/)
  assert.equal(titled.note.redacted, true)
  assert.equal(titled.workspaceRevision, 2)
  const defaulted = await addNote(f.stateRoot, 'alpha', { title: 'Default author', body: 'ok', tags: [] }, { now: NOW + 2 })
  assert.equal(defaulted.note.author, 'owner')
  assert.equal(defaulted.workspaceRevision, 3)
  const edited = await editNote(f.stateRoot, 'alpha', note.id, { expectedRevision: 1, title: 'Deploy plan v2', body: 'plain body', tags: ['ops'], taskId: null }, { now: NOW + 10, actor: 'bob' })
  assert.equal(edited.workspaceRevision, 4)
  assert.equal(edited.note.id, note.id)
  assert.equal(edited.note.revision, 2)
  assert.equal(edited.note.title, 'Deploy plan v2')
  assert.equal(edited.note.body, 'plain body')
  assert.deepEqual(edited.note.tags, ['ops'])
  assert.equal(edited.note.taskId, undefined)
  assert.equal(edited.note.author, 'alice')
  assert.equal(edited.note.lastEditedBy, 'bob')
  assert.equal(edited.note.createdAt, NOW)
  assert.equal(edited.note.updatedAt, NOW + 10)
  assert.equal(edited.note.history.length, 1)
  assert.equal(edited.note.history[0].revision, 1)
  assert.equal(edited.note.history[0].title, 'Deploy plan')
  assert.equal(edited.note.history[0].body.includes(secret), false)
  assert.deepEqual(edited.note.history[0].tags, ['plan', 'api'])
  // History stores the prior revision snapshot with the editor who produced it (revision 1 was authored by alice).
  assert.equal(edited.note.history[0].editedBy, 'alice')
  assert.equal(edited.note.history[0].editedAt, NOW)
  assert.equal(edited.note.redacted, true)
  // A stale expectedRevision is refused without changing the stored note.
  await assert.rejects(editNote(f.stateRoot, 'alpha', note.id, { expectedRevision: 1, title: 'stale' }, { now: NOW + 11 }), error => {
    assert.ok(error instanceof SharedWorkspaceError)
    assert.equal(error.code, 'revision_conflict')
    assert.equal(error.status, 409)
    assert.deepEqual(error.details, { noteId: note.id, expectedRevision: 1, currentRevision: 2 })
    return true
  })
  const afterConflict = await searchWorkspace(f.stateRoot, 'alpha', { q: 'Deploy plan v2' }, { now: NOW + 12 })
  assert.equal(afterConflict.total, 1)
  assert.equal(afterConflict.items[0].revision, 2)
  // Edits with no editable fields or bad ids fail closed.
  await expectSw(editNote(f.stateRoot, 'alpha', note.id, { expectedRevision: 2 }, { now: NOW + 13 }), 'invalid_request', 400)
  await expectSw(editNote(f.stateRoot, 'alpha', 'not-an-id', { expectedRevision: 2, title: 'x' }, { now: NOW + 13 }), 'invalid_request', 400)
  await expectSw(editNote(f.stateRoot, 'alpha', 'n_000000000000', { expectedRevision: 1, title: 'x' }, { now: NOW + 13 }), 'not_found', 404)
  // The history keeps only the five most recent previous revisions (oldest -> newest).
  let current = edited.note
  for (let i = 0; i < 7; i += 1) {
    const next = await editNote(f.stateRoot, 'alpha', note.id, { expectedRevision: current.revision, title: 'v' + (i + 2), body: 'body ' + (i + 2) }, { now: NOW + 20 + i, actor: 'editor-' + i })
    current = next.note
  }
  assert.equal(current.revision, 9)
  assert.equal(current.title, 'v8')
  assert.deepEqual(current.history.map(entry => entry.revision), [4, 5, 6, 7, 8])
  assert.deepEqual(current.history.map(entry => entry.title), ['v3', 'v4', 'v5', 'v6', 'v7'])
  assert.equal(current.history[4].editedBy, 'editor-5')
  assert.equal(current.history[4].editedAt, NOW + 25)
  // Validation limits.
  await expectSw(addNote(f.stateRoot, 'alpha', { title: '', body: 'x' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'x'.repeat(SHARED_LIMITS.maxNoteTitleChars + 1), body: 'x' }, { now: NOW }), 'limit_exceeded', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x'.repeat(SHARED_LIMITS.maxNoteBodyChars + 1) }, { now: NOW }), 'limit_exceeded', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'bad\u0000byte' }, { now: NOW }), 'invalid_request', 400)
  const tooManyTags = Array.from({ length: SHARED_LIMITS.maxNoteTags + 1 }, (_, i) => 'tag' + i)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', tags: tooManyTags }, { now: NOW }), 'limit_exceeded', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', tags: ['bad tag!'] }, { now: NOW }), 'invalid_request', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', tags: ['t'.repeat(SHARED_LIMITS.maxTagChars + 1)] }, { now: NOW }), 'invalid_request', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', tags: 'plan' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', taskId: 'missing-task' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', author: 'a'.repeat(SHARED_LIMITS.maxAuthorChars + 1) }, { now: NOW }), 'limit_exceeded', 400)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'ok', body: 'x', author: 'bad\nname' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(editNote(f.stateRoot, 'alpha', note.id, { expectedRevision: current.revision, title: 'x'.repeat(SHARED_LIMITS.maxNoteTitleChars + 1) }, { now: NOW + 40 }), 'limit_exceeded', 400)
  // A rejected mutation did not bump the revision.
  const stats = await getSharedWorkspaceStats(f.stateRoot, 'alpha', {})
  assert.equal(stats.counts.notes, 3)
  // 3 adds + 1 edit + 7 edits = 11 successful workspace mutations.
  assert.equal(stats.workspaceRevision, 11)
})

/* -------------------------------------------------------------------------- */
/* Decisions                                                                  */
/* -------------------------------------------------------------------------- */

test('decisions: status transitions, supersede chain, edit conflicts and validation', async (t) => {
  const f = fixture(t, 'decisions')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const d1 = (await addDecision(f.stateRoot, 'alpha', { title: 'Choose database', body: 'Compare options', author: 'alice', taskId: 't1' }, { now: NOW, actor: 'owner' })).decision
  // The default actor is owner; author defaults to the same actor when omitted.
  assert.ok(SHARED_DECISION_ID_PATTERN.test(d1.id))
  assert.equal(d1.status, 'proposed')
  assert.equal(d1.author, 'alice')
  assert.equal(d1.decidedBy, undefined)
  assert.equal(d1.revision, 1)
  assert.equal(d1.taskId, 't1')
  assert.equal(d1.redacted, false)
  assert.equal(d1.createdAt, NOW)
  assert.equal(d1.updatedAt, NOW)
  assert.equal(d1.supersedes, undefined)
  const defaultAuthor = (await addDecision(f.stateRoot, 'alpha', { title: 'Default author decision', body: 'x' }, { now: NOW + 1, actor: 'captain-1' })).decision
  assert.equal(defaultAuthor.author, 'captain-1')
  const ownerDefault = (await addDecision(f.stateRoot, 'alpha', { title: 'Owner default', body: 'x' }, { now: NOW + 2 })).decision
  assert.equal(ownerDefault.author, 'owner')
  const secret = 'supersecrettoken123456'
  const accepted = await editDecision(f.stateRoot, 'alpha', d1.id, { expectedRevision: 1, status: 'accepted', body: 'Use SQLite\napi_key=' + secret }, { now: NOW + 3, actor: 'bob' })
  assert.equal(accepted.decision.id, d1.id)
  assert.equal(accepted.decision.status, 'accepted')
  assert.equal(accepted.decision.decidedBy, 'bob')
  assert.equal(accepted.decision.lastEditedBy, 'bob')
  assert.equal(accepted.decision.author, 'alice')
  assert.equal(accepted.decision.revision, 2)
  assert.equal(accepted.decision.updatedAt, NOW + 3)
  assert.equal(accepted.decision.body.includes(secret), false)
  assert.match(accepted.decision.body, /api_key=\[REDACTED\]/)
  assert.equal(accepted.decision.redacted, true)
  assert.ok(accepted.decision.redactions >= 1)
  // A later accepted decision can supersede an earlier one; the old one is marked superseded once.
  const d2 = (await addDecision(f.stateRoot, 'alpha', { title: 'Use Postgres', body: 'Team voted for Postgres', status: 'accepted', supersedes: d1.id, author: 'carol' }, { now: NOW + 4, actor: 'carol' })).decision
  assert.equal(d2.status, 'accepted')
  assert.equal(d2.supersedes, d1.id)
  assert.equal(d2.decidedBy, 'carol')
  assert.equal(d2.author, 'carol')
  const superseded = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', status: 'superseded' }, { now: NOW + 5 })
  assert.equal(superseded.total, 1)
  assert.equal(superseded.items[0].id, d1.id)
  assert.equal(superseded.items[0].status, 'superseded')
  assert.equal(superseded.items[0].supersededBy, d2.id)
  assert.equal(superseded.items[0].revision, 3)
  assert.equal(superseded.items[0].updatedAt, NOW + 4)
  const acceptedNow = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', status: 'accepted' }, { now: NOW + 5 })
  assert.deepEqual(acceptedNow.items.map(item => item.id), [d2.id])
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: 'Third', body: 'x', status: 'accepted', supersedes: d1.id }, { now: NOW + 6 }), 'invalid_request', 400)
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: 'Ghost', body: 'x', supersedes: 'd_000000000000' }, { now: NOW + 6 }), 'invalid_request', 400)
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: 'Bad link', body: 'x', supersedes: 'nope' }, { now: NOW + 6 }), 'invalid_request', 400)
  // A superseding decision that is only proposed does not mark the old one superseded.
  const d3 = (await addDecision(f.stateRoot, 'alpha', { title: 'Use DuckDB', body: 'proposal', supersedes: d2.id }, { now: NOW + 7, actor: 'dave' })).decision
  assert.equal(d3.status, 'proposed')
  assert.equal(d3.supersedes, d2.id)
  assert.equal(d3.decidedBy, undefined)
  assert.equal((await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', status: 'accepted' }, { now: NOW + 8 })).total, 1)
  // Editing revisions, status transitions and clearing decidedBy when the status is no longer a decision.
  await assert.rejects(editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 2, title: 'stale' }, { now: NOW + 9 }), error => {
    assert.ok(error instanceof SharedWorkspaceError)
    assert.equal(error.code, 'revision_conflict')
    assert.equal(error.status, 409)
    assert.deepEqual(error.details, { decisionId: d2.id, expectedRevision: 2, currentRevision: 1 })
    return true
  })
  const reopened = await editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 1, status: 'proposed', title: 'Revisit Postgres' }, { now: NOW + 10, actor: 'erin' })
  assert.equal(reopened.decision.revision, 2)
  assert.equal(reopened.decision.status, 'proposed')
  assert.equal(reopened.decision.decidedBy, undefined)
  assert.equal(reopened.decision.lastEditedBy, 'erin')
  assert.equal(reopened.decision.title, 'Revisit Postgres')
  const rejected = await editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 2, status: 'rejected' }, { now: NOW + 11, actor: 'frank' })
  assert.equal(rejected.decision.status, 'rejected')
  assert.equal(rejected.decision.decidedBy, 'frank')
  assert.equal(rejected.decision.revision, 3)
  assert.equal(rejected.decision.updatedAt, NOW + 11)
  await expectSw(editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 3 }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 3, title: 'x'.repeat(SHARED_LIMITS.maxDecisionTitleChars + 1) }, { now: NOW + 12 }), 'limit_exceeded', 400)
  await expectSw(editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 3, body: 'x'.repeat(SHARED_LIMITS.maxDecisionBodyChars + 1) }, { now: NOW + 12 }), 'limit_exceeded', 400)
  await expectSw(editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 3, status: 'maybe' }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(editDecision(f.stateRoot, 'alpha', d2.id, { expectedRevision: 3, taskId: 'missing-task' }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(editDecision(f.stateRoot, 'alpha', 'd_000000000000', { expectedRevision: 1, title: 'x' }, { now: NOW + 12 }), 'not_found', 404)
  await expectSw(editDecision(f.stateRoot, 'alpha', 'bad-id', { expectedRevision: 1, title: 'x' }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: 'ok', body: 'x', status: 'bogus' }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: '', body: 'x' }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: 'ok', body: 'x', taskId: 'missing' }, { now: NOW + 12 }), 'invalid_request', 400)
  await expectSw(addDecision(f.stateRoot, 'alpha', { title: 'ok', body: 'x', author: 'a'.repeat(SHARED_LIMITS.maxAuthorChars + 1) }, { now: NOW + 12 }), 'limit_exceeded', 400)
  // Titles are redacted too.
  const redTitle = (await addDecision(f.stateRoot, 'alpha', { title: 'Rotate token=decisionTitleSecret123', body: 'x', author: 'gina' }, { now: NOW + 13 })).decision
  assert.equal(redTitle.title.includes('decisionTitleSecret123'), false)
  assert.match(redTitle.title, /\[REDACTED\]/)
  assert.equal(redTitle.redacted, true)
})

/* -------------------------------------------------------------------------- */
/* Search and stats                                                           */
/* -------------------------------------------------------------------------- */

test('workspace search: weighted ranking, all-token matching, filters, pagination and validation', async (t) => {
  const f = fixture(t, 'search')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  // A body literally starting with "Token bucket" is rewritten by the secret-assignment redactor, so this phrase avoids that prefix.
  const n1 = (await addNote(f.stateRoot, 'alpha', { title: 'Rate limiter design', body: 'A bucket algorithm for the API gateway', tags: ['architecture'], author: 'alice', taskId: 't1' }, { now: NOW + 1 })).note
  const n2 = (await addNote(f.stateRoot, 'alpha', { title: 'Deployment checklist', body: 'rate limiter must be configured first', tags: ['ops'], author: 'bob' }, { now: NOW + 2 })).note
  const n3 = (await addNote(f.stateRoot, 'alpha', { title: 'Misc notes', body: 'unrelated content', tags: ['misc'], author: 'alice' }, { now: NOW + 3 })).note
  const d1 = (await addDecision(f.stateRoot, 'alpha', { title: 'Use rate limiter library', body: 'Accepted choice for throttling', status: 'accepted', author: 'carol', taskId: 't1' }, { now: NOW + 4, actor: 'carol' })).decision
  const d2 = (await addDecision(f.stateRoot, 'alpha', { title: 'Feature flag', body: 'rate limiter behind a flag', status: 'proposed', author: 'bob' }, { now: NOW + 5, actor: 'bob' })).decision
  const leaked = 'Hunter2Hunter2Value'
  const n4 = (await addNote(f.stateRoot, 'alpha', { title: 'Secret handling', body: 'Use password=' + leaked + ' when rotating', tags: ['security'], author: 'alice' }, { now: NOW + 6 })).note
  const all = await searchWorkspace(f.stateRoot, 'alpha', { q: 'rate limiter' }, { now: NOW + 10 })
  assert.equal(all.schema, 'agent-teams-workspace-search')
  assert.equal(all.version, 1)
  assert.equal(all.teamId, 'alpha')
  assert.equal(all.lifecycleState, 'live')
  assert.equal(all.readOnly, false)
  assert.equal(all.total, 4)
  assert.equal(all.limit, 20)
  assert.equal(all.offset, 0)
  assert.deepEqual(all.counts, { notes: 2, decisions: 2 })
  assert.deepEqual(all.items.map(item => item.id), [d1.id, n1.id, d2.id, n2.id])
  assert.deepEqual(all.query, { type: 'all', q: 'rate limiter' })
  assert.equal(all.items[0].type, 'decision')
  assert.equal(all.items[0].status, 'accepted')
  assert.equal(all.items[0].decidedBy, 'carol')
  assert.equal(all.items[0].author, 'carol')
  assert.equal(all.items[1].type, 'note')
  assert.deepEqual(all.items[1].tags, ['architecture'])
  assert.equal(all.items[1].taskId, 't1')
  assert.equal(typeof all.items[1].snippet, 'string')
  assert.ok(all.items[1].snippet.length > 0)
  assert.equal(all.items[1].revision, 1)
  // Case-insensitive and order-independent tokens, all must match the same item.
  const caseInsensitive = await searchWorkspace(f.stateRoot, 'alpha', { q: 'RATE limiter' }, { now: NOW + 10 })
  assert.deepEqual(caseInsensitive.items.map(item => item.id), [d1.id, n1.id, d2.id, n2.id])
  const both = await searchWorkspace(f.stateRoot, 'alpha', { q: 'rate flag' }, { now: NOW + 10 })
  assert.equal(both.total, 1)
  assert.equal(both.items[0].id, d2.id)
  const reversed = await searchWorkspace(f.stateRoot, 'alpha', { q: 'flag rate' }, { now: NOW + 10 })
  assert.deepEqual(reversed.items.map(item => item.id), [d2.id])
  const phrase = await searchWorkspace(f.stateRoot, 'alpha', { q: 'bucket algorithm' }, { now: NOW + 10 })
  assert.deepEqual(phrase.items.map(item => item.id), [n1.id])
  const none = await searchWorkspace(f.stateRoot, 'alpha', { q: 'no-such-token-anywhere' }, { now: NOW + 10 })
  assert.equal(none.total, 0)
  assert.deepEqual(none.items, [])
  assert.deepEqual(none.counts, { notes: 0, decisions: 0 })
  // Type filters.
  const notesOnly = await searchWorkspace(f.stateRoot, 'alpha', { type: 'note', q: 'rate limiter' }, { now: NOW + 10 })
  assert.deepEqual(notesOnly.items.map(item => item.id), [n1.id, n2.id])
  assert.deepEqual(notesOnly.counts, { notes: 2, decisions: 0 })
  assert.deepEqual(notesOnly.query, { type: 'note', q: 'rate limiter' })
  const decisionsOnly = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', q: 'rate limiter' }, { now: NOW + 10 })
  assert.deepEqual(decisionsOnly.items.map(item => item.id), [d1.id, d2.id])
  assert.deepEqual(decisionsOnly.counts, { notes: 0, decisions: 2 })
  // Tag filter applies to notes only; status filter applies to decisions only.
  const tagged = await searchWorkspace(f.stateRoot, 'alpha', { tag: 'architecture' }, { now: NOW + 10 })
  assert.deepEqual(tagged.items.map(item => item.id), [n1.id])
  assert.deepEqual(tagged.query, { type: 'all', tag: 'architecture' })
  const tagOnDecisions = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', tag: 'architecture' }, { now: NOW + 10 })
  assert.equal(tagOnDecisions.total, 0)
  const accepted = await searchWorkspace(f.stateRoot, 'alpha', { status: 'accepted' }, { now: NOW + 10 })
  assert.deepEqual(accepted.items.map(item => item.id), [d1.id])
  const statusOnNotes = await searchWorkspace(f.stateRoot, 'alpha', { type: 'note', status: 'accepted' }, { now: NOW + 10 })
  assert.equal(statusOnNotes.total, 0)
  const byAuthor = await searchWorkspace(f.stateRoot, 'alpha', { author: 'alice' }, { now: NOW + 10 })
  assert.deepEqual(byAuthor.items.map(item => item.id).sort(), [n1.id, n3.id, n4.id].sort())
  const byTask = await searchWorkspace(f.stateRoot, 'alpha', { taskId: 't1' }, { now: NOW + 10 })
  assert.deepEqual(byTask.items.map(item => item.id).sort(), [n1.id, d1.id].sort())
  // Pagination.
  const page1 = await searchWorkspace(f.stateRoot, 'alpha', { q: 'rate limiter', limit: 2, offset: 0 }, { now: NOW + 10 })
  assert.equal(page1.total, 4)
  assert.equal(page1.limit, 2)
  assert.equal(page1.offset, 0)
  assert.deepEqual(page1.items.map(item => item.id), [d1.id, n1.id])
  assert.deepEqual(page1.counts, { notes: 2, decisions: 2 })
  const page2 = await searchWorkspace(f.stateRoot, 'alpha', { q: 'rate limiter', limit: 2, offset: 2 }, { now: NOW + 10 })
  assert.deepEqual(page2.items.map(item => item.id), [d2.id, n2.id])
  const page3 = await searchWorkspace(f.stateRoot, 'alpha', { q: 'rate limiter', limit: 2, offset: 4 }, { now: NOW + 10 })
  assert.equal(page3.total, 4)
  assert.deepEqual(page3.items, [])
  // Redaction survives indexing: the raw secret is not searchable and never appears in results.
  const leakSearch = await searchWorkspace(f.stateRoot, 'alpha', { q: leaked }, { now: NOW + 10 })
  assert.equal(leakSearch.total, 0)
  const safeSearch = await searchWorkspace(f.stateRoot, 'alpha', { q: 'handling' }, { now: NOW + 10 })
  assert.deepEqual(safeSearch.items.map(item => item.id), [n4.id])
  const serialized = JSON.stringify(safeSearch)
  assert.equal(serialized.includes(leaked), false)
  assert.match(safeSearch.items[0].body, /password=\[REDACTED\]/)
  assert.match(safeSearch.items[0].snippet, /\[REDACTED\]/)
  // Validation.
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { limit: 0 }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { limit: 101 }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { limit: 'abc' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { offset: -1 }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { type: 'bogus' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { q: 'x'.repeat(SHARED_LIMITS.maxSearchQueryChars + 1) }, { now: NOW }), 'limit_exceeded', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { q: Array.from({ length: SHARED_LIMITS.maxSearchTokens + 1 }, (_, i) => 't' + i).join(' ') }, { now: NOW }), 'limit_exceeded', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { q: 'bad\u0000term' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { status: 'bogus' }, { now: NOW }), 'invalid_request', 400)
  await expectSw(searchWorkspace(f.stateRoot, 'alpha', { author: 'a'.repeat(SHARED_LIMITS.maxAuthorChars + 1) }, { now: NOW }), 'limit_exceeded', 400)
  // Statistics reflect stored counts and file bytes.
  const stats = await getSharedWorkspaceStats(f.stateRoot, 'alpha', {})
  assert.equal(stats.schema, 'agent-teams-workspace-stats')
  assert.equal(stats.teamId, 'alpha')
  assert.equal(stats.lifecycleState, 'live')
  assert.equal(stats.readOnly, false)
  assert.equal(stats.workspaceAvailable, true)
  assert.deepEqual(stats.counts, { notes: 4, decisions: 2, artifacts: 0 })
  assert.equal(stats.workspaceRevision, 6)
  assert.equal(stats.artifactsRevision, 0)
  assert.ok(stats.bytes.workspaceJson > 0)
  assert.equal(stats.bytes.artifactsJson, 0)
  assert.equal(stats.bytes.blobs, 0)
  assert.equal(stats.bytes.total, stats.bytes.workspaceJson)
  assert.equal(stats.limits.maxNotesPerTeam, SHARED_LIMITS.maxNotesPerTeam)
  assert.equal(stats.limits.maxArtifactBinaryBytes, SHARED_LIMITS.maxArtifactBinaryBytes)
  assert.equal(stats.limits.maxWorkspaceTotalBytes, SHARED_LIMITS.maxWorkspaceTotalBytes)
  // On-disk layout matches the documented paths and stays inside the team directory.
  const teamDir = join(f.stateRoot, 'alpha')
  assert.ok(existsSync(join(teamDir, 'workspace', 'workspace.json')))
  const stored = JSON.parse(readFileSync(join(teamDir, 'workspace', 'workspace.json'), 'utf8'))
  assert.equal(stored.version, 1)
  assert.equal(stored.notes.length, 4)
  assert.equal(stored.decisions.length, 2)
  assert.equal(Buffer.byteLength(JSON.stringify(stored), 'utf8'), stats.bytes.workspaceJson)
  assert.equal(existsSync(join(teamDir, 'workspace', 'artifacts.json')), false)
})

/* -------------------------------------------------------------------------- */
/* Artifacts: text, JSON, commits, dedupe, blobs and listing                    */
/* -------------------------------------------------------------------------- */

test('artifacts: text reports are redacted, digested, deduplicated and listed with safe download metadata', async (t) => {
  const f = fixture(t, 'artifacts')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const secret = 'topsecrettoken123456'
  const rawReport = '# Incident report\nUse token=' + secret + ' when rotating\n'
  const storedReport = redactWorkspaceText(rawReport).text
  assert.equal(storedReport.includes(secret), false)
  assert.match(storedReport, /\[REDACTED\]/)
  const a1 = await addArtifact(f.stateRoot, 'alpha', { title: 'Incident report', kind: 'report', content: rawReport, fileName: 'incident.md', description: 'Postmortem', author: 'alice', taskId: 't1', member: 'alice' }, { now: NOW + 100 })
  assert.equal(a1.teamId, 'alpha')
  assert.equal(a1.lifecycleState, 'live')
  assert.equal(a1.readOnly, false)
  assert.equal(a1.artifactsRevision, 1)
  assert.equal(a1.duplicate, false)
  const r1 = a1.artifact
  assert.ok(SHARED_ARTIFACT_ID_PATTERN.test(r1.id))
  assert.equal(r1.kind, 'report')
  assert.equal(r1.title, 'Incident report')
  assert.equal(r1.description, 'Postmortem')
  assert.equal(r1.mediaType, 'text/markdown')
  assert.equal(r1.fileName, 'incident.md')
  assert.equal(r1.author, 'alice')
  assert.equal(r1.taskId, 't1')
  assert.equal(r1.member, 'alice')
  assert.equal(r1.createdAt, NOW + 100)
  assert.equal(r1.redacted, true)
  assert.ok(r1.redactions >= 1)
  assert.equal(r1.hasBlob, true)
  assert.equal(r1.size, Buffer.byteLength(storedReport, 'utf8'))
  assert.equal(r1.sha256, sha256Hex(Buffer.from(storedReport, 'utf8')))
  const expectedDownload = { fileName: 'incident.md', mediaType: 'text/markdown', size: r1.size, sha256: r1.sha256, disposition: 'attachment', nosniff: true, contentSecurityPolicy: "default-src 'none'; sandbox" }
  assert.deepEqual(r1.download, expectedDownload)
  const workspaceDir = join(f.stateRoot, 'alpha', SHARED_WORKSPACE_DIR)
  const blobPath = join(workspaceDir, SHARED_BLOB_DIR, r1.sha256)
  assert.deepEqual(readFileSync(blobPath), Buffer.from(storedReport, 'utf8'))
  const registry = JSON.parse(readFileSync(join(workspaceDir, SHARED_ARTIFACTS_FILE), 'utf8'))
  assert.equal(registry.version, 1)
  assert.equal(registry.revision, 1)
  assert.equal(registry.artifacts.length, 1)
  assert.equal(registry.artifacts[0].id, r1.id)
  const view = await getArtifact(f.stateRoot, 'alpha', r1.id, {})
  assert.equal(view.id, r1.id)
  assert.equal(view.preview.type, 'text')
  assert.equal(view.preview.mediaType, 'text/markdown')
  assert.equal(view.preview.text, storedReport)
  assert.equal(view.preview.truncated, false)
  assert.equal(view.preview.totalChars, Array.from(storedReport).length)
  assert.deepEqual(view.download, expectedDownload)
  const content = await readArtifactContent(f.stateRoot, 'alpha', r1.id, {})
  assert.deepEqual(content.bytes, Buffer.from(storedReport, 'utf8'))
  assert.equal(content.fileName, 'incident.md')
  assert.equal(content.mediaType, 'text/markdown')
  assert.equal(content.artifact.id, r1.id)
  assert.deepEqual(content.download, expectedDownload)
  const preview = await getArtifactPreview(f.stateRoot, 'alpha', r1.id, {})
  assert.equal(preview.teamId, 'alpha')
  assert.equal(preview.lifecycleState, 'live')
  assert.equal(preview.readOnly, false)
  assert.deepEqual(preview.artifact, r1)
  assert.equal(preview.preview.type, 'text')
  // The same content under the same title/task/member is deduplicated and does not bump the revision.
  const dup = await addArtifact(f.stateRoot, 'alpha', { title: 'Incident report', kind: 'report', content: rawReport, fileName: 'incident.md', description: 'Postmortem', author: 'alice', taskId: 't1', member: 'alice' }, { now: NOW + 150 })
  assert.equal(dup.duplicate, true)
  assert.equal(dup.artifact.id, r1.id)
  assert.equal(dup.artifact.createdAt, NOW + 100)
  assert.equal(dup.artifactsRevision, 1)
  // Different title (or different kind) creates a new artifact while reusing the same content-addressed blob.
  const a3 = await addArtifact(f.stateRoot, 'alpha', { title: 'Second report', kind: 'report', content: rawReport, author: 'alice' }, { now: NOW + 101 })
  assert.equal(a3.duplicate, false)
  assert.notEqual(a3.artifact.id, r1.id)
  assert.equal(a3.artifact.sha256, r1.sha256)
  assert.equal(a3.artifactsRevision, 2)
  assert.equal(existsSync(join(workspaceDir, SHARED_BLOB_DIR, a3.artifact.sha256)), true)
  // Default media types and file names per kind.
  const a4res = await addArtifact(f.stateRoot, 'alpha', { title: 'Runbook', kind: 'doc', content: 'step 1' }, { now: NOW + 102 })
  const a4 = a4res.artifact
  assert.equal(a4.mediaType, 'text/markdown')
  assert.equal(a4.size, 6)
  assert.equal(a4.sha256, sha256Hex(Buffer.from('step 1', 'utf8')))
  assert.match(a4.fileName, /^doc-[a-f0-9]{12}\.md$/)
  assert.equal(a4.author, 'owner')
  assert.equal(a4.description, undefined)
  assert.equal(a4.hasBlob, true)
  const diffText = '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n'
  const a5 = (await addArtifact(f.stateRoot, 'alpha', { title: 'Patch', kind: 'diff', content: diffText }, { now: NOW + 103 })).artifact
  assert.equal(a5.mediaType, 'text/x-diff')
  assert.match(a5.fileName, /^diff-[a-f0-9]{12}\.diff$/)
  assert.equal(a5.size, Buffer.byteLength(diffText, 'utf8'))
  const csvText = 'name,value\nalpha,1\n'
  const a6 = (await addArtifact(f.stateRoot, 'alpha', { title: 'Metrics', kind: 'report', mediaType: 'text/csv', content: csvText, author: 'bob' }, { now: NOW + 104 })).artifact
  assert.equal(a6.mediaType, 'text/csv')
  assert.match(a6.fileName, /^report-[a-f0-9]{12}\.csv$/)
  assert.equal(a6.author, 'bob')
  const jsonText = '{"ok":true,"count":2}'
  const a7 = (await addArtifact(f.stateRoot, 'alpha', { title: 'Config', kind: 'report', mediaType: 'application/json', content: jsonText }, { now: NOW + 105 })).artifact
  assert.equal(a7.mediaType, 'application/json')
  assert.match(a7.fileName, /^report-[a-f0-9]{12}\.json$/)
  const plain = (await addArtifact(f.stateRoot, 'alpha', { title: 'Plain', kind: 'report', mediaType: 'TEXT/PLAIN', content: 'plain words' }, { now: NOW + 106 })).artifact
  assert.equal(plain.mediaType, 'text/plain')
  assert.match(plain.fileName, /^report-[a-f0-9]{12}\.txt$/)
  // Validation of text artifacts.
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Bad json', kind: 'report', mediaType: 'application/json', content: '{broken' }, { now: NOW + 110 }), 'invalid_content', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'SVG', kind: 'report', mediaType: 'image/svg+xml', content: '<svg/>' }, { now: NOW + 110 }), 'unsupported_media_type', 415)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'HTML', kind: 'doc', mediaType: 'text/html', content: '<html></html>' }, { now: NOW + 110 }), 'unsupported_media_type', 415)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Escape', kind: 'report', content: 'x', fileName: '../evil.md' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Slash', kind: 'report', content: 'x', fileName: 'dir/file.md' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Backslash', kind: 'report', content: 'x', fileName: 'dir\\file.md' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Control', kind: 'report', content: 'bad\u0000byte' }, { now: NOW + 110 }), 'invalid_content', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Empty', kind: 'report', content: '   ' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Both', kind: 'report', content: 'x', contentBase64: Buffer.from('x').toString('base64') }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Missing', kind: 'report' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Bad kind', kind: 'binary', content: 'x' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Missing member', kind: 'report', content: 'x', member: 'nobody' }, { now: NOW + 110 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Missing task', kind: 'report', content: 'x', taskId: 'ghost-task' }, { now: NOW + 110 }), 'invalid_request', 400)
  // Commit artifact: metadata-only descriptor, credential redaction, no blob, digest check on read.
  const commitResult = await addArtifact(f.stateRoot, 'alpha', { title: 'Commit abc', kind: 'commit', description: 'Commit artifact', author: 'bob', commit: { sha: 'abcdef1234567', repo: 'https://user:pass@github.com/org/repo.git', message: 'Fix bug\n\nRotate token=commitsecret123456\n' } }, { now: NOW + 107 })
  const a8 = commitResult.artifact
  assert.equal(a8.kind, 'commit')
  assert.equal(a8.mediaType, 'application/vnd.agent-teams.commit+json')
  assert.equal(a8.hasBlob, false)
  assert.equal(a8.redacted, true)
  assert.ok(a8.redactions >= 2)
  assert.equal(a8.commit.sha, 'abcdef1234567')
  assert.equal(a8.commit.repo.includes('user:pass'), false)
  assert.equal(a8.commit.message.includes('commitsecret123456'), false)
  assert.match(a8.commit.message, /\[REDACTED\]/)
  const descriptor = 'commit abcdef1234567\nrepo: ' + a8.commit.repo + '\n\n' + a8.commit.message + '\n'
  assert.equal(a8.size, Buffer.byteLength(descriptor, 'utf8'))
  assert.equal(a8.sha256, sha256Hex(Buffer.from(descriptor, 'utf8')))
  assert.match(a8.fileName, /^commit-[a-f0-9]{12}\.json$/)
  assert.equal(existsSync(join(workspaceDir, SHARED_BLOB_DIR, a8.sha256)), false)
  const commitContent = await readArtifactContent(f.stateRoot, 'alpha', a8.id, {})
  assert.equal(commitContent.bytes.toString('utf8'), descriptor)
  assert.equal(commitContent.mediaType, 'application/vnd.agent-teams.commit+json')
  assert.equal(commitContent.download.sha256, a8.sha256)
  const commitPreview = await getArtifactPreview(f.stateRoot, 'alpha', a8.id, {})
  assert.equal(commitPreview.preview.type, 'text')
  assert.equal(commitPreview.preview.text, descriptor)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Bad commit', kind: 'commit', content: 'x', commit: { sha: 'abcdef1234567' } }, { now: NOW + 111 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'No commit', kind: 'commit' }, { now: NOW + 111 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Upper sha', kind: 'commit', commit: { sha: 'ABCDEF1234567' } }, { now: NOW + 111 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Short sha', kind: 'commit', commit: { sha: 'abcdef' } }, { now: NOW + 111 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Extra commit', kind: 'commit', contentBase64: 'eA==', commit: { sha: 'abcdef1234567' } }, { now: NOW + 111 }), 'invalid_request', 400)
  // Listing: sorted createdAt desc, filters and pagination.
  const all = await listArtifacts(f.stateRoot, 'alpha', {}, {})
  assert.equal(all.schema, 'agent-teams-artifact-list')
  assert.equal(all.version, 1)
  assert.equal(all.teamId, 'alpha')
  assert.equal(all.lifecycleState, 'live')
  assert.equal(all.readOnly, false)
  assert.equal(all.total, 8)
  assert.equal(all.limit, 50)
  assert.equal(all.offset, 0)
  assert.deepEqual(all.query, {})
  assert.deepEqual(all.items.map(item => item.id), [a8.id, plain.id, a7.id, a6.id, a5.id, a4.id, a3.artifact.id, r1.id])
  for (const item of all.items) assert.equal(typeof item.download, 'object')
  const reports = await listArtifacts(f.stateRoot, 'alpha', { kind: 'report' }, {})
  assert.deepEqual(reports.query, { kind: 'report' })
  assert.equal(reports.total, 5)
  assert.deepEqual(reports.items.map(item => item.id), [plain.id, a7.id, a6.id, a3.artifact.id, r1.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { kind: 'commit' }, {})).items.map(item => item.id), [a8.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { kind: 'doc' }, {})).items.map(item => item.id), [a4.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { kind: 'diff' }, {})).items.map(item => item.id), [a5.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { member: 'alice' }, {})).items.map(item => item.id), [r1.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { taskId: 't1' }, {})).items.map(item => item.id), [r1.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { q: 'runbook' }, {})).items.map(item => item.id), [a4.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { q: 'postmortem' }, {})).items.map(item => item.id), [r1.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { q: 'abcdef1234567' }, {})).items.map(item => item.id), [a8.id])
  assert.deepEqual((await listArtifacts(f.stateRoot, 'alpha', { q: 'incident report' }, {})).items.map(item => item.id), [r1.id])
  assert.equal((await listArtifacts(f.stateRoot, 'alpha', { q: 'runbook patch' }, {})).total, 0)
  const page = await listArtifacts(f.stateRoot, 'alpha', { limit: 2, offset: 1 }, {})
  assert.equal(page.total, 8)
  assert.equal(page.limit, 2)
  assert.equal(page.offset, 1)
  assert.deepEqual(page.items.map(item => item.id), [plain.id, a7.id])
  assert.deepEqual(page.query, {})
  assert.equal((await listArtifacts(f.stateRoot, 'alpha', { limit: 2, offset: 8 }, {})).items.length, 0)
  await expectSw(listArtifacts(f.stateRoot, 'alpha', { limit: 0 }, {}), 'invalid_request', 400)
  await expectSw(listArtifacts(f.stateRoot, 'alpha', { limit: 101 }, {}), 'invalid_request', 400)
  await expectSw(listArtifacts(f.stateRoot, 'alpha', { offset: -1 }, {}), 'invalid_request', 400)
  await expectSw(listArtifacts(f.stateRoot, 'alpha', { kind: 'bogus' }, {}), 'invalid_request', 400)
  await expectSw(listArtifacts(f.stateRoot, 'alpha', { q: 'x'.repeat(SHARED_LIMITS.maxSearchQueryChars + 1) }, {}), 'limit_exceeded', 400)
  await expectSw(getArtifact(f.stateRoot, 'alpha', 'a_000000000000', {}), 'not_found', 404)
  await expectSw(getArtifact(f.stateRoot, 'alpha', 'nope', {}), 'invalid_request', 400)
  await expectSw(getArtifactPreview(f.stateRoot, 'alpha', 'a_000000000000', {}), 'not_found', 404)
  await expectSw(readArtifactContent(f.stateRoot, 'alpha', 'a_000000000000', {}), 'not_found', 404)
  // Statistics reflect registry bytes and unique blob bytes.
  const stats = await getSharedWorkspaceStats(f.stateRoot, 'alpha', {})
  assert.deepEqual(stats.counts, { notes: 0, decisions: 0, artifacts: 8 })
  assert.equal(stats.artifactsRevision, 8)
  assert.equal(stats.workspaceRevision, 0)
  assert.equal(stats.bytes.workspaceJson, 0)
  assert.equal(stats.bytes.artifactsJson, statSync(join(workspaceDir, SHARED_ARTIFACTS_FILE)).size)
  const blobOwners = new Map()
  for (const item of [r1, a3.artifact, a4, a5, a6, a7, plain, a8]) if (item.hasBlob) blobOwners.set(item.sha256, item.size)
  const expectedBlobBytes = [...blobOwners.values()].reduce((sum, size) => sum + size, 0)
  assert.equal(stats.bytes.blobs, expectedBlobBytes)
  assert.equal(stats.bytes.total, stats.bytes.artifactsJson + expectedBlobBytes)
  assert.deepEqual(readdirSync(join(workspaceDir, SHARED_BLOB_DIR)).sort(), [...blobOwners.keys()].sort())
})

test('artifacts: images and PDFs are magic-checked, binary-safe and previews are bounded', async (t) => {
  const f = fixture(t, 'binary')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-payload')])
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-jpeg-payload')])
  const gif = Buffer.from('GIF87a-fake-gif-payload')
  const webp = Buffer.from('RIFF0000WEBPfake-webp')
  const images = [['png', png, 'image/png', 'png'], ['jpeg', jpeg, 'image/jpeg', 'jpg'], ['gif', gif, 'image/gif', 'gif'], ['webp', webp, 'image/webp', 'webp']]
  let index = 0
  const ids = []
  for (const [label, buffer, mediaType, ext] of images) {
    const at = NOW + 10 + index
    index += 1
    const added = await addArtifact(f.stateRoot, 'alpha', { title: 'Image ' + label, kind: 'image', contentBase64: buffer.toString('base64'), description: 'pixel sample', author: 'alice' }, { now: at })
    const record = added.artifact
    ids.push(record.id)
    assert.equal(record.kind, 'image')
    assert.equal(record.mediaType, mediaType)
    assert.equal(record.size, buffer.length)
    assert.equal(record.sha256, sha256Hex(buffer))
    assert.equal(record.hasBlob, true)
    assert.equal(record.fileName, 'image-' + record.sha256.slice(0, 12) + '.' + ext)
    const view = await getArtifact(f.stateRoot, 'alpha', record.id, {})
    assert.equal(view.preview.type, 'image')
    assert.equal(view.preview.mediaType, mediaType)
    assert.equal(view.preview.dataUrl, 'data:' + mediaType + ';base64,' + buffer.toString('base64'))
    assert.equal(view.preview.truncated, false)
    assert.equal(view.preview.bytes, buffer.length)
    assert.equal(view.download.contentSecurityPolicy, "default-src 'none'; sandbox")
    const content = await readArtifactContent(f.stateRoot, 'alpha', record.id, {})
    assert.equal(Buffer.isBuffer(content.bytes), true)
    assert.equal(content.bytes.equals(buffer), true)
    assert.equal(content.mediaType, mediaType)
  }
  // Explicit matching media type is accepted; a mismatch between bytes and declared type is rejected.
  const explicit = await addArtifact(f.stateRoot, 'alpha', { title: 'Explicit png', kind: 'image', mediaType: 'IMAGE/PNG', contentBase64: png.toString('base64') }, { now: NOW + 20 })
  assert.equal(explicit.artifact.mediaType, 'image/png')
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Mismatch', kind: 'image', mediaType: 'image/jpeg', contentBase64: png.toString('base64') }, { now: NOW + 21 }), 'invalid_content', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'SVG bytes', kind: 'image', contentBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64') }, { now: NOW + 21 }), 'invalid_content', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'SVG type', kind: 'image', mediaType: 'image/svg+xml', contentBase64: Buffer.from('<svg/>').toString('base64') }, { now: NOW + 21 }), 'unsupported_media_type', 415)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Text image', kind: 'image', content: 'not base64' }, { now: NOW + 21 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Bad base64', kind: 'image', contentBase64: 'not base64!!' }, { now: NOW + 21 }), 'invalid_content', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Empty base64', kind: 'image', contentBase64: '' }, { now: NOW + 21 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Whitespace base64', kind: 'image', contentBase64: 'iVBORw0K GAAA' }, { now: NOW + 21 }), 'invalid_content', 400)
  // Images larger than the inline preview bound are omitted from preview but remain downloadable in full.
  const largePng = Buffer.concat([png, Buffer.alloc(SHARED_LIMITS.maxImagePreviewBytes, 7)])
  assert.ok(largePng.length > SHARED_LIMITS.maxImagePreviewBytes)
  const large = await addArtifact(f.stateRoot, 'alpha', { title: 'Large image', kind: 'image', contentBase64: largePng.toString('base64') }, { now: NOW + 30 })
  const largePreview = await getArtifactPreview(f.stateRoot, 'alpha', large.artifact.id, {})
  assert.equal(largePreview.preview.type, 'image')
  assert.equal(largePreview.preview.omitted, true)
  assert.equal(largePreview.preview.dataUrl, undefined)
  assert.equal(largePreview.preview.bytes, largePng.length)
  assert.match(largePreview.preview.reason, new RegExp(String(SHARED_LIMITS.maxImagePreviewBytes)))
  assert.equal(largePreview.artifact.size, largePng.length)
  const largeContent = await readArtifactContent(f.stateRoot, 'alpha', large.artifact.id, {})
  assert.equal(largeContent.bytes.equals(largePng), true)
  // PDF artifacts require base64 bytes with the %PDF- signature and never render inline.
  const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'latin1')
  const pdfAdded = await addArtifact(f.stateRoot, 'alpha', { title: 'Specification', kind: 'doc', mediaType: 'application/pdf', contentBase64: pdf.toString('base64'), author: 'bob' }, { now: NOW + 40 })
  const pdfRecord = pdfAdded.artifact
  assert.equal(pdfRecord.mediaType, 'application/pdf')
  assert.equal(pdfRecord.size, pdf.length)
  assert.equal(pdfRecord.sha256, sha256Hex(pdf))
  assert.match(pdfRecord.fileName, /^doc-[a-f0-9]{12}\.pdf$/)
  assert.equal(pdfRecord.redacted, false)
  const pdfPreview = await getArtifactPreview(f.stateRoot, 'alpha', pdfRecord.id, {})
  assert.equal(pdfPreview.preview.type, 'none')
  assert.equal(pdfPreview.preview.mediaType, 'application/pdf')
  assert.equal(pdfPreview.preview.bytes, pdf.length)
  assert.match(pdfPreview.preview.reason, /application\/pdf/)
  const pdfContent = await readArtifactContent(f.stateRoot, 'alpha', pdfRecord.id, {})
  assert.equal(pdfContent.bytes.equals(pdf), true)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Fake pdf', kind: 'doc', mediaType: 'application/pdf', contentBase64: Buffer.from('not a pdf').toString('base64') }, { now: NOW + 41 }), 'invalid_content', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Text pdf', kind: 'doc', mediaType: 'application/pdf', content: '%PDF-1.7' }, { now: NOW + 41 }), 'invalid_request', 400)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Bad pdf base64', kind: 'doc', mediaType: 'application/pdf', contentBase64: '***' }, { now: NOW + 41 }), 'invalid_content', 400)
  const oversized = Buffer.alloc(SHARED_LIMITS.maxArtifactBinaryBytes + 1, 0x41)
  oversized.write('%PDF-', 0, 'latin1')
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Too big pdf', kind: 'doc', mediaType: 'application/pdf', contentBase64: oversized.toString('base64') }, { now: NOW + 42 }), 'storage_limit', 413)
  // Text previews are bounded to maxArtifactPreviewChars, and oversized text is refused.
  const longText = 'A'.repeat(SHARED_LIMITS.maxArtifactPreviewChars + 500)
  const longAdded = await addArtifact(f.stateRoot, 'alpha', { title: 'Long text', kind: 'report', content: longText }, { now: NOW + 50 })
  const longPreview = await getArtifactPreview(f.stateRoot, 'alpha', longAdded.artifact.id, {})
  assert.equal(longPreview.preview.type, 'text')
  assert.equal(longPreview.preview.truncated, true)
  assert.equal(longPreview.preview.text.length, SHARED_LIMITS.maxArtifactPreviewChars)
  assert.equal(longPreview.preview.totalChars, longText.length)
  assert.equal(longPreview.artifact.size, longText.length)
  const longDownload = await readArtifactContent(f.stateRoot, 'alpha', longAdded.artifact.id, {})
  assert.equal(longDownload.bytes.toString('utf8'), longText)
  await expectSw(addArtifact(f.stateRoot, 'alpha', { title: 'Too big text', kind: 'report', content: 'x'.repeat(SHARED_LIMITS.maxArtifactTextBytes + 1) }, { now: NOW + 51 }), 'storage_limit', 413)
  const stats = await getSharedWorkspaceStats(f.stateRoot, 'alpha', {})
  // 4 small images + 1 explicit png + 1 large image + 1 pdf + 1 long text.
  assert.equal(stats.counts.artifacts, 8)
  assert.equal(stats.artifactsRevision, 8)
  assert.ok(stats.bytes.blobs > largePng.length)
  assert.ok(stats.bytes.total <= SHARED_LIMITS.maxWorkspaceTotalBytes)
})

/* -------------------------------------------------------------------------- */
/* Caps, storage budget and fail-closed integrity                              */
/* -------------------------------------------------------------------------- */

test('workspace caps: notes, decisions and artifacts are bounded per team', async (t) => {
  const f = fixture(t, 'caps')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  await addTeam(f.stateRoot, 'beta', { name: 'Beta' })
  await addTeam(f.stateRoot, 'gamma', { name: 'Gamma' })
  for (let i = 0; i < SHARED_LIMITS.maxNotesPerTeam; i += 1) {
    const added = await addNote(f.stateRoot, 'alpha', { title: 'Note ' + i, body: 'Body ' + i, author: 'alice' }, { now: NOW + i })
    assert.equal(added.note.revision, 1)
    assert.equal(added.workspaceRevision, i + 1)
  }
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'Overflow', body: 'x' }, { now: NOW + 300 }), 'limit_exceeded', 400)
  const alphaStats = await getSharedWorkspaceStats(f.stateRoot, 'alpha', {})
  assert.equal(alphaStats.counts.notes, SHARED_LIMITS.maxNotesPerTeam)
  assert.equal(alphaStats.counts.decisions, 0)
  assert.equal(alphaStats.workspaceRevision, SHARED_LIMITS.maxNotesPerTeam)
  // Edits remain possible at the cap; only adding new notes is refused.
  const firstNote = (await searchWorkspace(f.stateRoot, 'alpha', { q: 'Note 0', limit: 1 }, {})).items[0]
  const editedAtCap = await editNote(f.stateRoot, 'alpha', firstNote.id, { expectedRevision: 1, title: 'Note zero edited' }, { now: NOW + 350, actor: 'bob' })
  assert.equal(editedAtCap.note.revision, 2)
  assert.equal(editedAtCap.workspaceRevision, SHARED_LIMITS.maxNotesPerTeam + 1)
  for (let i = 0; i < SHARED_LIMITS.maxDecisionsPerTeam; i += 1) {
    const added = await addDecision(f.stateRoot, 'beta', { title: 'Decision ' + i, body: 'Rationale ' + i, status: i === 0 ? 'accepted' : 'proposed', author: 'alice' }, { now: NOW + i })
    assert.equal(added.decision.revision, 1)
    assert.equal(added.workspaceRevision, i + 1)
  }
  await expectSw(addDecision(f.stateRoot, 'beta', { title: 'Overflow', body: 'x' }, { now: NOW + 300 }), 'limit_exceeded', 400)
  assert.equal((await getSharedWorkspaceStats(f.stateRoot, 'beta', {})).counts.decisions, SHARED_LIMITS.maxDecisionsPerTeam)
  assert.equal((await searchWorkspace(f.stateRoot, 'beta', { status: 'proposed', limit: 1 }, {})).total, SHARED_LIMITS.maxDecisionsPerTeam - 1)
  for (let i = 0; i < SHARED_LIMITS.maxArtifactsPerTeam; i += 1) {
    const added = await addArtifact(f.stateRoot, 'gamma', { title: 'Commit ' + i, kind: 'commit', commit: { sha: i.toString(16).padStart(7, '0'), message: 'message ' + i } }, { now: NOW + i })
    assert.equal(added.duplicate, false)
    assert.equal(added.artifactsRevision, i + 1)
  }
  await expectSw(addArtifact(f.stateRoot, 'gamma', { title: 'Overflow', kind: 'commit', commit: { sha: 'ffffff0', message: 'one too many' } }, { now: NOW + 300 }), 'limit_exceeded', 400)
  const gammaStats = await getSharedWorkspaceStats(f.stateRoot, 'gamma', {})
  assert.equal(gammaStats.counts.artifacts, SHARED_LIMITS.maxArtifactsPerTeam)
  assert.equal(gammaStats.bytes.blobs, 0)
  assert.equal(gammaStats.bytes.workspaceJson, 0)
  assert.ok(gammaStats.bytes.artifactsJson > 0 && gammaStats.bytes.artifactsJson <= SHARED_LIMITS.maxArtifactsJsonBytes)
  assert.equal((await listArtifacts(f.stateRoot, 'gamma', { limit: 100 }, {})).total, SHARED_LIMITS.maxArtifactsPerTeam)
})

test('workspace caps: oversized workspace index and total blob budget fail closed without partial writes', async (t) => {
  const f = fixture(t, 'budget')
  await addTeam(f.stateRoot, 'indexcap', { name: 'Index cap' })
  let accepted = 0
  let indexError
  for (let i = 0; i < 120; i += 1) {
    try {
      await addNote(f.stateRoot, 'indexcap', { title: 'Big ' + i, body: '\u{1F600}'.repeat(SHARED_LIMITS.maxNoteBodyChars) }, { now: NOW + i })
      accepted += 1
    } catch (error) {
      indexError = error
      break
    }
  }
  assert.ok(indexError instanceof SharedWorkspaceError, 'expected the index cap to trip, accepted ' + accepted)
  assert.equal(indexError.code, 'storage_limit')
  assert.equal(indexError.status, 413)
  assert.ok(accepted > 0 && accepted < 120, 'accepted ' + accepted)
  const indexPath = join(f.stateRoot, 'indexcap', SHARED_WORKSPACE_DIR, SHARED_WORKSPACE_FILE)
  const rawIndex = readFileSync(indexPath, 'utf8')
  assert.ok(Buffer.byteLength(rawIndex, 'utf8') <= SHARED_LIMITS.maxWorkspaceJsonBytes)
  const parsedIndex = JSON.parse(rawIndex)
  assert.equal(parsedIndex.notes.length, accepted)
  assert.equal(parsedIndex.revision, accepted)
  const indexStats = await getSharedWorkspaceStats(f.stateRoot, 'indexcap', {})
  assert.equal(indexStats.counts.notes, accepted)
  assert.equal(indexStats.workspaceRevision, accepted)
  assert.equal(indexStats.bytes.workspaceJson, statSync(indexPath).size)
  assert.ok(indexStats.bytes.workspaceJson > SHARED_LIMITS.maxWorkspaceJsonBytes - 70000)
  const afterFailure = await searchWorkspace(f.stateRoot, 'indexcap', { limit: 1 }, {})
  assert.equal(afterFailure.total, accepted)
  // Blob budget: sixteen 1 MiB images would exceed the 16 MiB total workspace budget.
  await addTeam(f.stateRoot, 'budget', { name: 'Blob budget' })
  const MAX_BIN = SHARED_LIMITS.maxArtifactBinaryBytes
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const buffers = []
  for (let i = 0; i < 15; i += 1) {
    const buf = Buffer.alloc(MAX_BIN, 0x41)
    pngMagic.copy(buf, 0)
    buf[MAX_BIN - 1] = i
    buffers.push(buf)
    const added = await addArtifact(f.stateRoot, 'budget', { title: 'Blob ' + i, kind: 'image', contentBase64: buf.toString('base64') }, { now: NOW + i })
    assert.equal(added.duplicate, false)
    assert.equal(added.artifact.size, MAX_BIN)
    assert.equal(added.artifactsRevision, i + 1)
  }
  let budgetError
  try {
    const sixteenth = Buffer.alloc(MAX_BIN, 0x42)
    pngMagic.copy(sixteenth, 0)
    await addArtifact(f.stateRoot, 'budget', { title: 'Blob 15', kind: 'image', contentBase64: sixteenth.toString('base64') }, { now: NOW + 100 })
  } catch (error) { budgetError = error }
  assert.ok(budgetError instanceof SharedWorkspaceError, 'expected the blob budget to trip')
  assert.equal(budgetError.code, 'storage_limit')
  assert.equal(budgetError.status, 413)
  const budgetDir = join(f.stateRoot, 'budget', SHARED_WORKSPACE_DIR)
  const registry = JSON.parse(readFileSync(join(budgetDir, SHARED_ARTIFACTS_FILE), 'utf8'))
  assert.equal(registry.revision, 15)
  assert.equal(registry.artifacts.length, 15)
  assert.equal(registry.artifacts.some(record => record.title === 'Blob 15'), false)
  const budgetStats = await getSharedWorkspaceStats(f.stateRoot, 'budget', {})
  assert.deepEqual(budgetStats.counts, { notes: 0, decisions: 0, artifacts: 15 })
  assert.equal(budgetStats.artifactsRevision, 15)
  assert.equal(budgetStats.bytes.blobs, 15 * MAX_BIN)
  assert.equal(budgetStats.bytes.total, budgetStats.bytes.blobs + budgetStats.bytes.artifactsJson)
  assert.ok(budgetStats.bytes.total <= SHARED_LIMITS.maxWorkspaceTotalBytes)
  assert.equal(readdirSync(join(budgetDir, SHARED_BLOB_DIR)).length, 15)
  const firstPath = join(budgetDir, SHARED_BLOB_DIR, registry.artifacts[0].sha256)
  assert.equal(readFileSync(firstPath).equals(buffers[0]), true)
  const firstContent = await readArtifactContent(f.stateRoot, 'budget', registry.artifacts[0].id, {})
  assert.equal(firstContent.bytes.equals(buffers[0]), true)
})

test('workspace store: tampered or missing blobs, corrupt indexes and symlinked storage fail closed', async (t) => {
  const f = fixture(t, 'corrupt')
  // 1. Same-length blob tampering and missing blobs are detected by digest verification.
  await addTeam(f.stateRoot, 'tamper', { name: 'Tamper' })
  const tampered = await addArtifact(f.stateRoot, 'tamper', { title: 'Integrity report', kind: 'report', content: 'sensitive integrity payload' }, { now: NOW })
  const tamperBlob = join(f.stateRoot, 'tamper', SHARED_WORKSPACE_DIR, SHARED_BLOB_DIR, tampered.artifact.sha256)
  const tamperOriginal = readFileSync(tamperBlob)
  assert.equal(tamperOriginal.equals(Buffer.from('sensitive integrity payload')), true)
  writeFileSync(tamperBlob, Buffer.alloc(tamperOriginal.length, 0x58))
  await expectSw(readArtifactContent(f.stateRoot, 'tamper', tampered.artifact.id, {}), 'corrupt_store', 500)
  await expectSw(getArtifactPreview(f.stateRoot, 'tamper', tampered.artifact.id, {}), 'corrupt_store', 500)
  await expectSw(getArtifact(f.stateRoot, 'tamper', tampered.artifact.id, {}), 'corrupt_store', 500)
  // Tampering through the deduplicated path is also caught before a new artifact is registered.
  await expectSw(addArtifact(f.stateRoot, 'tamper', { title: 'Another report', kind: 'report', content: 'sensitive integrity payload' }, { now: NOW + 1 }), 'corrupt_store', 500)
  await addTeam(f.stateRoot, 'missing', { name: 'Missing' })
  const missing = await addArtifact(f.stateRoot, 'missing', { title: 'Missing blob', kind: 'report', content: 'will be deleted' }, { now: NOW })
  unlinkSync(join(f.stateRoot, 'missing', SHARED_WORKSPACE_DIR, SHARED_BLOB_DIR, missing.artifact.sha256))
  await expectSw(readArtifactContent(f.stateRoot, 'missing', missing.artifact.id, {}), 'corrupt_store', 500)
  await expectSw(getArtifactPreview(f.stateRoot, 'missing', missing.artifact.id, {}), 'corrupt_store', 500)
  // 2. Commit artifacts are digest-checked from their metadata on preview and read.
  await addTeam(f.stateRoot, 'commit', { name: 'Commit' })
  const commit = await addArtifact(f.stateRoot, 'commit', { title: 'Commit artifact', kind: 'commit', commit: { sha: 'abcdef1234567', message: 'original commit message' } }, { now: NOW })
  assert.equal((await getArtifact(f.stateRoot, 'commit', commit.artifact.id, {})).preview.type, 'text')
  const commitRegistryPath = join(f.stateRoot, 'commit', SHARED_WORKSPACE_DIR, SHARED_ARTIFACTS_FILE)
  const commitRegistry = JSON.parse(readFileSync(commitRegistryPath, 'utf8'))
  commitRegistry.artifacts[0].commit.message = 'tampered commit message'
  writeFileSync(commitRegistryPath, JSON.stringify(commitRegistry))
  await expectSw(getArtifactPreview(f.stateRoot, 'commit', commit.artifact.id, {}), 'corrupt_store', 500)
  await expectSw(getArtifact(f.stateRoot, 'commit', commit.artifact.id, {}), 'corrupt_store', 500)
  await expectSw(readArtifactContent(f.stateRoot, 'commit', commit.artifact.id, {}), 'corrupt_store', 500)
  // 3. Corrupt or unsupported workspace / artifact indexes fail closed on read and write paths.
  await addTeam(f.stateRoot, 'badworkspace', { name: 'Bad workspace' })
  await addNote(f.stateRoot, 'badworkspace', { title: 'Will be corrupted', body: 'x' }, { now: NOW })
  const badWorkspacePath = join(f.stateRoot, 'badworkspace', SHARED_WORKSPACE_DIR, SHARED_WORKSPACE_FILE)
  writeFileSync(badWorkspacePath, '{"version":1,"notes":[')
  await expectSw(searchWorkspace(f.stateRoot, 'badworkspace', {}, { now: NOW }), 'corrupt_store', 500)
  await expectSw(addNote(f.stateRoot, 'badworkspace', { title: 'More', body: 'x' }, { now: NOW }), 'corrupt_store', 500)
  await expectSw(buildHandoffSummary(f.stateRoot, 'badworkspace', { now: NOW }), 'corrupt_store', 500)
  await expectSw(buildReplay(f.stateRoot, 'badworkspace', { now: NOW }), 'corrupt_store', 500)
  await addTeam(f.stateRoot, 'badversion', { name: 'Bad version' })
  mkdirSync(join(f.stateRoot, 'badversion', SHARED_WORKSPACE_DIR), { recursive: true })
  writeFileSync(join(f.stateRoot, 'badversion', SHARED_WORKSPACE_DIR, SHARED_WORKSPACE_FILE), '{"version":999,"revision":0,"updatedAt":0,"notes":[],"decisions":[]}')
  await expectSw(searchWorkspace(f.stateRoot, 'badversion', {}, {}), 'corrupt_store', 500)
  await addTeam(f.stateRoot, 'badartifacts', { name: 'Bad artifacts' })
  const badArt = await addArtifact(f.stateRoot, 'badartifacts', { title: 'Will be corrupted', kind: 'report', content: 'x' }, { now: NOW })
  const badArtifactsPath = join(f.stateRoot, 'badartifacts', SHARED_WORKSPACE_DIR, SHARED_ARTIFACTS_FILE)
  writeFileSync(badArtifactsPath, 'not json')
  await expectSw(listArtifacts(f.stateRoot, 'badartifacts', {}, {}), 'corrupt_store', 500)
  await expectSw(getArtifact(f.stateRoot, 'badartifacts', badArt.artifact.id, {}), 'corrupt_store', 500)
  await expectSw(addArtifact(f.stateRoot, 'badartifacts', { title: 'Another', kind: 'report', content: 'y' }, { now: NOW }), 'corrupt_store', 500)
  // 4. Symlinked workspace and blob directories are refused for reads and writes.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await addTeam(f.stateRoot, 'symworkspace', { name: 'Symlink workspace' })
  await addNote(f.stateRoot, 'symworkspace', { title: 'Before symlink', body: 'x' }, { now: NOW })
  const symTeam = join(f.stateRoot, 'symworkspace')
  renameSync(join(symTeam, SHARED_WORKSPACE_DIR), join(symTeam, 'workspace-real'))
  symlinkSync(join(symTeam, 'workspace-real'), join(symTeam, SHARED_WORKSPACE_DIR), linkType)
  await expectSw(searchWorkspace(f.stateRoot, 'symworkspace', {}, {}), 'unsafe_path', 400)
  await expectSw(addNote(f.stateRoot, 'symworkspace', { title: 'Through symlink', body: 'x' }, { now: NOW }), 'unsafe_path', 400)
  await expectSw(buildReplay(f.stateRoot, 'symworkspace', { now: NOW }), 'unsafe_path', 400)
  await addTeam(f.stateRoot, 'symblobs', { name: 'Symlink blobs' })
  const symBlobArt = await addArtifact(f.stateRoot, 'symblobs', { title: 'Blob link', kind: 'report', content: 'blob directory link' }, { now: NOW })
  const symBlobDir = join(f.stateRoot, 'symblobs', SHARED_WORKSPACE_DIR, SHARED_BLOB_DIR)
  renameSync(symBlobDir, join(f.stateRoot, 'symblobs', 'blobs-real'))
  symlinkSync(join(f.stateRoot, 'symblobs', 'blobs-real'), symBlobDir, linkType)
  await expectSw(getArtifactPreview(f.stateRoot, 'symblobs', symBlobArt.artifact.id, {}), 'unsafe_path', 400)
  await expectSw(readArtifactContent(f.stateRoot, 'symblobs', symBlobArt.artifact.id, {}), 'unsafe_path', 400)
  await expectSw(addArtifact(f.stateRoot, 'symblobs', { title: 'Through blob link', kind: 'report', content: 'new content here' }, { now: NOW + 1 }), 'unsafe_path', 400)
  // 5. An untouched team never has its workspace directory created by reads.
  await addTeam(f.stateRoot, 'untouched', { name: 'Untouched' })
  const untouched = await searchWorkspace(f.stateRoot, 'untouched', {}, { now: NOW })
  assert.equal(untouched.total, 0)
  const untouchedHandoff = await buildHandoffSummary(f.stateRoot, 'untouched', { now: NOW })
  assert.equal(untouchedHandoff.workspace.available, true)
  assert.equal(untouchedHandoff.workspace.notes, 0)
  assert.equal(untouchedHandoff.workspace.workspaceRevision, 0)
  const untouchedReplay = await buildReplay(f.stateRoot, 'untouched', { now: NOW })
  assert.equal(untouchedReplay.diagnostics.workspace.available, true)
  assert.equal(existsSync(join(f.stateRoot, 'untouched', SHARED_WORKSPACE_DIR)), false)
  assert.equal((await getSharedWorkspaceStats(f.stateRoot, 'untouched', {})).workspaceAvailable, false)
})

/* -------------------------------------------------------------------------- */
/* Handoff summary                                                            */
/* -------------------------------------------------------------------------- */

test('handoff summary reports done, open, ranked risks and deterministic next actions with redacted excerpts', async (t) => {
  const f = fixture(t, 'handoff')
  const tasks = [
    { id: 't1', subject: 'Completed work', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-h-t1', verdict: 'pass', createdAt: NOW - 19 * DAY_MS, updatedAt: NOW - 18 * DAY_MS, output: 'finished output' },
    { id: 't2', subject: 'Draft rollout', status: 'completed', assignee: 'alice', dependencies: ['t1'], attempt: 1, attemptId: 'att-h-t2', verdict: 'needs_revision', findings: [{ id: 'F1', severity: 'medium', problem: 'p', requiredFix: 'f' }], createdAt: NOW - 5000, updatedAt: NOW - 4000, output: 'Initial draft token=handoffsecret12345 done' },
    { id: 't3', subject: 'Blocked follow-up', status: 'pending', dependencies: ['t2', 't4', 't9'], createdAt: NOW - 3900, updatedAt: NOW - 3900 },
    { id: 't4', subject: 'Ready follow-up', status: 'pending', dependencies: ['t1'], assignee: 'bob', createdAt: NOW - 3800, updatedAt: NOW - 3800 },
    { id: 't5', subject: 'Active implementation', status: 'in_progress', assignee: 'bob', dependencies: ['t1'], attempt: 2, attemptId: 'att-h-t5', createdAt: NOW - 3700, updatedAt: NOW - 3600 },
    { id: 't6', subject: 'Claimed check', status: 'claimed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-h-t6', createdAt: NOW - 3500, updatedAt: NOW - 3400 },
    { id: 't7', subject: 'Broken deployment', status: 'failed', assignee: 'bob', dependencies: ['t1'], attempt: 2, attemptId: 'att-h-t7', retryCode: 'RATE_LIMITED', retryCount: 1, retryAfter: NOW + 5000, retryReason: 'Provider rate limit token=retrysecret12345', createdAt: NOW - 3300, updatedAt: NOW - 2000, output: 'stack trace token=outputsecret12345 failed' },
    { id: 't8', subject: 'Abandoned path', status: 'cancelled', dependencies: [], createdAt: NOW - 1900, updatedAt: NOW - 1800, output: 'no longer needed' },
  ]
  const members = [
    { id: 'child-a', name: 'alice', role: 'engineer', joinedAt: NOW - 20 * DAY_MS, status: 'working' },
    { id: 'child-b', name: 'bob', role: 'reviewer', joinedAt: NOW - 20 * DAY_MS, status: 'idle' },
    { id: 'child-c', name: 'carol', role: 'tester', joinedAt: NOW - 20 * DAY_MS, status: 'removed', spawnError: 'removed member error should be ignored token=removedsecret12345' },
    { id: 'child-d', name: 'dave', role: 'engineer', joinedAt: NOW - 20 * DAY_MS, status: 'working', spawnError: 'spawn crashed token=spawnsecret12345' },
    { id: 'child-e', name: 'erin', role: 'engineer', joinedAt: NOW - 20 * DAY_MS, status: 'working', lastError: 'rate limit token=lastsecret12345' },
    { id: 'child-f', name: 'frank', role: 'engineer', joinedAt: NOW - 20 * DAY_MS, status: 'working', stopping: true },
  ]
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha crew', tasks, members, taskSeq: 9 })
  await addNote(f.stateRoot, 'alpha', { title: 'Rollout notes', body: 'Keep changes small', author: 'alice' }, { now: NOW })
  await addDecision(f.stateRoot, 'alpha', { title: 'Use warm standby', body: 'Faster failover', author: 'alice' }, { now: NOW + 10 })
  await addArtifact(f.stateRoot, 'alpha', { title: 'Runbook', kind: 'report', content: 'Restart the worker first.' }, { now: NOW + 20 })
  const handoff = await buildHandoffSummary(f.stateRoot, 'alpha', { now: NOW + 600 })
  assert.equal(handoff.schema, 'agent-teams-handoff')
  assert.equal(handoff.version, 1)
  assert.equal(handoff.teamId, 'alpha')
  assert.equal(handoff.teamName, 'Alpha crew')
  assert.equal(handoff.generatedAt, NOW + 600)
  assert.equal(handoff.lifecycleState, 'live')
  assert.equal(handoff.readOnly, false)
  assert.deepEqual(handoff.counts, { tasksTotal: 8, pending: 2, claimed: 1, inProgress: 1, completed: 2, failed: 1, cancelled: 1, blocked: 1, ready: 1, members: 6, activeMembers: 5, notes: 1, decisions: 1, artifacts: 1 })
  assert.deepEqual(handoff.workspace, { available: true, notes: 1, decisions: 1, artifacts: 1, workspaceRevision: 2, artifactsRevision: 1 })
  // Done entries are ordered by most recent update first.
  assert.deepEqual(handoff.done.map(entry => entry.id), ['t2', 't1'])
  assert.equal(handoff.done[0].verdict, 'needs_revision')
  assert.equal(handoff.done[0].excerpt, 'Initial draft token=[REDACTED] done')
  assert.equal(handoff.done[1].excerpt, 'finished output')
  // Open entries follow team task order; blockers include pending and missing dependencies.
  assert.deepEqual(handoff.open.map(entry => entry.id), ['t3', 't4', 't5', 't6'])
  assert.deepEqual(handoff.open[0], { id: 't3', subject: 'Blocked follow-up', status: 'pending', updatedAt: NOW - 3900, blockers: ['t4', 't9'], ready: false })
  assert.deepEqual(handoff.open[1].blockers, [])
  assert.equal(handoff.open[1].ready, true)
  assert.equal(handoff.open[2].assignee, 'bob')
  assert.equal(handoff.open[2].attempt, 2)
  assert.equal(handoff.open[3].status, 'claimed')
  // Member risks come first in member order; removed members are ignored.
  assert.deepEqual(handoff.risks.map(risk => risk.kind), ['member_error', 'member_error', 'member_error', 'review_changes_requested', 'failed_task', 'auto_retry_pending', 'cancelled_task'])
  assert.deepEqual(handoff.risks.slice(0, 3).map(risk => risk.memberId), ['child-d', 'child-e', 'child-f'])
  assert.equal(handoff.risks[0].summary, 'Member dave failed to spawn: spawn crashed token=[REDACTED]')
  assert.equal(handoff.risks[1].summary, 'Member erin reported an error: rate limit token=[REDACTED]')
  assert.equal(handoff.risks[2].summary, 'Member frank is stopping.')
  assert.equal(handoff.risks[3].taskId, 't2')
  assert.equal(handoff.risks[3].summary, 'Review of task t2 returned verdict "needs_revision" with 1 finding(s) that must be addressed.')
  assert.equal(handoff.risks[4].taskId, 't7')
  assert.equal(handoff.risks[4].summary, 'Task t7 failed (assignee bob): Provider rate limit token=[REDACTED] Output: stack trace token=[REDACTED] failed')
  assert.equal(handoff.risks[5].taskId, 't7')
  assert.ok(handoff.risks[5].summary.startsWith('Task t7 has automatic retry state (code RATE_LIMITED) after 1 retry(ies)'), handoff.risks[5].summary)
  assert.equal(handoff.risks[5].summary.includes(new Date(NOW + 5000).toISOString()), true)
  assert.equal(handoff.risks[6].taskId, 't8')
  assert.equal(handoff.risks[6].summary, 'Task t8 was cancelled: no longer needed.')
  assert.deepEqual(handoff.next, [
    { action: 'address_review', target: 't2', reason: 'Review verdict "needs_revision" requires revision before the work can be accepted' },
    { action: 'wait', target: 't3', reason: 'Pending task is blocked by unmet dependencies: t4, t9', blockers: ['t4', 't9'] },
    { action: 'claim', target: 't4', reason: 'Pending task has no unmet dependencies and is ready to claim' },
    { action: 'await_completion', target: 't5', reason: 'Task is in progress by bob; wait for its completion report' },
    { action: 'await_completion', target: 't6', reason: 'Task is claimed by alice; wait for its completion report' },
    { action: 'review_failure', target: 't7', reason: 'Task t7 is failed; inspect the failure and decide whether to retry or reassign' },
  ])
  const serialized = JSON.stringify(handoff)
  for (const secret of ['handoffsecret12345', 'spawnsecret12345', 'lastsecret12345', 'retrysecret12345', 'outputsecret12345', 'removedsecret12345']) {
    assert.equal(serialized.includes(secret), false, 'handoff leaked ' + secret)
  }
  assert.equal(serialized.includes('att-h-'), false)
  // The pure handoff read never creates or mutates workspace storage.
  assert.equal((await searchWorkspace(f.stateRoot, 'alpha', {}, { now: NOW + 600 })).total, 2)
})

test('handoff summary leads with halted, paused and escalated team state and handles empty or closed teams', async (t) => {
  const f = fixture(t, 'handoffstate')
  await addTeam(f.stateRoot, 'halted', { name: 'Halted crew', halted: true, haltedAt: NOW - 500, runtimeControl: { status: 'paused', revision: 1, epoch: 1, ownerId: 'host-test', updatedAt: NOW - 500 }, escalated: true, tasks: [], members: [], taskSeq: 0 })
  const halted = await buildHandoffSummary(f.stateRoot, 'halted', { now: NOW + 700 })
  const haltedIso = new Date(NOW - 500).toISOString()
  assert.deepEqual(halted.risks.map(risk => risk.kind), ['team_halted', 'team_escalated'])
  assert.equal(halted.risks[0].summary, 'Team Halted crew is halted since ' + haltedIso + '.')
  assert.equal(halted.risks[1].summary, 'Team Halted crew is escalated.')
  assert.deepEqual(halted.next, [
    { action: 'resume_team', target: 'halted', reason: 'Team is halted since ' + haltedIso + '; resume or close it before further work' },
    { action: 'owner_decision', target: 'halted', reason: 'Team is escalated; an owner decision is required before work continues' },
    { action: 'plan_tasks', reason: 'Team has no tasks yet; plan and create the work breakdown' },
  ])
  assert.deepEqual(halted.done, [])
  assert.deepEqual(halted.open, [])
  assert.equal(halted.counts.tasksTotal, 0)
  assert.equal(halted.counts.ready, 0)
  assert.equal(halted.counts.blocked, 0)
  assert.deepEqual(halted.workspace, { available: true, notes: 0, decisions: 0, artifacts: 0, workspaceRevision: 0, artifactsRevision: 0 })
    assert.equal(existsSync(join(f.stateRoot, 'halted', SHARED_WORKSPACE_DIR)), false, 'handoff read must not create workspace storage')

  await addTeam(f.stateRoot, 'paused', { name: 'Paused crew', runtimeControl: { status: 'pausing', revision: 2, epoch: 2, ownerId: 'host-test', updatedAt: NOW - 400 }, members: [], tasks: [
    { id: 'p1', subject: 'Done piece', status: 'completed', dependencies: [], createdAt: NOW - 1000, updatedAt: NOW - 900, output: 'ok' },
    { id: 'p2', subject: 'Dropped piece', status: 'cancelled', dependencies: [], createdAt: NOW - 800, updatedAt: NOW - 700 },
  ] })
  const paused = await buildHandoffSummary(f.stateRoot, 'paused', { now: NOW + 800 })
  assert.deepEqual(paused.next, [
    { action: 'resume_team', target: 'paused', reason: 'Team runtime control is "pausing"; resume the team at a safe checkpoint' },
    { action: 'close_out', target: 'paused', reason: 'All tasks are completed or cancelled; review the outcome and close out the team' },
  ])
  assert.deepEqual(paused.risks, [{ kind: 'cancelled_task', taskId: 'p2', summary: 'Task p2 was cancelled.' }])
  assert.deepEqual(paused.done.map(entry => entry.id), ['p1'])
  assert.deepEqual(paused.open, [])
  assert.equal(paused.counts.completed, 1)
  assert.equal(paused.counts.cancelled, 1)
  assert.equal(paused.counts.activeMembers, 0)

  await addTeam(f.stateRoot, 'green', { name: 'Green crew' })
  const green = await buildHandoffSummary(f.stateRoot, 'green', { now: NOW + 900 })
  assert.deepEqual(green.next, [{ action: 'close_out', target: 'green', reason: 'All tasks are completed or cancelled; review the outcome and close out the team' }])
  assert.deepEqual(green.risks, [])
  assert.equal(green.done[0].id, 't1')
  assert.equal(green.counts.activeMembers, 1)
  await expectSw(buildHandoffSummary(f.stateRoot, 'nope', { now: NOW }), 'team_not_found', 404)
})

// __PART3B__
/* -------------------------------------------------------------------------- */
/* Lifecycle: archived and trashed teams are readable but read-only           */
/* -------------------------------------------------------------------------- */

test('lifecycle: archived and trashed teams stay readable but reject workspace mutations; restore re-enables writes', async (t) => {
  const f = fixture(t, 'lifecycle')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha life' })
  const created = await addNote(f.stateRoot, 'alpha', { title: 'Before archive', body: 'durable note', author: 'alice' }, { now: NOW })
  await addDecision(f.stateRoot, 'alpha', { title: 'Before archive decision', body: 'keep history', status: 'accepted', author: 'alice' }, { now: NOW + 10 })
  assert.equal(created.workspaceRevision, 1)
  await archiveTeam(f.stateRoot, 'alpha', { now: NOW + 1000, actor: 'tester' })
  const archivedSearch = await searchWorkspace(f.stateRoot, 'alpha', {}, { now: NOW + 1100 })
  assert.equal(archivedSearch.lifecycleState, 'archived')
  assert.equal(archivedSearch.readOnly, true)
  assert.equal(archivedSearch.total, 2)
  assert.equal(archivedSearch.items.some(item => item.id === created.note.id && item.title === 'Before archive'), true)
  const archivedStats = await getSharedWorkspaceStats(f.stateRoot, 'alpha', { now: NOW + 1100 })
  assert.equal(archivedStats.lifecycleState, 'archived')
  assert.equal(archivedStats.readOnly, true)
  assert.equal(archivedStats.counts.notes, 1)
  assert.equal(archivedStats.counts.decisions, 1)
  await expectSw(addNote(f.stateRoot, 'alpha', { title: 'Blocked', body: 'x' }, { now: NOW + 1200 }), 'team_read_only', 409)
  await assert.rejects(addNote(f.stateRoot, 'alpha', { title: 'Blocked', body: 'x' }, { now: NOW + 1200 }), error => error.code === 'team_read_only' && error.status === 409 && error.message === 'team "alpha" is archived; its shared workspace is read-only')
  await assert.rejects(editNote(f.stateRoot, 'alpha', created.note.id, { expectedRevision: 1, title: 'Blocked edit' }, { now: NOW + 1200 }), error => error.code === 'team_read_only' && error.status === 409)
  await assert.rejects(addDecision(f.stateRoot, 'alpha', { title: 'Blocked decision', body: 'x' }, { now: NOW + 1200 }), error => error.code === 'team_read_only' && error.status === 409)
  await assert.rejects(addArtifact(f.stateRoot, 'alpha', { title: 'Blocked artifact', kind: 'report', content: 'x' }, { now: NOW + 1200 }), error => error.code === 'team_read_only' && error.status === 409)
  const archivedHandoff = await buildHandoffSummary(f.stateRoot, 'alpha', { now: NOW + 1300 })
  assert.equal(archivedHandoff.lifecycleState, 'archived')
  assert.equal(archivedHandoff.readOnly, true)
  assert.deepEqual(archivedHandoff.workspace, { available: true, notes: 1, decisions: 1, artifacts: 0, workspaceRevision: 2, artifactsRevision: 0 })
  const archivedReplay = await buildReplay(f.stateRoot, 'alpha', { now: NOW + 1400 })
  assert.equal(archivedReplay.lifecycleState, 'archived')
  assert.equal(archivedReplay.readOnly, true)
  const archiveEvent = archivedReplay.events.find(event => event.kind === 'lifecycle' && event.action === 'lifecycle.archive')
  assert.ok(archiveEvent, 'archive lifecycle event is replayed')
  assert.equal(archiveEvent.at, NOW + 1000)
  assert.equal(archiveEvent.member, 'tester')
  assert.equal(archivedReplay.diagnostics.lifecycleAudit.available, true)
  assert.ok(archivedReplay.diagnostics.lifecycleAudit.events >= 1)
  const archivedMarkdown = await exportReplay(f.stateRoot, 'alpha', 'markdown', { now: NOW + 1500 })
  assert.equal(archivedMarkdown.lifecycleState, 'archived')
  assert.equal(archivedMarkdown.content.includes('- Lifecycle: archived (read-only)'), true)
  assert.equal(archivedMarkdown.content.includes('**lifecycle** `lifecycle.archive`'), true)
  // Archived storage still holds the original notes and decisions; nothing was rewritten by the refused writes.
  assert.equal((await searchWorkspace(f.stateRoot, 'alpha', {}, { now: NOW + 1600 })).total, 2)

  await addTeam(f.stateRoot, 'beta', { name: 'Beta life' })
  await addNote(f.stateRoot, 'beta', { title: 'Live note', body: 'writable', author: 'alice' }, { now: NOW + 50 })
  await trashTeam(f.stateRoot, 'beta', 'retention cleanup', { now: NOW + 2000, actor: 'tester' })
  const trashed = await searchWorkspace(f.stateRoot, 'beta', {}, { now: NOW + 2100 })
  assert.equal(trashed.lifecycleState, 'trash')
  assert.equal(trashed.readOnly, true)
  assert.equal(trashed.total, 1)
  await expectSw(addNote(f.stateRoot, 'beta', { title: 'Blocked in trash', body: 'x' }, { now: NOW + 2200 }), 'team_read_only', 409)
  await assert.rejects(addNote(f.stateRoot, 'beta', { title: 'Blocked in trash', body: 'x' }, { now: NOW + 2200 }), error => error.code === 'team_read_only' && error.status === 409 && error.message === 'team "beta" is trash; its shared workspace is read-only')
  await assert.rejects(addDecision(f.stateRoot, 'beta', { title: 'Blocked decision', body: 'x' }, { now: NOW + 2200 }), error => error.code === 'team_read_only' && error.status === 409)
  await restoreTeam(f.stateRoot, 'beta', { now: NOW + 3000, actor: 'tester' })
  const restored = await searchWorkspace(f.stateRoot, 'beta', {}, { now: NOW + 3100 })
  assert.equal(restored.lifecycleState, 'live')
  assert.equal(restored.readOnly, false)
  assert.equal(restored.total, 1)
  const writtenAfterRestore = await addNote(f.stateRoot, 'beta', { title: 'After restore', body: 'writable again', author: 'alice' }, { now: NOW + 3200 })
  assert.equal(writtenAfterRestore.lifecycleState, 'live')
  assert.equal(writtenAfterRestore.workspaceRevision, 2)
  const replayAfterRestore = await buildReplay(f.stateRoot, 'beta', { now: NOW + 3300 })
  assert.equal(replayAfterRestore.readOnly, false)
  assert.equal(replayAfterRestore.events.some(event => event.action === 'lifecycle.restore'), true)

  // Purge removes the workspace from every read/write path and is reported distinctly from an unknown team.
  await trashTeam(f.stateRoot, 'beta', 'final retention cleanup', { now: NOW + 4000, actor: 'tester' })
  const preview = await previewPurge(f.stateRoot, 'beta', undefined, { now: NOW + 5000, actor: 'tester' })
  assert.equal(preview.eligible, true)
  assert.equal(typeof preview.token, 'string')
  const purged = await confirmPurge(f.stateRoot, 'beta', { token: preview.token, confirm: true }, { now: NOW + 5001, actor: 'tester' })
  assert.equal(purged.ok, true)
  await expectSw(searchWorkspace(f.stateRoot, 'beta', {}, { now: NOW + 5100 }), 'team_purged', 404)
  await expectSw(getSharedWorkspaceStats(f.stateRoot, 'beta', { now: NOW + 5100 }), 'team_purged', 404)
  const addRejected = addNote(f.stateRoot, 'beta', { title: 'Blocked after purge', body: 'x' }, { now: NOW + 5200 })
  await expectSw(addRejected, 'team_purged', 404)
  await assert.rejects(addNote(f.stateRoot, 'beta', { title: 'Blocked after purge', body: 'x' }, { now: NOW + 5200 }), error => error.code === 'team_purged' && error.status === 404 && error.message === 'team "beta" was purged; its shared workspace is no longer available')
  await expectSw(buildReplay(f.stateRoot, 'beta', { now: NOW + 5300 }), 'team_purged', 404)
  await expectSw(exportReplay(f.stateRoot, 'beta', 'json', { now: NOW + 5300 }), 'team_purged', 404)
  await expectSw(searchWorkspace(f.stateRoot, 'never-existed', {}, { now: NOW + 5400 }), 'team_not_found', 404)
  // A purged team is not recreated by the refused writes.
  assert.equal(existsSync(join(f.stateRoot, 'beta')), false)

  // Route adapters expose the same lifecycle state and error contract.
  const rh = routeHarness(f)
  const archivedRoute = await rh.call('GET', SHARED_WORKSPACE_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha', undefined, OWNER_PEER)
  assert.equal(archivedRoute.status, 200)
  assert.equal(archivedRoute.json.lifecycleState, 'archived')
  assert.equal(archivedRoute.json.readOnly, true)
  assert.equal(archivedRoute.json.schema, 'agent-teams-workspace-search')
  assert.equal(archivedRoute.json.total, 2)
  assert.equal(archivedRoute.json.counts.notes, 1)
  assert.equal(archivedRoute.json.counts.decisions, 1)
  assert.equal(archivedRoute.headers['cache-control'], 'no-store')
  const archivedWrite = await rh.call('POST', SHARED_ACTIONS_ROUTE_PATH, { action: 'note_add', sessionId: 'captain-1', teamId: 'alpha', title: 'Blocked by route', body: 'x' }, OWNER_PEER)
  assert.equal(archivedWrite.status, 409)
  assert.equal(archivedWrite.json.code, 'team_read_only')
  assert.equal(archivedWrite.json.error, 'team "alpha" is archived; its shared workspace is read-only')
  assert.equal(archivedWrite.headers['cache-control'], 'no-store')
  const archivedRouteReplay = await rh.call('GET', SHARED_REPLAY_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha&format=markdown', undefined, OWNER_PEER)
  assert.equal(archivedRouteReplay.status, 200)
  assert.equal(archivedRouteReplay.text.includes('- Lifecycle: archived (read-only)'), true)
  const archivedRouteHandoff = await rh.call('GET', SHARED_HANDOFF_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha', undefined, OWNER_PEER)
  assert.equal(archivedRouteHandoff.status, 200)
  assert.equal(archivedRouteHandoff.json.readOnly, true)
  assert.equal(archivedRouteHandoff.json.workspace.notes, 1)
  const purgedRoute = await rh.call('GET', SHARED_WORKSPACE_ROUTE_PATH + '?sessionId=captain-1&teamId=beta', undefined, OWNER_PEER)
  assert.equal(purgedRoute.status, 404)
  assert.equal(purgedRoute.json.code, 'team_purged')
  assert.equal(purgedRoute.json.error, 'team "beta" was purged; its shared workspace is no longer available')
  assert.equal(purgedRoute.headers['cache-control'], 'no-store')
  const purgedWrite = await rh.call('POST', SHARED_ACTIONS_ROUTE_PATH, { action: 'note_add', sessionId: 'captain-1', teamId: 'beta', title: 'Blocked by route', body: 'x' }, OWNER_PEER)
  assert.equal(purgedWrite.status, 404)
  assert.equal(purgedWrite.json.code, 'team_purged')
  assert.deepEqual(rh.warnings, [], 'expected domain errors must not be logged as internal failures')
})

/* -------------------------------------------------------------------------- */
/* Replay timeline, filters, diagnostics and exports                          */
/* -------------------------------------------------------------------------- */

function attemptRef(raw) {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12)
}

const RAW_CAPABILITIES = ['att-secret-a1', 'att-raw-t2-secret', 'att-raw-t3-secret', 'att-msg-raw', 'att-msg2-raw', 'att-src-raw', 'att-trace-raw-1', 'att-trace-raw-2']
const RAW_SECRETS = ['msgsecret12345', 'taskssecret12345', 'decsecret12345', 'tracetokensecret12345']

function assertNoLeakedMaterial(serialized, label) {
  for (const raw of [...RAW_CAPABILITIES, ...RAW_SECRETS]) {
    assert.equal(serialized.includes(raw), false, label + ' leaked ' + raw)
  }
}

async function seedReplayWorld(t) {
  const f = fixture(t, 'replay')
  const members = [
    { id: 'child-a', name: 'alice', role: 'engineer', joinedAt: NOW - 20 * DAY_MS, status: 'idle' },
    { id: 'child-b', name: 'bob', role: 'reviewer', joinedAt: NOW - 20 * DAY_MS, status: 'working' },
    { id: 'child-c', name: 'carol', role: 'tester', joinedAt: NOW - 20 * DAY_MS, status: 'idle' },
  ]
  const tasks = [
    { id: 't1', subject: 'Completed work', status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-secret-a1', createdAt: NOW - 19 * DAY_MS, updatedAt: NOW - 18 * DAY_MS, completedAt: NOW - 18 * DAY_MS, output: 'finished output' },
    { id: 't2', subject: 'Deploy workflow', status: 'completed', assignee: 'alice', dependencies: ['t1'], attempt: 1, attemptId: 'att-raw-t2-secret', createdAt: NOW - 4500, updatedAt: NOW - 4000, completedAt: NOW - 4000, output: 'Rollout finished token=taskssecret12345' },
    { id: 't3', subject: 'Recover worker', status: 'failed', assignee: 'bob', dependencies: ['t2'], attempt: 1, attemptId: 'att-raw-t3-secret', retryCode: 'RATE_LIMITED', retryCount: 1, retryAfter: NOW + 5000, retryReason: 'Provider limitation', createdAt: NOW - 3000, updatedAt: NOW - 2000, output: 'Worker stopped' },
  ]
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha replay', tasks, members, taskSeq: 5 })
  await addNote(f.stateRoot, 'alpha', { title: 'Rollout note', body: 'Keep an eye on the queue', author: 'alice' }, { now: NOW - 3490 })
  const d1 = await addDecision(f.stateRoot, 'alpha', { title: 'Use postgres token=decsecret12345', body: 'Chosen for durability', author: 'alice', taskId: 't1' }, { now: NOW - 3500 })
  const d1edited = await editDecision(f.stateRoot, 'alpha', d1.decision.id, { expectedRevision: 1, status: 'accepted', title: 'Use postgres final' }, { now: NOW - 1000, actor: 'bob' })
  assert.equal(d1edited.decision.revision, 2)
  assert.equal(d1edited.decision.status, 'accepted')
  const d2 = await addDecision(f.stateRoot, 'alpha', { title: 'Adopt metrics', body: 'Dashboard first', status: 'accepted', author: 'carol' }, { now: NOW - 2500, actor: 'carol' })
  assert.equal(d2.decision.decidedBy, 'carol')
  // Synthetic inbox fixture: two readable files, malformed lines and one oversized file that must be skipped.
  const inbox = join(f.stateRoot, 'alpha', 'inbox')
  const m1 = { id: 'm1', from: 'captain', to: 'alice', content: 'Please deploy flamingo release when ready. token=msgsecret12345', ts: NOW - 3800, deliveredAt: NOW - 3790, attemptId: 'att-msg-raw' }
  const m2 = { id: 'm2', from: 'alice', to: 'captain', content: '', ts: NOW - 3600, readAt: NOW - 3590, taskId: 't2', sourceTaskId: 't1', sourceAttemptId: 'att-src-raw', requestId: 'req-77', attemptId: 'att-msg2-raw' }
  const m3 = { id: 'm3', from: 'bob', to: 'alice', content: 'X'.repeat(260), ts: NOW - 3500 }
  writeFileSync(join(inbox, 'messages.jsonl'), [JSON.stringify(m1), JSON.stringify(m2), JSON.stringify(m3)].join('\n') + '\n')
  const m4 = { id: 'm4', from: 'alice', to: 'bob', content: 'Second file zebra message', ts: NOW - 3400, discardedAt: NOW - 3390 }
  writeFileSync(join(inbox, 'extra.jsonl'), [JSON.stringify(m4), '{broken', '42', '{"id":"bad","from":"bob","to":"alice","ts":123}'].join('\n') + '\n')
  writeFileSync(join(inbox, 'big.jsonl'), 'x'.repeat(SHARED_LIMITS.maxReplayInboxFileBytes + 10))
  // Synthetic trace fixture recorded through the real TraceStore into the default shared traces root.
  const store = new TraceStore({ dir: join(f.stateRoot, 'traces') })
  await store.appendMany([
    { kind: 'tool', at: NOW - 3700, status: 'ok', teamId: 'alpha', memberId: 'alice', taskId: 't2', attemptId: 'att-trace-raw-1', requestId: 'req-1', spanId: 'span-1', parentSpanId: 'span-0', toolName: 'bash', durationMs: 42.5, metadata: { command: 'echo token=tracetokensecret12345', exitCode: 0, redactedFlag: true } },
    { kind: 'model', at: NOW - 3650, status: 'error', teamId: 'alpha', memberId: 'alice', taskId: 't2', attemptId: 'att-trace-raw-2', model: 'deepseek-chat', provider: 'deepseek', durationMs: 1200 },
    { kind: 'approval', at: NOW - 3550, status: 'pending', teamId: 'alpha', memberId: 'bob', approvalId: 'apr-1', decision: 'approved', durationMs: 5 },
    { kind: 'retry', at: NOW - 3450, status: 'cancelled', teamId: 'alpha', memberId: 'bob', taskId: 't3', retryIndex: 2, errorCode: 'RATE_LIMITED', durationMs: 15 },
    { kind: 'task', at: NOW - 3350, status: 'skipped', teamId: 'alpha', memberId: 'bob', taskId: 't3', taskAction: 'claimed', durationMs: 7 },
    { kind: 'status', at: NOW - 3300, status: 'ok', teamId: 'alpha', state: 'running', durationMs: 3 },
    { kind: 'tool', at: NOW - 3690, status: 'ok', teamId: 'other-team', memberId: 'alice', toolName: 'foreign-tool' },
  ])
  return { f, d1: d1.decision, d2: d2.decision, m4 }
}

const EXPECTED_ORDER = [
  'task:t1:created', 'task:t1:status', 'attempt:t1:1',
  'task:t2:created', 'task:t2:status', 'attempt:t2:1',
  'message:messages.jsonl:m1', 'trace:000000000001', 'trace:000000000002', 'message:messages.jsonl:m2', 'trace:000000000003',
  'decision:D1:created', 'message:messages.jsonl:m3', 'trace:000000000004', 'message:extra.jsonl:m4', 'trace:000000000005', 'trace:000000000006',
  'task:t3:created', 'decision:D2:created', 'task:t3:status', 'attempt:t3:1', 'decision:D1:updated',
]
const expandExpectedOrder = (d1, d2) => EXPECTED_ORDER.map(id => id.replace('D1', d1.id).replace('D2', d2.id))

test('replay: merges tasks, attempts, decisions, inbox messages and traces chronologically without leaking secrets or capabilities', async (t) => {
  const world = await seedReplayWorld(t)
  const { f, d1, d2 } = world
  const replay = await buildReplay(f.stateRoot, 'alpha', { now: NOW + 500 })
  assert.equal(replay.schema, 'agent-teams-replay')
  assert.equal(replay.version, 1)
  assert.equal(replay.teamId, 'alpha')
  assert.equal(replay.teamName, 'Alpha replay')
  assert.equal(replay.lifecycleState, 'live')
  assert.equal(replay.readOnly, false)
  assert.equal(replay.generatedAt, NOW + 500)
  assert.deepEqual(replay.filters, { kinds: null, from: null, to: null, taskId: null, member: null, q: null })
  assert.equal(replay.total, 22)
  assert.equal(replay.offset, 0)
  assert.equal(replay.limit, 100)
  assert.equal(replay.hasMore, false)
  assert.deepEqual(replay.counts, { task: 6, attempt: 3, decision: 3, lifecycle: 0, message: 4, trace: 6 })
  const expectedIds = EXPECTED_ORDER.map(id => id.replace('D1', d1.id).replace('D2', d2.id))
  assert.deepEqual(replay.events.map(event => event.id), expectedIds)
  assert.deepEqual(replay.events.map(event => event.kind), ['task', 'task', 'attempt', 'task', 'task', 'attempt', 'message', 'trace', 'trace', 'message', 'trace', 'decision', 'message', 'trace', 'message', 'trace', 'trace', 'task', 'decision', 'task', 'attempt', 'decision'])
  const byId = id => replay.events.find(event => event.id === id)
  // Task and attempt events.
  assert.deepEqual(byId('task:t1:created'), { id: 'task:t1:created', at: NOW - 19 * DAY_MS, kind: 'task', action: 'task.created', summary: 'Task t1 created: Completed work', taskId: 't1', data: { taskId: 't1', subject: 'Completed work', dependencies: [], createdAt: NOW - 19 * DAY_MS, assignee: 'alice' } })
  const t2status = byId('task:t2:status')
  assert.equal(t2status.action, 'task.completed')
  assert.equal(t2status.member, 'alice')
  assert.equal(t2status.attempt, 1)
  assert.equal(t2status.summary, 'Task t2 completed (assignee alice)')
  assert.equal(t2status.data.outputExcerpt, 'Rollout finished token=[REDACTED]')
  assert.equal(t2status.data.findingsCount, undefined)
  const t3status = byId('task:t3:status')
  assert.equal(t3status.action, 'task.failed')
  assert.equal(t3status.summary, 'Task t3 failed (assignee bob)')
  assert.equal(t3status.data.retryCode, 'RATE_LIMITED')
  assert.equal(t3status.data.retryCount, 1)
  assert.equal(t3status.data.retryAfter, NOW + 5000)
  assert.equal(t3status.data.retryReason, 'Provider limitation')
  assert.equal(t3status.data.outputExcerpt, 'Worker stopped')
  const a1 = byId('attempt:t1:1')
  assert.deepEqual(a1, { id: 'attempt:t1:1', at: NOW - 18 * DAY_MS, kind: 'attempt', action: 'attempt.recorded', summary: 'Task t1 attempt 1 is completed', taskId: 't1', member: 'alice', attempt: 1, data: { taskId: 't1', attempt: 1, status: 'completed', updatedAt: NOW - 18 * DAY_MS, attemptRef: attemptRef('att-secret-a1'), assignee: 'alice' } })
  assert.equal(byId('attempt:t2:1').data.attemptRef, attemptRef('att-raw-t2-secret'))
  assert.equal(byId('attempt:t3:1').data.attemptRef, attemptRef('att-raw-t3-secret'))
  for (const event of replay.events.filter(item => item.kind === 'task' || item.kind === 'attempt')) {
    assert.equal(event.data.attemptId, undefined)
    assert.equal(event.handoffId, undefined)
  }
  // Decision events project the final state; the edited title replaced the initial draft title.
  const d1created = byId('decision:' + d1.id + ':created')
  assert.equal(d1created.action, 'decision.created')
  assert.equal(d1created.at, NOW - 3500)
  assert.equal(d1created.member, 'alice')
  assert.equal(d1created.taskId, 't1')
  // Replay projects the final decision state; the superseded redacted draft title is not replayed.
  assert.equal(d1created.summary, 'Decision ' + d1.id + ' created by alice: Use postgres final')
  assert.deepEqual(d1created.data, { decisionId: d1.id, title: 'Use postgres final', author: 'alice' })
  const d1updated = byId('decision:' + d1.id + ':updated')
  assert.equal(d1updated.action, 'decision.updated')
  assert.equal(d1updated.at, NOW - 1000)
  assert.equal(d1updated.member, 'bob')
  assert.equal(d1updated.taskId, 't1')
  assert.equal(d1updated.summary, 'Decision ' + d1.id + ' is accepted (revision 2): Use postgres final')
  assert.deepEqual(d1updated.data, { decisionId: d1.id, title: 'Use postgres final', author: 'alice', status: 'accepted', revision: 2, decidedBy: 'bob', lastEditedBy: 'bob' })
  const d2created = byId('decision:' + d2.id + ':created')
  assert.equal(d2created.member, 'carol')
  assert.equal(d2created.action, 'decision.created')
  assert.equal(d2created.summary, 'Decision ' + d2.id + ' created by carol: Adopt metrics')
  assert.equal(replay.events.some(event => event.id === 'decision:' + d2.id + ':updated'), false)
  // Message events: redacted excerpts, bounded length, empty-message marker and delivery flags.
  const m1event = byId('message:messages.jsonl:m1')
  assert.equal(m1event.at, NOW - 3800)
  assert.equal(m1event.member, 'captain')
  assert.equal(m1event.action, 'message.sent')
  assert.equal(m1event.summary, 'Message from captain to alice: Please deploy flamingo release when ready. token=[REDACTED]')
  assert.deepEqual(m1event.data, { messageId: 'm1', from: 'captain', to: 'alice', delivered: true, read: false, discarded: false })
  assert.equal(m1event.taskId, undefined)
  const m2event = byId('message:messages.jsonl:m2')
  assert.equal(m2event.summary, 'Message from alice to captain: (empty)')
  assert.equal(m2event.member, 'alice')
  assert.equal(m2event.taskId, 't2')
  assert.deepEqual(m2event.data, { messageId: 'm2', from: 'alice', to: 'captain', delivered: false, read: true, discarded: false, taskId: 't2', sourceTaskId: 't1', requestId: 'req-77' })
  const m3event = byId('message:messages.jsonl:m3')
  assert.equal(m3event.summary, 'Message from bob to alice: ' + 'X'.repeat(240))
  assert.equal(m3event.member, 'bob')
  const m4event = byId('message:extra.jsonl:m4')
  assert.equal(m4event.at, NOW - 3400)
  assert.equal(m4event.member, 'alice')
  assert.equal(m4event.summary, 'Message from alice to bob: Second file zebra message')
  assert.deepEqual(m4event.data, { messageId: 'm4', from: 'alice', to: 'bob', delivered: false, read: false, discarded: true })
  // Trace events keep metadata-only fields, mask the raw attempt capability and re-redact metadata strings.
  const tr1 = byId('trace:000000000001')
  assert.equal(tr1.at, NOW - 3700)
  assert.equal(tr1.kind, 'trace')
  assert.equal(tr1.action, 'trace.tool')
  assert.equal(tr1.member, 'alice')
  assert.equal(tr1.taskId, 't2')
  assert.equal(tr1.attempt, undefined)
  assert.equal(tr1.summary, 'Trace tool event (ok): tool=bash, durationMs=42.5')
  assert.deepEqual(tr1.data, { traceSeq: 1, traceKind: 'tool', status: 'ok', memberId: 'alice', taskId: 't2', attemptRef: attemptRef('att-trace-raw-1'), requestId: 'req-1', spanId: 'span-1', parentSpanId: 'span-0', toolName: 'bash', durationMs: 42.5, metadata: { command: 'echo token=[REDACTED]', exitCode: 0, redactedFlag: true } })
  assert.equal(tr1.data.attemptId, undefined)
  const tr2 = byId('trace:000000000002')
  assert.equal(tr2.action, 'trace.model')
  assert.equal(tr2.taskId, 't2')
  assert.equal(tr2.member, 'alice')
  assert.equal(tr2.summary, 'Trace model event (error): model=deepseek-chat, provider=deepseek, durationMs=1200')
  assert.equal(tr2.data.attemptRef, attemptRef('att-trace-raw-2'))
  assert.equal(tr2.data.model, 'deepseek-chat')
  assert.equal(tr2.data.provider, 'deepseek')
  const tr3 = byId('trace:000000000003')
  assert.equal(tr3.action, 'trace.approval')
  assert.equal(tr3.member, 'bob')
  assert.equal(tr3.taskId, undefined)
  assert.equal(tr3.summary, 'Trace approval event (pending): approval=apr-1, decision=approved, durationMs=5')
  assert.equal(tr3.data.approvalId, 'apr-1')
  assert.equal(tr3.data.decision, 'approved')
  const tr4 = byId('trace:000000000004')
  assert.equal(tr4.action, 'trace.retry')
  assert.equal(tr4.taskId, 't3')
  assert.equal(tr4.member, 'bob')
  assert.equal(tr4.summary, 'Trace retry event (cancelled): retryIndex=2, errorCode=RATE_LIMITED, durationMs=15')
  assert.equal(tr4.data.retryIndex, 2)
  assert.equal(tr4.data.errorCode, 'RATE_LIMITED')
  const tr5 = byId('trace:000000000005')
  assert.equal(tr5.action, 'trace.task')
  assert.equal(tr5.summary, 'Trace task event (skipped): taskAction=claimed, durationMs=7')
  assert.equal(tr5.data.taskAction, 'claimed')
  const tr6 = byId('trace:000000000006')
  assert.equal(tr6.action, 'trace.status')
  assert.equal(tr6.member, undefined)
  assert.equal(tr6.taskId, undefined)
  assert.equal(tr6.summary, 'Trace status event (ok): state=running, durationMs=3')
  assert.equal(tr6.data.state, 'running')
  assert.equal(replay.events.some(event => event.summary.includes('foreign-tool') || event.member === 'other-team'), false)
  // Diagnostics describe every source without throwing on malformed input.
  assert.equal(replay.diagnostics.trace.available, true)
  assert.equal(replay.diagnostics.trace.recordsRead, 6)
  assert.equal(replay.diagnostics.trace.truncated, false)
  assert.equal(replay.diagnostics.trace.reason, undefined)
  assert.ok(replay.diagnostics.trace.diagnostics, 'trace store diagnostics are surfaced')
  assert.equal(replay.diagnostics.trace.diagnostics.linesScanned >= 6, true)
  assert.deepEqual(replay.diagnostics.messages, { available: true, filesRead: 2, malformed: 3, truncated: false, skippedFiles: 1 })
  assert.deepEqual(replay.diagnostics.workspace, { available: true })
  assert.deepEqual(replay.diagnostics.lifecycleAudit, { available: true, events: 0 })
  assert.deepEqual(replay.diagnostics.warnings, [
    'Inbox file big.jsonl exceeds the 4194304 byte replay limit and was skipped.',
    '3 malformed inbox line(s) were skipped.',
    '1 inbox file(s) were skipped.',
  ])
  assertNoLeakedMaterial(JSON.stringify(replay), 'replay result')
})

/* -------------------------------------------------------------------------- */
/* Replay: filters, pagination, exports and fail-closed diagnostics           */
/* -------------------------------------------------------------------------- */

test('replay filters, windows, member aliases, query tokens and pagination are inclusive and deterministic', async t => {
  const { f, d1, d2 } = await seedReplayWorld(t)
  const order = expandExpectedOrder(d1, d2)
  const base = await buildReplay(f.stateRoot, 'alpha', { now: NOW + 500 })
  assert.equal(base.total, 22)
  assert.deepEqual(base.filters, { kinds: null, from: null, to: null, taskId: null, member: null, q: null })
  assert.equal(base.hasMore, false)
  const ids = result => result.events.map(event => event.id)

  // Kind filter: trace and task only, normalized to canonical kind order.
  const kindMixed = await buildReplay(f.stateRoot, 'alpha', { kinds: ['trace', 'task'], now: NOW + 500 })
  assert.deepEqual(kindMixed.filters.kinds, ['task', 'trace'])
  assert.equal(kindMixed.total, 12)
  assert.deepEqual(kindMixed.counts, { task: 6, attempt: 0, decision: 0, lifecycle: 0, message: 0, trace: 6 })
  assert.ok(kindMixed.events.every(event => event.kind === 'task' || event.kind === 'trace'))
  assert.deepEqual(ids(kindMixed), base.events.filter(event => event.kind === 'task' || event.kind === 'trace').map(event => event.id))
  // Diagnostics still describe the sources that were read before filtering.
  assert.equal(kindMixed.diagnostics.trace.recordsRead, 6)
  assert.equal(kindMixed.diagnostics.messages.filesRead, 2)

  // Explicit empty kind list matches nothing without hiding diagnostics.
  const kindEmpty = await buildReplay(f.stateRoot, 'alpha', { kinds: [], now: NOW + 500 })
  assert.deepEqual(kindEmpty.filters.kinds, [])
  assert.equal(kindEmpty.total, 0)
  assert.deepEqual(kindEmpty.events, [])
  assert.equal(kindEmpty.hasMore, false)
  assert.deepEqual(kindEmpty.counts, { task: 0, attempt: 0, decision: 0, lifecycle: 0, message: 0, trace: 0 })
  assert.equal(kindEmpty.diagnostics.trace.recordsRead, 6)

  // Inclusive [from, to] window: both boundaries are kept, one millisecond outside is dropped.
  const window = await buildReplay(f.stateRoot, 'alpha', { from: NOW - 4000, to: NOW - 3500, now: NOW + 500 })
  assert.equal(window.filters.from, NOW - 4000)
  assert.equal(window.filters.to, NOW - 3500)
  assert.equal(window.total, 9)
  assert.deepEqual(window.counts, { task: 1, attempt: 1, decision: 1, lifecycle: 0, message: 3, trace: 3 })
  assert.deepEqual(ids(window), [
    'task:t2:status',
    'attempt:t2:1',
    'message:messages.jsonl:m1',
    'trace:000000000001',
    'trace:000000000002',
    'message:messages.jsonl:m2',
    'trace:000000000003',
    'decision:' + d1.id + ':created',
    'message:messages.jsonl:m3',
  ])
  const singlePoint = await buildReplay(f.stateRoot, 'alpha', { from: NOW - 3500, to: NOW - 3500, now: NOW + 500 })
  assert.equal(singlePoint.total, 2)
  assert.deepEqual(ids(singlePoint), ['decision:' + d1.id + ':created', 'message:messages.jsonl:m3'])
  assert.equal(singlePoint.diagnostics.trace.recordsRead, 0)
  assert.equal(singlePoint.diagnostics.trace.available, true)
  assert.deepEqual(singlePoint.counts, { task: 0, attempt: 0, decision: 1, lifecycle: 0, message: 1, trace: 0 })

  // Task filter applies to every kind carrying a taskId.
  const byTask = await buildReplay(f.stateRoot, 'alpha', { taskId: 't2', now: NOW + 500 })
  assert.equal(byTask.filters.taskId, 't2')
  assert.equal(byTask.total, 6)
  assert.deepEqual(byTask.counts, { task: 2, attempt: 1, decision: 0, lifecycle: 0, message: 1, trace: 2 })
  assert.deepEqual(ids(byTask), [
    'task:t2:created',
    'task:t2:status',
    'attempt:t2:1',
    'trace:000000000001',
    'trace:000000000002',
    'message:messages.jsonl:m2',
  ])
  const noTask = await buildReplay(f.stateRoot, 'alpha', { taskId: 't9', now: NOW + 500 })
  assert.equal(noTask.total, 0)
  assert.deepEqual(noTask.events, [])

  // Member filter matches the event member or any participant/actor field in data, never message bodies.
  const expectedBob = [
    'trace:000000000003',
    'message:messages.jsonl:m3',
    'trace:000000000004',
    'message:extra.jsonl:m4',
    'trace:000000000005',
    'task:t3:created',
    'task:t3:status',
    'attempt:t3:1',
    'decision:' + d1.id + ':updated',
  ]
  const byMember = await buildReplay(f.stateRoot, 'alpha', { member: 'bob', now: NOW + 500 })
  assert.equal(byMember.filters.member, 'bob')
  assert.equal(byMember.total, expectedBob.length)
  assert.deepEqual(ids(byMember), expectedBob)
  assert.deepEqual(byMember.counts, { task: 2, attempt: 1, decision: 1, lifecycle: 0, message: 2, trace: 3 })
  // Continuable child session ids are aliases of the member name in both directions.
  const byAlias = await buildReplay(f.stateRoot, 'alpha', { member: 'child-b', now: NOW + 500 })
  assert.equal(byAlias.filters.member, 'child-b')
  assert.equal(byAlias.total, expectedBob.length)
  assert.deepEqual(ids(byAlias), expectedBob)
  const byNameOfAlias = await buildReplay(f.stateRoot, 'alpha', { member: 'alice', now: NOW + 500 })
  const byIdOfAlias = await buildReplay(f.stateRoot, 'alpha', { member: 'child-a', now: NOW + 500 })
  assert.ok(byNameOfAlias.total > 0)
  assert.equal(byNameOfAlias.total, byIdOfAlias.total)
  assert.deepEqual(ids(byNameOfAlias), ids(byIdOfAlias))
  // A word inside a message body or task output is not membership.
  const nobody = await buildReplay(f.stateRoot, 'alpha', { member: 'zebra', now: NOW + 500 })
  assert.equal(nobody.total, 0)

  // Full-text query: all tokens must match (case-insensitive) across summary and projected data.
  const rate = await buildReplay(f.stateRoot, 'alpha', { q: 'RATE_LIMITED', now: NOW + 500 })
  assert.equal(rate.filters.q, 'RATE_LIMITED')
  assert.equal(rate.total, 2)
  assert.deepEqual(rate.counts, { task: 1, attempt: 0, decision: 0, lifecycle: 0, message: 0, trace: 1 })
  assert.deepEqual(ids(rate), ['trace:000000000004', 'task:t3:status'])
  const flamingo = await buildReplay(f.stateRoot, 'alpha', { q: 'FLAMINGO', now: NOW + 500 })
  assert.equal(flamingo.total, 1)
  assert.deepEqual(ids(flamingo), ['message:messages.jsonl:m1'])
  const both = await buildReplay(f.stateRoot, 'alpha', { q: 'flamingo zebra', now: NOW + 500 })
  assert.equal(both.total, 0)
  const redactedToken = await buildReplay(f.stateRoot, 'alpha', { q: 'token=[redacted]', now: NOW + 500 })
  assert.equal(redactedToken.total, 3)
  assert.deepEqual(redactedToken.events.map(event => event.kind).sort(), ['message', 'task', 'trace'])
  assert.deepEqual(ids(redactedToken), ['task:t2:status', 'message:messages.jsonl:m1', 'trace:000000000001'])
  // Raw secret values are not queryable because they are not in the redacted replay.
  const rawLookup = await buildReplay(f.stateRoot, 'alpha', { q: 'tracetokensecret12345', now: NOW + 500 })
  assert.equal(rawLookup.total, 0)
  const rawCapLookup = await buildReplay(f.stateRoot, 'alpha', { q: 'att-trace-raw-1', now: NOW + 500 })
  assert.equal(rawCapLookup.total, 0)

  // Combined filters intersect.
  const combined = await buildReplay(f.stateRoot, 'alpha', { kinds: ['trace'], from: NOW - 3700, to: NOW - 3300, member: 'bob', q: 'bob', now: NOW + 500 })
  assert.equal(combined.total, 3)
  assert.deepEqual(ids(combined), ['trace:000000000003', 'trace:000000000004', 'trace:000000000005'])

  // Pagination slices the sorted, filtered timeline and reports hasMore honestly.
  const first = await buildReplay(f.stateRoot, 'alpha', { limit: 5, offset: 0, now: NOW + 500 })
  assert.equal(first.total, 22)
  assert.equal(first.limit, 5)
  assert.equal(first.offset, 0)
  assert.equal(first.hasMore, true)
  assert.deepEqual(ids(first), order.slice(0, 5))
  assert.deepEqual(first.counts, base.counts)
  const middle = await buildReplay(f.stateRoot, 'alpha', { limit: 5, offset: 5, now: NOW + 500 })
  assert.deepEqual(ids(middle), order.slice(5, 10))
  assert.equal(middle.hasMore, true)
  const last = await buildReplay(f.stateRoot, 'alpha', { limit: 5, offset: 20, now: NOW + 500 })
  assert.equal(last.total, 22)
  assert.equal(last.offset, 20)
  assert.deepEqual(ids(last), order.slice(20, 22))
  assert.equal(last.hasMore, false)
  const past = await buildReplay(f.stateRoot, 'alpha', { limit: 5, offset: 22, now: NOW + 500 })
  assert.deepEqual(past.events, [])
  assert.equal(past.total, 22)
  assert.equal(past.hasMore, false)
  const defaultLimit = await buildReplay(f.stateRoot, 'alpha', { now: NOW + 500 })
  assert.equal(defaultLimit.limit, SHARED_LIMITS.defaultReplayPageLimit)
  assert.equal(defaultLimit.limit, 100)
  // Pagination does not disturb counts or leak foreign-team traces.
  assert.ok(first.events.every(event => event.kind !== 'trace' || event.data.memberId !== 'mallory'))
  assertNoLeakedMaterial(JSON.stringify([kindMixed, window, byTask, byMember, byAlias, rate, redactedToken, combined, first, middle, last]), 'filtered replays')
})

test('replay validation rejects malformed filters, limits and exports', async t => {
  const { f } = await seedReplayWorld(t)
  const call = options => buildReplay(f.stateRoot, 'alpha', { now: NOW + 500, ...options })
  await expectSw(call({ kinds: 'task' }), 'invalid_request', 400)
  await expectSw(call({ kinds: ['task', 'bogus'] }), 'invalid_request', 400)
  await expectSw(call({ kinds: [42] }), 'invalid_request', 400)
  await expectSw(call({ from: -1 }), 'invalid_request', 400)
  await expectSw(call({ from: 'yesterday' }), 'invalid_request', 400)
  await expectSw(call({ from: Number.NaN }), 'invalid_request', 400)
  await expectSw(call({ to: Number.POSITIVE_INFINITY }), 'invalid_request', 400)
  await expectSw(call({ from: NOW, to: NOW - 1 }), 'invalid_request', 400)
  await expectSw(call({ taskId: '' }), 'invalid_request', 400)
  await expectSw(call({ taskId: 't2\nmore' }), 'invalid_request', 400)
  await expectSw(call({ taskId: 't'.repeat(65) }), 'limit_exceeded', 400)
  await expectSw(call({ member: '' }), 'invalid_request', 400)
  await expectSw(call({ member: 'm'.repeat(65) }), 'limit_exceeded', 400)
  await expectSw(call({ q: 'x'.repeat(201) }), 'limit_exceeded', 400)
  await expectSw(call({ q: Array.from({ length: 13 }, (_, index) => 'tok' + index).join(' ') }), 'limit_exceeded', 400)
  await expectSw(call({ q: 'bad\u0000query' }), 'invalid_request', 400)
  await expectSw(call({ limit: 0 }), 'invalid_request', 400)
  await expectSw(call({ limit: 501 }), 'invalid_request', 400)
  await expectSw(call({ limit: 1.5 }), 'invalid_request', 400)
  await expectSw(call({ limit: '10' }), 'invalid_request', 400)
  await expectSw(call({ offset: -1 }), 'invalid_request', 400)
  await expectSw(call({ offset: 2.5 }), 'invalid_request', 400)
  await expectSw(call({ offset: 100001 }), 'invalid_request', 400)
  // q at both allowed boundaries is accepted: 200 characters and 12 tokens.
  const boundary = await call({ q: 'q'.repeat(200), limit: 500, offset: 0 })
  assert.equal(boundary.limit, 500)
  assert.equal(boundary.total, 0)
  const twelve = await call({ q: Array.from({ length: 12 }, (_, index) => 'tok' + index).join(' ') })
  assert.equal(twelve.total, 0)
  for (const format of ['xml', 'JSON', '', 'html', null, 42]) {
    await expectSw(exportReplay(f.stateRoot, 'alpha', format, { now: NOW + 500 }), 'invalid_request', 400)
  }
  await expectSw(exportReplay(f.stateRoot, 'alpha', 'json', { now: NOW + 500, kinds: ['nope'] }), 'invalid_request', 400)
  await expectSw(exportReplay(f.stateRoot, 'alpha', 'jsonl', { now: NOW + 500, limit: 0 }), 'invalid_request', 400)
})

test('replay exports render JSON, JSONL and Markdown with matching counts, filters and no leaks', async t => {
  const { f, d1, d2 } = await seedReplayWorld(t)
  const order = expandExpectedOrder(d1, d2)
  const exportedAt = NOW + 700
  const base = await buildReplay(f.stateRoot, 'alpha', { now: NOW + 500 })
  const allFilters = { kinds: null, from: null, to: null, taskId: null, member: null, q: null }
  const iso = value => new Date(value).toISOString()

  // JSON export (also the default format).
  const json = await exportReplay(f.stateRoot, 'alpha', 'json', { now: exportedAt })
  assert.deepEqual(json.filters, allFilters)
  assert.equal(json.format, 'json')
  assert.equal(json.fileName, 'agent-teams-replay-alpha.json')
  assert.equal(json.mediaType, 'application/json; charset=utf-8')
  assert.equal(json.eventCount, 22)
  assert.equal(json.totalMatched, 22)
  assert.equal(json.truncated, false)
  assert.equal(json.generatedAt, exportedAt)
  assert.equal(json.teamId, 'alpha')
  assert.equal(json.lifecycleState, 'live')
  assert.ok(json.content.endsWith('\n'))
  const parsed = JSON.parse(json.content)
  assert.deepEqual(Object.keys(parsed), ['schema', 'version', 'teamId', 'teamName', 'lifecycleState', 'readOnly', 'generatedAt', 'filters', 'totalMatched', 'eventCount', 'truncated', 'events', 'diagnostics'])
  assert.equal(parsed.schema, 'agent-teams-replay-export')
  assert.equal(parsed.version, 1)
  assert.equal(parsed.teamId, 'alpha')
  assert.equal(parsed.teamName, 'Alpha replay')
  assert.equal(parsed.lifecycleState, 'live')
  assert.equal(parsed.readOnly, false)
  assert.equal(parsed.generatedAt, exportedAt)
  assert.deepEqual(parsed.filters, base.filters)
  assert.equal(parsed.totalMatched, 22)
  assert.equal(parsed.eventCount, 22)
  assert.equal(parsed.truncated, false)
  assert.deepEqual(parsed.events, base.events)
  assert.deepEqual(parsed.diagnostics, base.diagnostics)
  assert.deepEqual(parsed.events.map(event => event.id), order)
  assert.equal(json.content, JSON.stringify(parsed, null, 2) + '\n')
  const defaultFormat = await exportReplay(f.stateRoot, 'alpha', undefined, { now: exportedAt })
  assert.deepEqual(defaultFormat, json)
  assertNoLeakedMaterial(json.content, 'json replay export')

  // Filtered JSON export: filters are recorded and only matching events are present.
  const filtered = await exportReplay(f.stateRoot, 'alpha', 'json', { now: exportedAt, kinds: ['task'], from: NOW - 5000, to: NOW - 2000, q: 'WORKFLOW' })
  assert.deepEqual(filtered.filters, { kinds: ['task'], from: NOW - 5000, to: NOW - 2000, taskId: null, member: null, q: 'WORKFLOW' })
  assert.equal(filtered.eventCount, 2)
  assert.equal(filtered.totalMatched, 2)
  assert.equal(filtered.truncated, false)
  const filteredParsed = JSON.parse(filtered.content)
  assert.deepEqual(filteredParsed.events.map(event => [event.id, event.action]), [['task:t2:created', 'task.created'], ['task:t2:status', 'task.completed']])
  assert.deepEqual(filteredParsed.filters, filtered.filters)
  assert.equal(filteredParsed.readOnly, false)
  // Exports ignore pagination-window slices and report all matched events.
  const pagedExport = await exportReplay(f.stateRoot, 'alpha', 'json', { now: exportedAt, limit: 3, offset: 2 })
  assert.equal(pagedExport.eventCount, 22)
  assert.equal(JSON.parse(pagedExport.content).events.length, 22)

  // JSONL export: one standalone JSON event per line, trailing newline, no blank lines.
  const jsonl = await exportReplay(f.stateRoot, 'alpha', 'jsonl', { now: exportedAt })
  assert.deepEqual(Object.keys(jsonl), ['format', 'fileName', 'mediaType', 'content', 'eventCount', 'totalMatched', 'truncated', 'generatedAt', 'teamId', 'lifecycleState', 'filters'])
  assert.equal(jsonl.format, 'jsonl')
  assert.equal(jsonl.fileName, 'agent-teams-replay-alpha.jsonl')
  assert.equal(jsonl.mediaType, 'application/x-ndjson; charset=utf-8')
  assert.equal(jsonl.eventCount, 22)
  assert.equal(jsonl.totalMatched, 22)
  assert.equal(jsonl.truncated, false)
  assert.equal(jsonl.generatedAt, exportedAt)
  assert.deepEqual(jsonl.filters, allFilters)
  assert.ok(jsonl.content.endsWith('\n'))
  const jsonlLines = jsonl.content.slice(0, -1).split('\n')
  assert.equal(jsonlLines.length, 22)
  assert.deepEqual(jsonlLines.map(line => JSON.parse(line)), base.events)
  assert.ok(jsonlLines.every(line => line.startsWith('{"id":') && line.endsWith('}')))
  assertNoLeakedMaterial(jsonl.content, 'jsonl replay export')
  // An empty JSONL export is an empty document, not a lone newline.
  const emptyJsonl = await exportReplay(f.stateRoot, 'alpha', 'jsonl', { now: exportedAt, kinds: ['lifecycle'] })
  assert.equal(emptyJsonl.content, '')
  assert.equal(emptyJsonl.eventCount, 0)
  assert.equal(emptyJsonl.totalMatched, 0)
  assert.equal(emptyJsonl.truncated, false)
  assert.equal(emptyJsonl.fileName, 'agent-teams-replay-alpha.jsonl')

  // Markdown export: metadata header followed by one readable line per event.
  const md = await exportReplay(f.stateRoot, 'alpha', 'markdown', { now: exportedAt })
  assert.equal(md.format, 'markdown')
  assert.equal(md.fileName, 'agent-teams-replay-alpha.md')
  assert.equal(md.mediaType, 'text/markdown; charset=utf-8')
  assert.equal(md.eventCount, 22)
  assert.equal(md.totalMatched, 22)
  assert.equal(md.truncated, false)
  assert.equal(md.generatedAt, exportedAt)
  assert.equal(md.teamId, 'alpha')
  assert.equal(md.lifecycleState, 'live')
  assert.deepEqual(md.filters, allFilters)
  const mdLines = md.content.split('\n')
  assert.equal(mdLines.length, 11 + 22 + 1)
  assert.equal(mdLines[10], '')
  assert.equal(mdLines[mdLines.length - 1], '')
  assert.deepEqual(mdLines.slice(0, 10), [
    '# AgentTeams replay — Alpha replay (alpha)',
    '',
    '- Generated: ' + iso(exportedAt),
    '- Lifecycle: live',
    '- Events: 22 of 22 matched',
    '- Kinds: all',
    '- From: any; To: any',
    '- Task: any; Member: any; Query: none',
    '',
    '## Timeline',
  ])
  const timeline = mdLines.slice(11, 33)
  assert.equal(timeline[0], '- ' + iso(NOW - 19 * DAY_MS) + ' — **task** `task.created` — Task t1 created: Completed work _(task t1)_')
  assert.equal(timeline[13 - 11], '- ' + iso(NOW - 18 * DAY_MS) + ' — **attempt** `attempt.recorded` — Task t1 attempt 1 is completed _(member alice; task t1; attempt 1)_')
  assert.equal(timeline[timeline.length - 1], '- ' + iso(NOW - 1000) + ' — **decision** `decision.updated` — Decision ' + base.events[base.events.length - 1].data.decisionId + ' is accepted (revision 2): Use postgres final _(member bob; task t1)_')
  for (const line of timeline) {
    assert.ok(line.startsWith('- '), 'timeline line must be a list item: ' + line)
    assert.ok(/^- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z — \*\*(task|attempt|decision|lifecycle|message|trace)\*\* `[a-z0-9_.:-]+` — .+/u.test(line), 'timeline line shape: ' + line)
  }
  assert.ok(md.content.includes('`attempt.recorded`'))
  assert.ok(md.content.includes('token=[REDACTED]'))
  assertNoLeakedMaterial(md.content, 'markdown replay export')

  // Filtered Markdown records active filters in the header and marks partial views.
  const filteredMd = await exportReplay(f.stateRoot, 'alpha', 'markdown', { now: exportedAt, kinds: ['message'], q: 'zebra' })
  assert.equal(filteredMd.eventCount, 1)
  assert.equal(filteredMd.totalMatched, 1)
  assert.equal(filteredMd.truncated, false)
  assert.deepEqual(filteredMd.filters, { kinds: ['message'], from: null, to: null, taskId: null, member: null, q: 'zebra' })
  assert.ok(filteredMd.content.startsWith('# AgentTeams replay — Alpha replay (alpha)\n'))
  assert.ok(filteredMd.content.includes('- Generated: ' + iso(exportedAt) + '\n'))
  assert.ok(filteredMd.content.includes('- Lifecycle: live\n'))
  assert.ok(filteredMd.content.includes('- Events: 1 of 1 matched\n'))
  assert.ok(filteredMd.content.includes('- Kinds: message\n'))
  assert.ok(filteredMd.content.includes('- From: any; To: any\n'))
  assert.ok(filteredMd.content.includes('- Task: any; Member: any; Query: zebra\n'))
  assert.ok(filteredMd.content.includes('- ' + iso(NOW - 3400) + ' — **message** `message.sent` — Message from alice to bob: Second file zebra message _(member alice)_\n'))
  // No-event Markdown says so explicitly instead of rendering an empty timeline.
  const emptyMd = await exportReplay(f.stateRoot, 'alpha', 'markdown', { now: exportedAt, member: 'nobody' })
  assert.equal(emptyMd.eventCount, 0)
  assert.equal(emptyMd.totalMatched, 0)
  assert.ok(emptyMd.content.includes('- Events: 0 of 0 matched\n'))
  assert.ok(emptyMd.content.includes('## Timeline\n\n_No events matched the filters._\n'))
  assert.equal(emptyMd.content.includes('**task**'), false)
  assert.equal(emptyMd.content.includes('`trace.'), false)
  // Window and text filters also apply to exports.
  const windowMd = await exportReplay(f.stateRoot, 'alpha', 'markdown', { now: exportedAt, from: NOW - 4000, to: NOW - 3500 })
  assert.equal(windowMd.eventCount, 9)
  assert.equal(windowMd.totalMatched, 9)
  assert.ok(windowMd.content.includes('- From: ' + iso(NOW - 4000) + '; To: ' + iso(NOW - 3500) + '\n'))
  assert.ok(!windowMd.content.includes('trace:') && windowMd.content.includes('`trace.tool`'))
})

test('replay fails closed and reports diagnostics when sources are missing, symlinked, unreadable or foreign', async t => {
  // Fresh team with no workspace directory and no traces directory: reads never create either.
  const f = fixture(t, 'replaydiag')
  await addTeam(f.stateRoot, 'delta')
  const fresh = await buildReplay(f.stateRoot, 'delta', { now: NOW + 100 })
  assert.equal(existsSync(join(f.stateRoot, 'delta', SHARED_WORKSPACE_DIR)), false, 'replay must not create the workspace directory')
  assert.deepEqual(fresh.counts, { task: 2, attempt: 1, decision: 0, lifecycle: 0, message: 0, trace: 0 })
  assert.deepEqual(fresh.diagnostics.trace, { available: false, recordsRead: 0, truncated: false, reason: 'trace directory does not exist' })
  assert.deepEqual(fresh.diagnostics.messages, { available: true, filesRead: 1, malformed: 0, truncated: false, skippedFiles: 0 })
  assert.deepEqual(fresh.diagnostics.workspace, { available: true })
  assert.deepEqual(fresh.diagnostics.lifecycleAudit, { available: true, events: 0 })
  assert.deepEqual(fresh.diagnostics.warnings, [])
  assert.deepEqual(fresh.events.map(event => event.id), ['task:t1:created', 'task:t1:status', 'attempt:t1:1'])
  assert.ok(fresh.events.every(event => event.kind !== 'trace'))
  // Markdown export on a team with no trace source stays usable and reports the same event count.
  const freshMd = await exportReplay(f.stateRoot, 'delta', 'markdown', { now: NOW + 100 })
  assert.equal(freshMd.eventCount, 3)
  assert.equal(freshMd.totalMatched, 3)
  assert.ok(freshMd.content.includes('- Events: 3 of 3 matched\n'))

  // A symlinked traces directory is refused rather than followed; the rest of the replay still works.
  const outside = fixture(t, 'replaydiag-outside')
  const outsideStore = new TraceStore({ dir: join(outside.stateRoot, 'traces') })
  await outsideStore.append({ kind: 'status', at: NOW - 500, status: 'ok', teamId: 'delta', state: 'running', memberId: 'alice' })
  assert.equal((await outsideStore.query({ teamId: 'delta' })).records.length, 1)
  symlinkSync(join(outside.stateRoot, 'traces'), join(f.stateRoot, 'traces'), 'junction')
  const linked = await buildReplay(f.stateRoot, 'delta', { now: NOW + 100 })
  assert.equal(linked.diagnostics.trace.available, false)
  assert.equal(linked.diagnostics.trace.recordsRead, 0)
  assert.equal(linked.diagnostics.trace.truncated, false)
  assert.match(String(linked.diagnostics.trace.reason), /symbolic link|not a directory/i)
  assert.equal(linked.counts.trace, 0)
  assert.ok(linked.diagnostics.warnings.some(warning => warning.includes('Trace source unavailable')), 'symlinked trace source must be surfaced as a warning')
  assert.equal(linked.total, 3)
  // Raw attempt capability from the trace store never reaches the result even when the source is foreign.
  assertNoLeakedMaterial(JSON.stringify(linked), 'symlinked replay diagnostics')

  // A regular file where the trace directory should be is not read as traces.
  unlinkSync(join(f.stateRoot, 'traces'))
  writeFileSync(join(f.stateRoot, 'traces'), 'not a directory')
  const fileTrace = await buildReplay(f.stateRoot, 'delta', { now: NOW + 100 })
  assert.equal(fileTrace.diagnostics.trace.available, false)
  assert.equal(fileTrace.counts.trace, 0)
  assert.ok(fileTrace.diagnostics.warnings.some(warning => warning.includes('Trace source unavailable')))
  unlinkSync(join(f.stateRoot, 'traces'))

  // A real traces directory holding only foreign-team records reports available but yields no foreign events.
  const realStore = new TraceStore({ dir: join(f.stateRoot, 'traces') })
  await realStore.append({ kind: 'tool', at: NOW - 400, status: 'ok', teamId: 'other', memberId: 'mallory', toolName: 'bash', attemptId: 'att-foreign-cap' })
  const foreignOnly = await buildReplay(f.stateRoot, 'delta', { now: NOW + 100 })
  assert.equal(foreignOnly.diagnostics.trace.available, true)
  assert.equal(foreignOnly.diagnostics.trace.recordsRead, 0)
  assert.equal(foreignOnly.diagnostics.trace.truncated, false)
  assert.equal(foreignOnly.counts.trace, 0)
  assert.deepEqual(foreignOnly.diagnostics.warnings, [])
  assert.equal(JSON.stringify(foreignOnly).includes('mallory'), false)
  assert.equal(JSON.stringify(foreignOnly).includes('att-foreign-cap'), false)
  // Adding a delta trace makes it appear alongside the foreign record without exposing the foreign one.
  await realStore.append({ kind: 'status', at: NOW - 300, status: 'ok', teamId: 'delta', state: 'running', durationMs: 4 })
  const withOwn = await buildReplay(f.stateRoot, 'delta', { now: NOW + 100 })
  assert.equal(withOwn.diagnostics.trace.available, true)
  assert.equal(withOwn.diagnostics.trace.recordsRead, 1)
  assert.equal(withOwn.counts.trace, 1)
  const traceEvent = withOwn.events.find(event => event.kind === 'trace')
  assert.equal(traceEvent.action, 'trace.status')
  assert.equal(traceEvent.data.state, 'running')
  assert.equal(traceEvent.data.durationMs, 4)
  assert.equal(JSON.stringify(withOwn).includes('mallory'), false)
  assert.equal(withOwn.events.filter(event => event.kind === 'trace').length, 1)

  // An explicit tracesDir option is resolved relative to the canonical state root; a directory without traces yields none.
  const elsewhere = fixture(t, 'replaydiag-elsewhere')
  const customStore = new TraceStore({ dir: join(elsewhere.stateRoot, 'traces') })
  await customStore.append({ kind: 'tool', at: NOW - 350, status: 'ok', teamId: 'delta', toolName: 'read' })
  const custom = await buildReplay(f.stateRoot, 'delta', { now: NOW + 100, tracesDir: join(elsewhere.stateRoot, 'traces') })
  assert.equal(custom.diagnostics.trace.available, true)
  assert.equal(custom.counts.trace, 1)
  assert.equal(custom.total, 4)
  assert.ok(custom.events.every(event => event.kind !== 'trace' || event.id !== 'trace:000000000001' || event.data.toolName === 'read'))
  assert.ok(custom.events.some(event => event.kind === 'trace' && event.data.toolName === 'read'))
})

/* -------------------------------------------------------------------------- */
/* Authenticated shared-workspace routes                                     */
/* -------------------------------------------------------------------------- */

function responseObject() {
  const chunks = []
  let status = 0
  let headers = {}
  const res = {
    writeHead(code, extra = {}) {
      status = code
      headers = { ...headers, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])) }
      return res
    },
    end(data) { if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data))) },
  }
  return {
    res,
    read() {
      const buffer = Buffer.concat(chunks)
      const text = buffer.toString('utf8')
      let json
      try { json = JSON.parse(text) } catch { json = undefined }
      return { status, headers, text, json, buffer }
    },
  }
}

async function invoke(handler, method, url, body, peer) {
  const req = Readable.from(body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  const holder = responseObject()
  await handler(req, holder.res, peer)
  return holder.read()
}

function sharedRouteHarness(f, overrides = {}) {
  let gate
  const routes = []
  const host = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate)
  const clock = { at: NOW }
  const warnings = []
  const targetCalls = []
  const defaultDeps = {
    resolveTeamTarget: async (sessionId, teamId) => {
      targetCalls.push([sessionId, teamId])
      return sessionId === 'captain-1' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined
    },
    now: () => clock.at,
    actor: 'route-owner',
    warn: message => warnings.push(message),
  }
  const deps = { ...defaultDeps, ...overrides }
  const dispose = registerSharedWorkspaceRoutes(host, deps)
  async function call(method, url, body, peer) {
    const parsed = new URL(url, 'http://localhost')
    const route = routes.find(candidate => candidate.path === parsed.pathname)
    assert.ok(route, 'registered shared route for ' + parsed.pathname)
    assert.equal(route.auth, 'required')
    assert.equal(route.kind, 'exact')
    return await invoke(route.handler, method, url, body, peer)
  }
  return { routes, host, call, setGate(next) { gate = next }, clock, warnings, targetCalls, deps, dispose }
}

function assertJsonResponse(r, status = 200) {
  assert.equal(r.status, status)
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(r.headers['cache-control'], 'no-store')
}

const PNG_FIXTURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
const SHARED_ROUTE_PATHS = [
  SHARED_WORKSPACE_ROUTE_PATH, SHARED_ARTIFACTS_ROUTE_PATH, SHARED_ARTIFACT_ROUTE_PATH, SHARED_ARTIFACT_PREVIEW_ROUTE_PATH,
  SHARED_HANDOFF_ROUTE_PATH, SHARED_REPLAY_ROUTE_PATH, SHARED_ACTIONS_ROUTE_PATH,
]

test('shared routes register behind authenticatedWebRoutes and fail closed on missing auth, guests and aborted peers', async t => {
  const f = fixture(t, 'routeauth')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha routes' })
  const rh = sharedRouteHarness(f)
  assert.equal(SHARED_WORKSPACE_ROUTE_PREFIX, '/plugins/dsh-agent-teams/shared')
  assert.deepEqual(rh.routes.map(route => route.path).sort(), [...SHARED_ROUTE_PATHS].sort())
  assert.equal(new Set(rh.routes.map(route => route.path)).size, 7)
  for (const route of rh.routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required')
    assert.equal(route.path.startsWith(SHARED_WORKSPACE_ROUTE_PREFIX + '/'), true)
    assert.equal(typeof route.handler, 'function')
  }
  const teamQuery = '?sessionId=captain-1&teamId=alpha'
  const requests = [
    ['GET', SHARED_WORKSPACE_ROUTE_PATH + teamQuery, undefined],
    ['GET', SHARED_ARTIFACTS_ROUTE_PATH + teamQuery, undefined],
    ['GET', SHARED_ARTIFACT_ROUTE_PATH + teamQuery + '&artifactId=a_0123456789ab', undefined],
    ['GET', SHARED_ARTIFACT_PREVIEW_ROUTE_PATH + teamQuery + '&artifactId=a_0123456789ab', undefined],
    ['GET', SHARED_HANDOFF_ROUTE_PATH + teamQuery, undefined],
    ['GET', SHARED_REPLAY_ROUTE_PATH + teamQuery, undefined],
    ['POST', SHARED_ACTIONS_ROUTE_PATH, { action: 'note_add', sessionId: 'captain-1', teamId: 'alpha', title: 'Denied', body: 'must not persist' }],
  ]

  rh.setGate(undefined)
  for (const [method, url, body] of requests) {
    const r = await rh.call(method, url, body)
    assert.equal(r.status, 503, method + ' ' + url)
    assert.equal(r.json.error, 'authentication unavailable')
    assert.equal(r.headers['cache-control'], 'no-store')
  }
  rh.setGate({ requestRejection: () => 401 })
  for (const [method, url, body] of requests) assert.equal((await rh.call(method, url, body)).status, 401, method + ' ' + url)
  rh.setGate({ requestRejection: () => 403 })
  for (const [method, url, body] of requests) assert.equal((await rh.call(method, url, body)).status, 403, method + ' ' + url)
  assert.equal(rh.targetCalls.length, 0, 'rejected requests never reach target resolution')
  assert.equal(existsSync(join(f.stateRoot, 'alpha', SHARED_WORKSPACE_DIR)), false, 'rejected requests never touch workspace storage')

  // Defense in depth inside each raw handler, independent of the wrapper gate.
  const rawRoutes = createSharedWorkspaceRoutes(rh.deps)
  const rawCall = async (method, url, body, peer) => {
    const route = rawRoutes.find(candidate => candidate.path === new URL(url, 'http://localhost').pathname)
    return await invoke(route.handler, method, url, body, peer)
  }
  for (const [method, url, body] of requests) {
    const guest = await rawCall(method, url, body, { principal: { kind: 'guest' } })
    assert.equal(guest.status, 403, method + ' ' + url)
    assertJsonResponse(guest, 403)
    assert.equal(guest.json.error, 'forbidden')
    assert.equal(guest.json.code, 'forbidden')
  }
  for (const kind of ['guest', 'member', 'service']) {
    const denied = await rawCall('POST', SHARED_ACTIONS_ROUTE_PATH, requests[6][2], { principal: { kind } })
    assertJsonResponse(denied, 403)
    assert.equal(denied.json.error, 'forbidden')
    assert.equal(denied.json.code, 'forbidden')
  }
  const aborted = new AbortController()
  aborted.abort()
  for (const [method, url, body] of requests) {
    const r = await rawCall(method, url, body, { principal: { kind: 'owner' }, signal: aborted.signal })
    assert.equal(r.status, 401, method + ' ' + url)
    assertJsonResponse(r, 401)
    assert.equal(r.json.error, 'unauthorized')
    assert.equal(r.json.code, 'unauthorized')
  }
  assert.equal(rh.targetCalls.length, 0, 'unauthorized peers never reach target resolution')
  assert.equal(existsSync(join(f.stateRoot, 'alpha', SHARED_WORKSPACE_DIR)), false, 'unauthorized peers never touch workspace storage')
  assert.deepEqual(rh.warnings, [])
  rh.dispose()
  rh.dispose()
})

test('shared routes: authenticated actions persist redacted notes, decisions and artifacts', async t => {
  const f = fixture(t, 'routeactions')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha routes' })
  const rh = sharedRouteHarness(f)
  const post = (body, peer = OWNER_PEER) => rh.call('POST', SHARED_ACTIONS_ROUTE_PATH, body, peer)
  const get = (path, params, peer = OWNER_PEER) => rh.call('GET', path + '?' + new URLSearchParams(params).toString(), undefined, peer)
  const base = { sessionId: 'captain-1', teamId: 'alpha' }

  // note_add: server clock and route actor apply; secrets are redacted before persistence.
  let r = await post({ action: 'note_add', ...base, title: 'Route note', body: 'Deploy token=routesecret12345 and more', tags: ['Ops', 'ops'] })
  assertJsonResponse(r)
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.lifecycleState, 'live')
  assert.equal(r.json.readOnly, false)
  assert.equal(r.json.workspaceRevision, 1)
  const note = r.json.note
  assert.match(note.id, SHARED_NOTE_ID_PATTERN)
  assert.equal(note.title, 'Route note')
  assert.equal(note.body, 'Deploy token=[REDACTED] and more')
  assert.deepEqual(note.tags, ['ops'])
  assert.equal(note.author, 'route-owner')
  assert.equal(note.revision, 1)
  assert.equal(note.createdAt, NOW)
  assert.equal(note.updatedAt, NOW)
  assert.equal(note.redacted, true)
  assert.ok(note.redactions >= 1)
  assert.deepEqual(note.history, [])
  assert.equal(r.text.includes('routesecret12345'), false)

  // note_edit: optimistic revision advances, stale revisions conflict without writing.
  rh.clock.at = NOW + 100
  r = await post({ action: 'note_edit', ...base, noteId: note.id, expectedRevision: 1, body: 'Updated runbook body' })
  assertJsonResponse(r)
  assert.equal(r.json.workspaceRevision, 2)
  assert.equal(r.json.note.id, note.id)
  assert.equal(r.json.note.title, 'Route note')
  assert.equal(r.json.note.body, 'Updated runbook body')
  assert.equal(r.json.note.revision, 2)
  assert.equal(r.json.note.updatedAt, NOW + 100)
  assert.equal(r.json.note.redacted, true, 'redaction history is cumulative')
  assert.equal(r.json.note.history.length, 1)
  assert.equal(r.json.note.history[0].revision, 1)
  assert.equal(r.json.note.history[0].body, 'Deploy token=[REDACTED] and more')
  r = await post({ action: 'note_edit', ...base, noteId: note.id, expectedRevision: 1, title: 'Stale overwrite' })
  assertJsonResponse(r, 409)
  assert.equal(r.json.code, 'revision_conflict')
  assert.equal(r.json.noteId, note.id)
  assert.equal(r.json.expectedRevision, 1)
  assert.equal(r.json.currentRevision, 2)
  assert.equal(typeof r.json.error, 'string')
  assert.ok(r.json.error.length > 0)

  // decision_add / decision_edit / supersede through the route surface.
  rh.clock.at = NOW + 200
  r = await post({ action: 'decision_add', ...base, title: 'Choose storage', body: 'Drafted with token=decroute12345', status: 'proposed' })
  assertJsonResponse(r)
  assert.equal(r.json.workspaceRevision, 3)
  const drafted = r.json.decision
  assert.match(drafted.id, SHARED_DECISION_ID_PATTERN)
  assert.equal(drafted.status, 'proposed')
  assert.equal(drafted.author, 'route-owner')
  assert.equal(drafted.body, 'Drafted with token=[REDACTED]')
  assert.equal(drafted.revision, 1)
  assert.equal(drafted.redacted, true)
  assert.equal(r.text.includes('decroute12345'), false)
  rh.clock.at = NOW + 300
  r = await post({ action: 'decision_edit', ...base, decisionId: drafted.id, expectedRevision: 1, status: 'accepted', title: 'Choose durable storage' })
  assertJsonResponse(r)
  assert.equal(r.json.workspaceRevision, 4)
  const accepted = r.json.decision
  assert.equal(accepted.id, drafted.id)
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.title, 'Choose durable storage')
  assert.equal(accepted.author, 'route-owner')
  assert.equal(accepted.decidedBy, 'route-owner')
  assert.equal(accepted.lastEditedBy, 'route-owner')
  assert.equal(accepted.revision, 2)
  assert.equal(accepted.updatedAt, NOW + 300)
  rh.clock.at = NOW + 350
  r = await post({ action: 'decision_add', ...base, title: 'Replace storage', body: 'Newer decision', status: 'accepted', supersedes: drafted.id })
  assertJsonResponse(r)
  assert.equal(r.json.workspaceRevision, 5)
  const replacement = r.json.decision
  assert.notEqual(replacement.id, drafted.id)
  assert.equal(replacement.status, 'accepted')
  assert.equal(replacement.supersedes, drafted.id)
  assert.equal(replacement.decidedBy, 'route-owner')
  // Editing an already superseded decision is refused and leaves the workspace revision untouched.
  r = await post({ action: 'decision_edit', ...base, decisionId: drafted.id, expectedRevision: 3, title: 'Rewrite history' })
  assertJsonResponse(r, 400)
  assert.equal(r.json.code, 'invalid_request')

  // artifact_add: text is redacted, hashed and persisted as a verified blob; duplicates are idempotent.
  rh.clock.at = NOW + 400
  const expectedText = '# Design\n\nToken=[REDACTED] rotated\n'
  const docPayload = { action: 'artifact_add', ...base, title: 'Design notes', kind: 'doc', mediaType: 'text/markdown', content: '# Design\n\nToken=artroute12345 rotated\n', fileName: 'design.md', description: 'Architecture overview', author: 'bob' }
  r = await post(docPayload)
  assertJsonResponse(r)
  assert.equal(r.json.artifactsRevision, 1)
  assert.equal(r.json.duplicate, false)
  const doc = r.json.artifact
  assert.match(doc.id, SHARED_ARTIFACT_ID_PATTERN)
  assert.equal(doc.kind, 'doc')
  assert.equal(doc.title, 'Design notes')
  assert.equal(doc.mediaType, 'text/markdown')
  assert.equal(doc.description, 'Architecture overview')
  assert.equal(doc.fileName, 'design.md')
  assert.equal(doc.author, 'bob')
  assert.equal(doc.size, Buffer.byteLength(expectedText, 'utf8'))
  assert.equal(doc.sha256, sha256Hex(Buffer.from(expectedText, 'utf8')))
  assert.equal(doc.redacted, true)
  assert.equal(doc.hasBlob, true)
  assert.equal(doc.createdAt, NOW + 400)
  assert.equal(r.text.includes('artroute12345'), false)
  r = await post(docPayload)
  assertJsonResponse(r)
  assert.equal(r.json.duplicate, true)
  assert.equal(r.json.artifact.id, doc.id)
  assert.equal(r.json.artifactsRevision, 1)
  assert.equal(r.json.artifact.sha256, doc.sha256)

  // Binary image artifact via base64, deduped blob storage and default file name.
  rh.clock.at = NOW + 450
  r = await post({ action: 'artifact_add', ...base, title: 'Diagram', kind: 'image', mediaType: 'image/png', contentBase64: PNG_FIXTURE.toString('base64'), author: 'alice' })
  assertJsonResponse(r)
  assert.equal(r.json.artifactsRevision, 2)
  assert.equal(r.json.duplicate, false)
  const image = r.json.artifact
  assert.match(image.id, SHARED_ARTIFACT_ID_PATTERN)
  assert.equal(image.kind, 'image')
  assert.equal(image.mediaType, 'image/png')
  assert.equal(image.size, PNG_FIXTURE.length)
  assert.equal(image.sha256, sha256Hex(PNG_FIXTURE))
  assert.equal(image.fileName, 'image-' + sha256Hex(PNG_FIXTURE).slice(0, 12) + '.png')
  assert.equal(image.author, 'alice')
  assert.equal(image.hasBlob, true)
  assert.equal(image.redacted, false)
  assert.equal(image.createdAt, NOW + 450)
  assert.equal(r.text.includes(PNG_FIXTURE.toString('base64')), false, 'upload bytes are not echoed back')

  // Commit evidence passes through nested commit metadata and is redacted and digest-bound without a blob.
  rh.clock.at = NOW + 500
  r = await post({ action: 'artifact_add', ...base, title: 'Merge evidence', kind: 'commit', commit: { sha: 'abcdef1234567', repo: 'org/repo', message: 'Merge pull request #7 token=commitroute12345' }, author: 'carol' })
  assertJsonResponse(r)
  assert.equal(r.json.artifactsRevision, 3)
  assert.equal(r.json.duplicate, false)
  const commit = r.json.artifact
  assert.match(commit.id, SHARED_ARTIFACT_ID_PATTERN)
  assert.equal(commit.kind, 'commit')
  assert.equal(commit.mediaType, 'application/vnd.agent-teams.commit+json')
  assert.equal(commit.hasBlob, false)
  assert.equal(commit.redacted, true)
  assert.equal(commit.author, 'carol')
  assert.equal(commit.commit.sha, 'abcdef1234567')
  assert.equal(commit.commit.repo, 'org/repo')
  assert.equal(commit.commit.message.includes('commitroute12345'), false)
  assert.match(commit.sha256, SHARED_SHA256_PATTERN)
  assert.ok(commit.size > 0)
  assert.equal(r.text.includes('commitroute12345'), false)
  assert.equal(r.text.includes('[REDACTED]'), true)

  // Effects are on disk, redacted, and no raw secret survives in any persisted index.
  const workspaceDir = join(f.stateRoot, 'alpha', SHARED_WORKSPACE_DIR)
  const rawIndex = readFileSync(join(workspaceDir, SHARED_WORKSPACE_FILE), 'utf8')
  const rawArtifacts = readFileSync(join(workspaceDir, SHARED_ARTIFACTS_FILE), 'utf8')
  for (const secret of ['routesecret12345', 'decroute12345', 'artroute12345', 'commitroute12345']) {
    assert.equal(rawIndex.includes(secret), false, 'workspace index must not contain ' + secret)
    assert.equal(rawArtifacts.includes(secret), false, 'artifact registry must not contain ' + secret)
  }
  assert.ok(rawIndex.includes('[REDACTED]'))
  assert.ok(rawArtifacts.includes('[REDACTED]'))
  assert.equal(JSON.parse(rawIndex).revision, 5)
  assert.equal(JSON.parse(rawArtifacts).revision, 3)
  assert.ok(existsSync(join(workspaceDir, SHARED_BLOB_DIR, doc.sha256)))
  assert.ok(existsSync(join(workspaceDir, SHARED_BLOB_DIR, image.sha256)))
  assert.deepEqual(readdirSync(join(workspaceDir, SHARED_BLOB_DIR)).sort(), [doc.sha256, image.sha256].sort())
  assert.equal(rawIndex.includes(image.id), false)

  // Read paths reflect the same committed state: superseded decision, updated note, and counts.
  rh.clock.at = NOW + 600
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, type: 'decision', status: 'superseded' })
  assertJsonResponse(r)
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, drafted.id)
  assert.equal(r.json.items[0].status, 'superseded')
  assert.equal(r.json.items[0].supersededBy, replacement.id)
  assert.equal(r.json.items[0].revision, 3)
  assert.equal(r.json.items[0].title, 'Choose durable storage')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, type: 'note', q: 'runbook' })
  assertJsonResponse(r)
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, note.id)
  assert.equal(r.json.items[0].revision, 2)
  assert.equal(r.json.items[0].body, 'Updated runbook body')
  assert.equal(r.json.items[0].redacted, true)
  assert.equal(r.text.includes('routesecret12345'), false)
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, base)
  assertJsonResponse(r)
  assert.equal(r.json.schema, 'agent-teams-artifact-list')
  assert.equal(r.json.total, 3)
  assert.equal(r.json.artifactsRevision, undefined)
  assert.deepEqual(r.json.items.map(item => item.id).sort(), [doc.id, image.id, commit.id].sort())
  assert.deepEqual(rh.warnings, [])
  assert.ok(rh.targetCalls.every(call => call[0] === 'captain-1'))
})

const OWNER_PEER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) })
function routeHarness(f) { return sharedRouteHarness(f) }

test('shared routes: action payloads and query parameters fail closed with stable domain errors', async t => {
  const f = fixture(t, 'routeinvalid')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha strict' })
  const rh = sharedRouteHarness(f)
  const post = (body, url = SHARED_ACTIONS_ROUTE_PATH, peer = OWNER_PEER) => rh.call('POST', url, body, peer)
  const get = (path, params, peer = OWNER_PEER) => rh.call('GET', path + '?' + new URLSearchParams(params).toString(), undefined, peer)
  const base = { sessionId: 'captain-1', teamId: 'alpha' }
  const expectError = (r, status, code, error) => {
    assertJsonResponse(r, status)
    assert.equal(r.json.code, code)
    if (error !== undefined) assert.equal(r.json.error, error)
  }

  // Method contracts are enforced before any target resolution or mutation.
  for (const [method, path, allow] of [
    ['POST', SHARED_WORKSPACE_ROUTE_PATH, 'GET'], ['DELETE', SHARED_ARTIFACTS_ROUTE_PATH, 'GET'], ['PUT', SHARED_ARTIFACT_ROUTE_PATH, 'GET'],
    ['POST', SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, 'GET'], ['POST', SHARED_HANDOFF_ROUTE_PATH, 'GET'], ['POST', SHARED_REPLAY_ROUTE_PATH, 'GET'], ['GET', SHARED_ACTIONS_ROUTE_PATH, 'POST'],
  ]) {
    const r = await rh.call(method, path, undefined, OWNER_PEER)
    expectError(r, 405, 'method_not_allowed', 'method not allowed')
    assert.equal(r.headers.allow, allow, method + ' ' + path)
  }

  // Action envelope validation.
  let r = await post({ action: 'note_add', ...base, title: 'Query smoke', body: 'x' }, SHARED_ACTIONS_ROUTE_PATH + '?x=1')
  expectError(r, 400, 'invalid_request', 'POST /actions does not accept query parameters; send all fields in the JSON body')
  r = await post('{not json')
  expectError(r, 400, 'invalid_request')
  assert.ok(r.json.error.includes('invalid JSON'))
  r = await post({})
  expectError(r, 400, 'invalid_request', 'action must be one of: note_add, note_edit, decision_add, decision_edit, artifact_add')
  r = await post({ action: 42, ...base })
  expectError(r, 400, 'invalid_request', 'action must be one of: note_add, note_edit, decision_add, decision_edit, artifact_add')
  r = await post({ action: 'note_delete', ...base })
  expectError(r, 400, 'invalid_request', 'action must be one of: note_add, note_edit, decision_add, decision_edit, artifact_add')
  r = await post({ action: 'note_add', ...base, title: 'Ok', body: 'Ok', bogus: true })
  expectError(r, 400, 'invalid_request', 'unexpected request field for action note_add: bogus')
  r = await post({ action: 'note_add', ...base, title: 'Ok', body: 'Ok', noteId: 'n_0123456789ab' })
  expectError(r, 400, 'invalid_request', 'unexpected request field for action note_add: noteId')
  r = await post({ action: 'decision_edit', ...base, decisionId: 'd_0123456789ab', expectedRevision: 1, supersedes: 'd_abcdef012345' })
  expectError(r, 400, 'invalid_request', 'unexpected request field for action decision_edit: supersedes')
  r = await post({ action: 'artifact_add', ...base, title: 'Doc', kind: 'doc', content: 'x', contentEncoding: 'base64' })
  expectError(r, 400, 'invalid_request', 'unexpected request field for action artifact_add: contentEncoding')

  // Body-size and field validation.
  r = await post(Buffer.alloc(2 * 1024 * 1024 + 10, 0x61))
  expectError(r, 413, 'invalid_request', 'request body is too large')
  r = await post({ action: 'note_add', ...base })
  expectError(r, 400, 'invalid_request')
  assert.deepEqual(r.json.field, 'title')
  r = await post({ action: 'note_add', ...base, title: 'Bad body type', body: 7 })
  expectError(r, 400, 'invalid_request')
  r = await post({ action: 'note_add', title: 'No session', body: 'x', teamId: 'alpha' })
  expectError(r, 400, 'invalid_request', 'sessionId is required and must be a string of at most 256 characters without control characters')
  for (const badSession of [42, '', 'x'.repeat(257), 'bad\u0001id']) {
    r = await post({ action: 'note_add', sessionId: badSession, teamId: 'alpha', title: 'No session', body: 'x' })
    expectError(r, 400, 'invalid_request', 'sessionId is required and must be a string of at most 256 characters without control characters')
  }
  for (const badTeam of [undefined, 7, '', 'x'.repeat(65), 'bad\u0001team']) {
    r = await post({ action: 'note_add', sessionId: 'captain-1', teamId: badTeam, title: 'No team', body: 'x' })
    expectError(r, 400, 'invalid_request', 'teamId is required and must be a non-empty string of at most 64 characters')
  }
  r = await post({ action: 'note_edit', ...base, expectedRevision: 1, title: 'No id' })
  expectError(r, 400, 'invalid_request', 'noteId is required and must be a string')
  assert.equal(r.json.field, 'noteId')
  r = await post({ action: 'note_edit', ...base, noteId: 99, expectedRevision: 1, title: 'Bad id' })
  expectError(r, 400, 'invalid_request', 'noteId is required and must be a string')
  r = await post({ action: 'decision_edit', ...base, expectedRevision: 1, title: 'No id' })
  expectError(r, 400, 'invalid_request', 'decisionId is required and must be a string')
  assert.equal(r.json.field, 'decisionId')
  r = await post({ action: 'note_edit', ...base, noteId: 'n_000000000000', expectedRevision: 1, title: 'Missing note' })
  expectError(r, 404, 'not_found')
  r = await post({ action: 'note_edit', ...base, noteId: 'not-an-id', expectedRevision: 1, title: 'Malformed id' })
  expectError(r, 400, 'invalid_request')
  r = await post({ action: 'decision_edit', ...base, decisionId: 'd_000000000000', expectedRevision: 1, title: 'Missing decision' })
  expectError(r, 404, 'not_found')

  // Artifact validation happens before any blob or registry write.
  r = await post({ action: 'artifact_add', ...base, title: 'Bad image', kind: 'image', mediaType: 'image/png', contentBase64: 'not-base64!' })
  expectError(r, 400, 'invalid_content')
  r = await post({ action: 'artifact_add', ...base, title: 'Bad text', kind: 'doc', content: 'bad\u0000text' })
  expectError(r, 400, 'invalid_content')
  r = await post({ action: 'artifact_add', ...base, title: 'SVG is not an allowed raster type', kind: 'image', mediaType: 'image/svg+xml', contentBase64: PNG_FIXTURE.toString('base64') })
  expectError(r, 415, 'unsupported_media_type')
  r = await post({ action: 'artifact_add', ...base, title: 'Traversal', kind: 'doc', fileName: '../escape.md', content: 'x' })
  expectError(r, 400, 'invalid_request')
  r = await post({ action: 'artifact_add', ...base, title: 'Bad commit', kind: 'commit', commit: { sha: 'not-a-sha' } })
  expectError(r, 400, 'invalid_request')

  // Target resolution failures and invalid ids surface as JSON domain errors, not internal failures.
  r = await post({ action: 'note_add', sessionId: 'intruder', teamId: 'alpha', title: 'Unknown session', body: 'x' })
  expectError(r, 404, 'team_not_found', 'team not found for this session')
  r = await post({ action: 'note_add', ...base, teamId: 'ghost', title: 'Ghost', body: 'x' })
  expectError(r, 404, 'team_not_found', 'team "ghost" does not exist')
  assert.equal(r.json.teamId, 'ghost')
  r = await post({ action: 'note_add', ...base, teamId: '../alpha', title: 'Traversal', body: 'x' })
  expectError(r, 400, 'invalid_request', 'team id is not valid')
  assert.equal(r.json.field, 'teamId')
  assert.equal(existsSync(join(f.stateRoot, 'alpha', SHARED_WORKSPACE_DIR)), false, 'no rejected request may create workspace storage')

  // Tenant id is normalized to its canonical lowercase on the route surface.
  r = await post({ action: 'note_add', sessionId: 'captain-1', teamId: 'ALPHA', title: 'Uppercase team', body: 'accepted' })
  assertJsonResponse(r)
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.workspaceRevision, 1)
  assert.equal(r.json.note.title, 'Uppercase team')
  assert.deepEqual(rh.warnings, [])
})

test('shared routes: reads serve search, artifacts, safe downloads, handoff and lifecycle-aware errors', async t => {
  const f = fixture(t, 'routereads')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha routes' })
  const seededNote = (await addNote(f.stateRoot, 'alpha', { title: 'Runbook', body: 'Restart procedure for workers token=readsecret12345', author: 'alice', tags: ['ops'] }, { now: NOW - 500 })).note
  const seededDecision = (await addDecision(f.stateRoot, 'alpha', { title: 'Use SQLite WAL', body: 'Durability first', status: 'accepted', author: 'bob' }, { now: NOW - 450 })).decision
  const seededDoc = (await addArtifact(f.stateRoot, 'alpha', { title: 'Readme', kind: 'doc', mediaType: 'text/markdown', content: '# Readme\n\nHello token=filesecret12345\n', fileName: 'README.md', description: 'Guide for operators', author: 'alice' }, { now: NOW - 400 })).artifact
  const seededReport = (await addArtifact(f.stateRoot, 'alpha', { title: 'Weekly report', kind: 'report', mediaType: 'text/plain', content: 'Weekly status all green', fileName: 'weekly report.txt', author: 'bob', member: 'child-a' }, { now: NOW - 350 })).artifact
  const seededImage = (await addArtifact(f.stateRoot, 'alpha', { title: 'Diagram', kind: 'image', mediaType: 'image/png', contentBase64: PNG_FIXTURE.toString('base64'), author: 'alice' }, { now: NOW - 300 })).artifact
  const rh = sharedRouteHarness(f)
  rh.clock.at = NOW + 600
  const get = (path, params, peer = OWNER_PEER) => rh.call('GET', path + '?' + new URLSearchParams(params).toString(), undefined, peer)
  const base = { sessionId: 'captain-1', teamId: 'alpha' }
  const expectError = (r, status, code, error) => {
    assertJsonResponse(r, status)
    assert.equal(r.json.code, code)
    if (error !== undefined) assert.equal(r.json.error, error)
  }

  // Shared query parser: required, unique, bounded, printable parameters only.
  let r = await get(SHARED_WORKSPACE_ROUTE_PATH, { teamId: 'alpha' })
  expectError(r, 400, 'invalid_request', 'missing required query parameter: sessionId')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { sessionId: 'captain-1' })
  expectError(r, 400, 'invalid_request', 'missing required query parameter: teamId')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, foo: 'bar' })
  expectError(r, 400, 'invalid_request', 'unexpected query parameter: foo')
  r = await rh.call('GET', SHARED_ARTIFACTS_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha&limit=1&limit=2', undefined, OWNER_PEER)
  expectError(r, 400, 'invalid_request')
  assert.ok(r.json.error.includes('duplicate query parameter'))
  for (const raw of ['sessionId=&teamId=alpha', 'sessionId=captain-1&teamId=alpha&q=a%00b', 'sessionId=' + 'x'.repeat(257) + '&teamId=alpha']) {
    r = await rh.call('GET', SHARED_WORKSPACE_ROUTE_PATH + '?' + raw, undefined, OWNER_PEER)
    expectError(r, 400, 'invalid_request')
    assert.ok(r.json.error.startsWith('invalid query parameter: '), r.json.error)
  }
  r = await get(SHARED_HANDOFF_ROUTE_PATH, { ...base, verbose: '1' })
  expectError(r, 400, 'invalid_request', 'unexpected query parameter: verbose')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, limit: '-1' })
  expectError(r, 400, 'invalid_request', 'limit must be a non-negative integer')
  assert.equal(r.json.field, 'limit')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, limit: 'abc' })
  expectError(r, 400, 'invalid_request', 'limit must be a non-negative integer')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, offset: '-1' })
  expectError(r, 400, 'invalid_request', 'offset must be a non-negative integer')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, limit: '0' })
  expectError(r, 400, 'invalid_request')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, limit: '101' })
  expectError(r, 400, 'invalid_request')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, type: 'bogus' })
  expectError(r, 400, 'invalid_request')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, q: 'x'.repeat(201) })
  expectError(r, 400, 'limit_exceeded')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, q: 'x'.repeat(257) })
  expectError(r, 400, 'invalid_request', 'invalid query parameter: q')
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, limit: '-2' })
  expectError(r, 400, 'invalid_request', 'limit must be a non-negative integer')
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, offset: 'nope' })
  expectError(r, 400, 'invalid_request', 'offset must be a non-negative integer')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, base)
  expectError(r, 400, 'invalid_request', 'missing required query parameter: artifactId')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id, download: 'yes' })
  expectError(r, 400, 'invalid_request', 'download must be one of 1, true, 0, false')
  assert.equal(r.json.field, 'download')

  // Workspace read view and search filters.
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, base)
  assertJsonResponse(r)
  assert.equal(r.json.schema, 'agent-teams-workspace-search')
  assert.equal(r.json.version, 1)
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.lifecycleState, 'live')
  assert.equal(r.json.readOnly, false)
  assert.equal(r.json.total, 2)
  assert.equal(r.json.limit, 20)
  assert.equal(r.json.offset, 0)
  assert.equal(r.json.counts.notes, 1)
  assert.equal(r.json.counts.decisions, 1)
  assert.equal(r.json.items.length, 2)
  const rawNote = r.json.items.find(item => item.type === 'note')
  const rawDecision = r.json.items.find(item => item.type === 'decision')
  assert.ok(rawNote)
  assert.ok(rawDecision)
  assert.equal(rawNote.id, seededNote.id)
  assert.equal(rawNote.title, 'Runbook')
  assert.equal(rawNote.author, 'alice')
  assert.deepEqual(rawNote.tags, ['ops'])
  assert.equal(rawNote.revision, 1)
  assert.equal(rawNote.redacted, true)
  assert.equal(rawNote.body, 'Restart procedure for workers token=[REDACTED]')
  assert.equal(rawDecision.id, seededDecision.id)
  assert.equal(rawDecision.status, 'accepted')
  assert.equal(rawDecision.author, 'bob')
  assert.equal(rawDecision.decidedBy, 'bob')
  assert.equal(r.text.includes('readsecret12345'), false)
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, base)
  assert.equal(r.json, r.json, 'sanity')

  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, q: 'runbook' })
  assertJsonResponse(r)
  assert.equal(r.json.total, 1)
  assert.equal(r.json.counts.notes, 1)
  assert.equal(r.json.counts.decisions, 0)
  assert.equal(r.json.items[0].type, 'note')
  assert.equal(r.json.items[0].id, seededNote.id)
  assert.equal(r.json.items[0].redacted, true)
  assert.equal(r.json.query.q, 'runbook')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, tag: 'OPS' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededNote.id)
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, type: 'decision' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededDecision.id)
  assert.equal(r.json.items[0].status, 'accepted')
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, type: 'note', status: 'accepted' })
  assert.equal(r.json.total, 0)
  assert.equal(r.json.counts.notes, 0)
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, author: 'BOB' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededDecision.id)
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, status: 'accepted', q: 'sqlite' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededDecision.id)
  r = await get(SHARED_WORKSPACE_ROUTE_PATH, { ...base, limit: '1', offset: '1' })
  assertJsonResponse(r)
  assert.equal(r.json.total, 2)
  assert.equal(r.json.limit, 1)
  assert.equal(r.json.offset, 1)
  assert.equal(r.json.items.length, 1)

  // Artifact listing filters and pagination.
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, base)
  assertJsonResponse(r)
  assert.equal(r.json.schema, 'agent-teams-artifact-list')
  assert.equal(r.json.version, 1)
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.lifecycleState, 'live')
  assert.equal(r.json.readOnly, false)
  assert.equal(r.json.total, 3)
  assert.deepEqual(r.json.items.map(item => item.id), [seededImage.id, seededReport.id, seededDoc.id])
  assert.equal(r.json.items.some(item => 'sha256' in item && typeof item.sha256 !== 'string'), false)
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, kind: 'report' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededReport.id)
  assert.equal(r.json.query.kind, 'report')
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, q: 'guide' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededDoc.id)
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, q: 'green' })
  assert.equal(r.json.total, 0)
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, author: 'alice' })
  expectError(r, 400, 'invalid_request', 'unexpected query parameter: author')
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, member: 'child-a' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.items[0].id, seededReport.id)
  r = await get(SHARED_ARTIFACTS_ROUTE_PATH, { ...base, limit: '1', offset: '1' })
  assert.equal(r.json.total, 3)
  assert.equal(r.json.limit, 1)
  assert.equal(r.json.items.length, 1)
  assert.equal(r.json.items[0].id, seededReport.id)

  // Artifact detail and preview views.
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id })
  assertJsonResponse(r)
  assert.equal(r.json.id, seededDoc.id)
  assert.equal(r.json.kind, 'doc')
  assert.equal(r.json.mediaType, 'text/markdown')
  assert.equal(r.json.fileName, 'README.md')
  assert.equal(r.json.description, 'Guide for operators')
  assert.equal(r.json.author, 'alice')
  assert.equal(r.json.redacted, true)
  assert.equal(r.json.sha256, seededDoc.sha256)
  assert.equal(r.json.download.disposition, 'attachment')
  assert.equal(r.json.download.nosniff, true)
  assert.equal(r.json.preview.type, 'text')
  assert.equal(r.json.preview.mediaType, 'text/markdown')
  assert.equal(r.json.preview.text, '# Readme\n\nHello token=[REDACTED]\n')
  assert.equal(r.json.preview.truncated, false)
  assert.equal(r.json.preview.totalChars, r.json.preview.text.length)
  assert.equal(r.text.includes('filesecret12345'), false)
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id, download: '0' })
  assertJsonResponse(r)
  assert.equal(r.json.id, seededDoc.id)
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id, download: 'false' })
  assertJsonResponse(r)
  assert.equal(r.json.id, seededDoc.id)
  r = await get(SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, { ...base, artifactId: seededImage.id })
  assertJsonResponse(r)
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.artifact.id, seededImage.id)
  assert.equal(r.json.preview.type, 'image')
  assert.equal(r.json.preview.omitted, undefined)
  assert.equal(r.json.preview.truncated, false)
  assert.equal(r.json.preview.bytes, PNG_FIXTURE.length)
  assert.equal(r.json.preview.dataUrl, 'data:image/png;base64,' + PNG_FIXTURE.toString('base64'))
  r = await get(SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, { ...base, artifactId: seededDoc.id })
  assert.equal(r.json.artifact.id, seededDoc.id)
  assert.equal(r.json.preview.type, 'text')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: 'a_000000000000' })
  expectError(r, 404, 'not_found')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: 'n_0123456789ab' })
  expectError(r, 400, 'invalid_request')
  r = await get(SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, { ...base, artifactId: 'a_000000000000' })
  expectError(r, 404, 'not_found')

  // Safe attachment downloads: verified bytes, exact headers, and no inline rendering.
  const expectedDoc = Buffer.from('# Readme\n\nHello token=[REDACTED]\n', 'utf8')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id, download: '1' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'text/markdown')
  assert.equal(r.headers['content-length'], String(expectedDoc.length))
  assert.equal(r.headers['content-disposition'], `attachment; filename="README.md"; filename*=UTF-8''README.md`)
  assert.equal(r.headers['cache-control'], 'private, no-store')
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; sandbox")
  assert.equal(r.buffer.equals(expectedDoc), true)
  assert.equal(r.text.includes('filesecret12345'), false)
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededReport.id, download: 'true' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'text/plain')
  assert.equal(r.headers['content-disposition'], `attachment; filename="weekly_report.txt"; filename*=UTF-8''weekly%20report.txt`)
  assert.equal(r.headers['cache-control'], 'private, no-store')
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; sandbox")
  assert.equal(r.text, 'Weekly status all green')
  assert.equal(r.headers['content-length'], String(Buffer.byteLength('Weekly status all green', 'utf8')))
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededImage.id, download: '1' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'image/png')
  assert.equal(r.headers['content-disposition'], `attachment; filename="image-${sha256Hex(PNG_FIXTURE).slice(0, 12)}.png"; filename*=UTF-8''image-${sha256Hex(PNG_FIXTURE).slice(0, 12)}.png`)
  assert.equal(r.buffer.equals(PNG_FIXTURE), true)
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: 'a_000000000000', download: '1' })
  expectError(r, 404, 'not_found')

  // Handoff view reflects the completed task, durable workspace counts and close-out guidance.
  r = await get(SHARED_HANDOFF_ROUTE_PATH, base)
  assertJsonResponse(r)
  assert.equal(r.json.schema, 'agent-teams-handoff')
  assert.equal(r.json.version, 1)
  assert.equal(r.json.teamId, 'alpha')
  assert.equal(r.json.teamName, 'Alpha routes')
  assert.equal(r.json.generatedAt, NOW + 600)
  assert.equal(r.json.lifecycleState, 'live')
  assert.equal(r.json.readOnly, false)
  assert.equal(r.json.counts.tasksTotal, 1)
  assert.equal(r.json.counts.completed, 1)
  assert.equal(r.json.counts.pending, 0)
  assert.equal(r.json.counts.failed, 0)
  assert.equal(r.json.counts.members, 1)
  assert.equal(r.json.counts.activeMembers, 1)
  assert.equal(r.json.counts.notes, 1)
  assert.equal(r.json.counts.decisions, 1)
  assert.equal(r.json.counts.artifacts, 3)
  assert.deepEqual(r.json.workspace, { available: true, notes: 1, decisions: 1, artifacts: 3, workspaceRevision: 2, artifactsRevision: 3 })
  assert.equal(r.json.done.length, 1)
  assert.equal(r.json.done[0].id, 't1')
  assert.equal(r.json.done[0].status, 'completed')
  assert.equal(r.json.done[0].excerpt, 'finished output')
  assert.deepEqual(r.json.open, [])
  assert.deepEqual(r.json.risks, [])
  assert.equal(r.json.next.length, 1)
  assert.equal(r.json.next[0].action, 'close_out')
  assert.equal(r.json.next[0].target, 'alpha')
  assert.equal(r.text.includes('att-secret-a1'), false, 'handoff never exposes raw attempt capability tokens')
  r = await get(SHARED_HANDOFF_ROUTE_PATH, { ...base, teamId: 'ghost' })
  expectError(r, 404, 'team_not_found', 'team "ghost" does not exist')
  r = await get(SHARED_HANDOFF_ROUTE_PATH, { ...base, teamId: '../alpha' })
  expectError(r, 400, 'invalid_request', 'team id is not valid')

  // Tampering with a stored blob is detected on every content-bearing read and never serves bytes.
  const docBlob = join(f.stateRoot, 'alpha', SHARED_WORKSPACE_DIR, SHARED_BLOB_DIR, seededDoc.sha256)
  writeFileSync(docBlob, Buffer.concat([expectedDoc, Buffer.from('tampered', 'utf8')]))
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id, download: '1' })
  expectError(r, 500, 'corrupt_store')
  assert.equal(r.buffer.includes(Buffer.from('# Readme')), false, 'corrupt artifact bytes must not be returned')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededDoc.id })
  expectError(r, 500, 'corrupt_store')
  r = await get(SHARED_ARTIFACT_PREVIEW_ROUTE_PATH, { ...base, artifactId: seededDoc.id })
  expectError(r, 500, 'corrupt_store')
  r = await get(SHARED_ARTIFACT_ROUTE_PATH, { ...base, artifactId: seededImage.id, download: '1' })
  assert.equal(r.status, 200, 'unrelated artifacts remain readable')
  assert.equal(r.buffer.equals(PNG_FIXTURE), true)
  assert.deepEqual(rh.warnings, [])
})

test('shared routes: replay pages, filters, validation and verified export downloads', async t => {
  const f = fixture(t, 'routereplay')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha routes' })
  await addNote(f.stateRoot, 'alpha', { title: 'Runbook', body: 'Restart procedure token=readsecret12345', author: 'alice' }, { now: NOW - 500 })
  const seededDecision = (await addDecision(f.stateRoot, 'alpha', { title: 'Use SQLite WAL', body: 'Durability first', status: 'accepted', author: 'bob' }, { now: NOW - 450 })).decision
  const rh = sharedRouteHarness(f)
  rh.clock.at = NOW + 600
  const get = (path, params, peer = OWNER_PEER) => rh.call('GET', path + '?' + new URLSearchParams(params).toString(), undefined, peer)
  const base = { sessionId: 'captain-1', teamId: 'alpha' }
  const replay = params => get(SHARED_REPLAY_ROUTE_PATH, { ...base, ...params })
  const expectError = (r, status, code, error) => {
    assertJsonResponse(r, status)
    assert.equal(r.json.code, code)
    if (error !== undefined) assert.equal(r.json.error, error)
  }

  // Default page: task lifecycle plus redacted attempt references and durable decisions; notes are not replay events.
  let r = await replay({})
  assertJsonResponse(r)
  const page = r.json
  assert.equal(page.schema, 'agent-teams-replay')
  assert.equal(page.version, 1)
  assert.equal(page.teamId, 'alpha')
  assert.equal(page.teamName, 'Alpha routes')
  assert.equal(page.lifecycleState, 'live')
  assert.equal(page.readOnly, false)
  assert.equal(page.generatedAt, NOW + 600)
  assert.equal(page.total, 4)
  assert.equal(page.offset, 0)
  assert.equal(page.limit, 100)
  assert.equal(page.hasMore, false)
  assert.deepEqual(page.filters, { kinds: null, from: null, to: null, taskId: null, member: null, q: null })
  assert.deepEqual(page.counts, { task: 2, attempt: 1, decision: 1, lifecycle: 0, message: 0, trace: 0 })
  assert.deepEqual(page.events.map(event => event.id), ['task:t1:created', 'task:t1:status', 'attempt:t1:1', 'decision:' + seededDecision.id + ':created'])
  assert.deepEqual(page.events.map(event => event.kind), ['task', 'task', 'attempt', 'decision'])
  assert.deepEqual(page.events.map(event => event.action), ['task.created', 'task.completed', 'attempt.recorded', 'decision.created'])
  const [createdEvent, statusEvent, attemptEvent, decisionEvent] = page.events
  assert.equal(createdEvent.at, NOW - 19 * DAY_MS)
  assert.equal(createdEvent.taskId, 't1')
  assert.equal(createdEvent.member, undefined)
  assert.equal(statusEvent.at, NOW - 18 * DAY_MS)
  assert.equal(statusEvent.member, 'alice')
  assert.equal(statusEvent.attempt, 1)
  assert.equal(attemptEvent.at, NOW - 18 * DAY_MS)
  assert.equal(attemptEvent.member, 'alice')
  assert.equal(attemptEvent.attempt, 1)
  assert.equal(attemptEvent.taskId, 't1')
  assert.equal(attemptEvent.summary, 'Task t1 attempt 1 is completed')
  assert.equal(attemptEvent.data.attemptRef, sha256Hex('att-secret-a1').slice(0, 12))
  assert.equal(Object.keys(attemptEvent.data).includes('attemptId'), false)
  assert.equal(Object.keys(attemptEvent.data).includes('handoffId'), false)
  assert.equal(decisionEvent.at, NOW - 450)
  assert.equal(decisionEvent.member, 'bob')
  assert.equal(decisionEvent.summary, 'Decision ' + seededDecision.id + ' created by bob: Use SQLite WAL')
  assert.equal(page.diagnostics.trace.available, false)
  assert.equal(page.diagnostics.trace.recordsRead, 0)
  assert.equal(page.diagnostics.trace.truncated, false)
  assert.equal(page.diagnostics.trace.reason, 'trace directory does not exist')
  assert.equal(page.diagnostics.messages.available, true)
  assert.equal(page.diagnostics.messages.filesRead, 1)
  assert.equal(page.diagnostics.messages.malformed, 0)
  assert.equal(page.diagnostics.messages.truncated, false)
  assert.equal(page.diagnostics.messages.skippedFiles, 0)
  assert.equal(page.diagnostics.workspace.available, true)
  assert.deepEqual(page.diagnostics.warnings, [])
  assertNoLeakedMaterial(r.text, 'default replay page')
  assert.equal(r.text.includes('Restart procedure'), false, 'workspace notes are served by the workspace route, not replayed')

  // Filters: kinds, member aliases, all-token query and inclusive time windows.
  r = await replay({ kinds: 'task,decision' })
  assertJsonResponse(r)
  assert.equal(r.json.total, 3)
  assert.deepEqual(r.json.filters.kinds, ['task', 'decision'])
  assert.deepEqual(r.json.counts, { task: 2, attempt: 0, decision: 1, lifecycle: 0, message: 0, trace: 0 })
  assert.deepEqual(r.json.events.map(event => event.id), ['task:t1:created', 'task:t1:status', 'decision:' + seededDecision.id + ':created'])
  r = await replay({ kinds: 'attempt', member: 'alice' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.events[0].id, 'attempt:t1:1')
  r = await replay({ kinds: 'attempt', member: 'child-a' })
  assert.equal(r.json.total, 1, 'member aliases map the member name to the child session id')
  assert.equal(r.json.filters.member, 'child-a')
  r = await replay({ kinds: 'attempt', member: 'child-b' })
  assert.equal(r.json.total, 0)
  r = await replay({ member: 'bob', q: 'sqlite' })
  assert.equal(r.json.total, 1)
  assert.equal(r.json.events[0].id, 'decision:' + seededDecision.id + ':created')
  r = await replay({ q: 'att-secret-a1' })
  assert.equal(r.json.total, 0, 'raw capability tokens are never searchable replay material')
  r = await replay({ q: 'sqlite durability' })
  assert.equal(r.json.total, 0)
  r = await replay({ q: 'sqlite' })
  assert.equal(r.json.total, 1)
  const isoFrom = new Date(NOW - 460).toISOString()
  const isoTo = new Date(NOW - 440).toISOString()
  r = await replay({ from: isoFrom, to: isoTo })
  assertJsonResponse(r)
  assert.equal(r.json.total, 1)
  assert.equal(r.json.events[0].id, 'decision:' + seededDecision.id + ':created')
  assert.equal(r.json.filters.from, NOW - 460)
  assert.equal(r.json.filters.to, NOW - 440)
  assert.equal(r.json.filters.from, Date.parse(isoFrom))
  r = await replay({ from: String(NOW - 450), to: String(NOW - 450) })
  assert.equal(r.json.total, 1, 'time window bounds are inclusive')
  assert.equal(r.json.events[0].id, 'decision:' + seededDecision.id + ':created')
  r = await replay({ from: String(NOW - 18 * DAY_MS), to: String(NOW - 18 * DAY_MS), kinds: 'task,attempt' })
  assert.equal(r.json.total, 2)
  assert.deepEqual(r.json.events.map(event => event.id), ['task:t1:status', 'attempt:t1:1'])
  r = await replay({ taskId: 't1', kinds: 'task' })
  assert.equal(r.json.total, 2)
  r = await replay({ taskId: 't1', kinds: 'decision' })
  assert.equal(r.json.total, 0)

  // Pagination keeps totals and counts global and slices only the returned page.
  r = await replay({ limit: '2' })
  assertJsonResponse(r)
  assert.equal(r.json.limit, 2)
  assert.equal(r.json.offset, 0)
  assert.equal(r.json.total, 4)
  assert.equal(r.json.hasMore, true)
  assert.deepEqual(r.json.events.map(event => event.id), ['task:t1:created', 'task:t1:status'])
  assert.equal(r.json.counts.task, 2)
  r = await replay({ limit: '2', offset: '2' })
  assertJsonResponse(r)
  assert.equal(r.json.offset, 2)
  assert.equal(r.json.hasMore, false)
  assert.deepEqual(r.json.events.map(event => event.id), ['attempt:t1:1', 'decision:' + seededDecision.id + ':created'])
  r = await replay({ limit: '500' })
  assertJsonResponse(r)
  assert.equal(r.json.limit, 500)
  assert.equal(r.json.events.length, 4)
  r = await replay({ offset: '4' })
  assertJsonResponse(r)
  assert.equal(r.json.total, 4)
  assert.deepEqual(r.json.events, [])
  assert.equal(r.json.hasMore, false)

  // Query validation: format, export-only options, kinds, time windows, numeric bounds and unknown params.
  r = await replay({ format: 'bogus' })
  expectError(r, 400, 'invalid_request', 'format must be one of page, json, jsonl, markdown')
  assert.equal(r.json.field, 'format')
  r = await replay({ format: 'json', limit: '10' })
  expectError(r, 400, 'invalid_request', 'limit and offset are only supported when format is page (or omitted)')
  assert.equal(r.json.field, 'limit')
  r = await replay({ format: 'jsonl', offset: '0' })
  expectError(r, 400, 'invalid_request', 'limit and offset are only supported when format is page (or omitted)')
  assert.equal(r.json.field, 'offset')
  r = await replay({ kinds: '' })
  expectError(r, 400, 'invalid_request', 'invalid query parameter: kinds')
  r = await get(SHARED_REPLAY_ROUTE_PATH, { ...base, format: 'page' })
  r = await rh.call('GET', SHARED_REPLAY_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha&kinds=%2C', undefined, OWNER_PEER)
  expectError(r, 400, 'invalid_request', 'kinds must be a comma-separated list of event kinds')
  assert.equal(r.json.field, 'kinds')
  r = await replay({ kinds: 'bogus' })
  expectError(r, 400, 'invalid_request')
  assert.ok(r.json.error.includes('bogus'))
  r = await replay({ kinds: 'task', from: 'abc' })
  expectError(r, 400, 'invalid_request', 'from must be epoch milliseconds or an ISO 8601 timestamp')
  assert.equal(r.json.field, 'from')
  r = await replay({ to: 'yesterday' })
  expectError(r, 400, 'invalid_request', 'to must be epoch milliseconds or an ISO 8601 timestamp')
  assert.equal(r.json.field, 'to')
  r = await replay({ from: String(NOW), to: String(NOW - 1) })
  expectError(r, 400, 'invalid_request', 'from must be less than or equal to to')
  r = await replay({ limit: 'abc' })
  expectError(r, 400, 'invalid_request', 'limit must be a non-negative integer')
  assert.equal(r.json.field, 'limit')
  r = await replay({ offset: '-1' })
  expectError(r, 400, 'invalid_request', 'offset must be a non-negative integer')
  assert.equal(r.json.field, 'offset')
  r = await replay({ limit: '0' })
  expectError(r, 400, 'invalid_request', 'limit must be an integer between 1 and 500')
  assert.equal(r.json.field, 'limit')
  r = await replay({ limit: '501' })
  expectError(r, 400, 'invalid_request', 'limit must be an integer between 1 and 500')
  r = await replay({ q: 'x'.repeat(201) })
  expectError(r, 400, 'limit_exceeded', 'q exceeds the 200 character limit')
  assert.equal(r.json.field, 'q')
  r = await replay({ q: 'x'.repeat(257) })
  expectError(r, 400, 'invalid_request', 'invalid query parameter: q')
  r = await replay({ tracesDir: '/tmp/elsewhere' })
  expectError(r, 400, 'invalid_request', 'unexpected query parameter: tracesDir')
  r = await replay({ teamId: 'ghost' })
  expectError(r, 404, 'team_not_found', 'team "ghost" does not exist')
  r = await replay({ teamId: '../alpha' })
  expectError(r, 400, 'invalid_request', 'team id is not valid')
  r = await replay({ sessionId: 'intruder' })
  expectError(r, 404, 'team_not_found', 'team not found for this session')

  // JSON export: attachment disposition, export envelope and full timeline identical to the page projection.
  r = await replay({ format: 'json' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(r.headers['content-disposition'], `attachment; filename="agent-teams-replay-alpha.json"; filename*=UTF-8''agent-teams-replay-alpha.json`)
  assert.equal(r.headers['cache-control'], 'private, no-store')
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.equal(r.headers['x-agent-teams-replay-events'], '4')
  assert.equal(r.headers['x-agent-teams-replay-truncated'], 'false')
  assert.equal(r.headers['content-length'], String(r.buffer.length))
  const exported = JSON.parse(r.text)
  assert.deepEqual(Object.keys(exported), ['schema', 'version', 'teamId', 'teamName', 'lifecycleState', 'readOnly', 'generatedAt', 'filters', 'totalMatched', 'eventCount', 'truncated', 'events', 'diagnostics'])
  assert.equal(exported.schema, 'agent-teams-replay-export')
  assert.equal(exported.version, 1)
  assert.equal(exported.teamId, 'alpha')
  assert.equal(exported.teamName, 'Alpha routes')
  assert.equal(exported.lifecycleState, 'live')
  assert.equal(exported.readOnly, false)
  assert.equal(exported.generatedAt, NOW + 600)
  assert.deepEqual(exported.filters, page.filters)
  assert.equal(exported.totalMatched, 4)
  assert.equal(exported.eventCount, 4)
  assert.equal(exported.truncated, false)
  assert.deepEqual(exported.events, page.events)
  assert.deepEqual(exported.diagnostics, page.diagnostics)
  assert.equal(r.text.endsWith('\n'), true)
  assertNoLeakedMaterial(r.text, 'json export')
  assert.equal(r.text.includes('[REDACTED]') && r.text.includes('readsecret12345'), false)

  // An explicit page format is the same JSON page as the default.
  r = await replay({ format: 'page', limit: '1' })
  assertJsonResponse(r)
  assert.equal(r.json.schema, 'agent-teams-replay')
  assert.equal(r.json.limit, 1)
  assert.equal(r.json.events.length, 1)
  assert.equal(r.json.events[0].id, 'task:t1:created')

  // Export filters are passed through and reflected in the envelope.
  r = await replay({ format: 'json', kinds: 'decision', from: String(NOW - 450), to: String(NOW - 450), q: 'sqlite' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['x-agent-teams-replay-events'], '1')
  assert.equal(r.headers['x-agent-teams-replay-truncated'], 'false')
  const filteredExport = JSON.parse(r.text)
  assert.deepEqual(filteredExport.filters, { kinds: ['decision'], from: NOW - 450, to: NOW - 450, taskId: null, member: null, q: 'sqlite' })
  assert.equal(filteredExport.totalMatched, 1)
  assert.equal(filteredExport.eventCount, 1)
  assert.equal(filteredExport.truncated, false)
  assert.deepEqual(filteredExport.events.map(event => event.id), ['decision:' + seededDecision.id + ':created'])

  // JSONL export: one JSON event per line with a trailing newline and NDJSON content type.
  r = await replay({ format: 'jsonl', kinds: 'task' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'application/x-ndjson; charset=utf-8')
  assert.equal(r.headers['content-disposition'], `attachment; filename="agent-teams-replay-alpha.jsonl"; filename*=UTF-8''agent-teams-replay-alpha.jsonl`)
  assert.equal(r.headers['cache-control'], 'private, no-store')
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.equal(r.headers['x-agent-teams-replay-events'], '2')
  assert.equal(r.headers['x-agent-teams-replay-truncated'], 'false')
  assert.equal(r.headers['content-length'], String(r.buffer.length))
  assert.equal(r.text.endsWith('\n'), true)
  const jsonlLines = r.text.slice(0, -1).split('\n')
  assert.equal(jsonlLines.length, 2)
  const exportedEvents = jsonlLines.map(line => JSON.parse(line))
  assert.deepEqual(exportedEvents, page.events.slice(0, 2))
  assert.deepEqual(exportedEvents.map(event => event.id), ['task:t1:created', 'task:t1:status'])
  assertNoLeakedMaterial(r.text, 'jsonl export')

  // Markdown export: bounded human timeline with filter metadata and a read-only-safe link-free body.
  r = await replay({ format: 'markdown', member: 'bob', q: 'sqlite' })
  assert.equal(r.status, 200)
  assert.equal(r.headers['content-type'], 'text/markdown; charset=utf-8')
  assert.equal(r.headers['content-disposition'], `attachment; filename="agent-teams-replay-alpha.md"; filename*=UTF-8''agent-teams-replay-alpha.md`)
  assert.equal(r.headers['cache-control'], 'private, no-store')
  assert.equal(r.headers['x-content-type-options'], 'nosniff')
  assert.equal(r.headers['x-agent-teams-replay-events'], '1')
  assert.equal(r.headers['x-agent-teams-replay-truncated'], 'false')
  assert.equal(r.headers['content-length'], String(r.buffer.length))
  assert.equal(r.text.endsWith('\n'), true)
  const mdLines = r.text.slice(0, -1).split('\n')
  assert.equal(mdLines[0], '# AgentTeams replay — Alpha routes (alpha)')
  assert.ok(mdLines.includes('- Generated: ' + new Date(NOW + 600).toISOString()))
  assert.ok(mdLines.includes('- Lifecycle: live'))
  assert.ok(mdLines.includes('- Events: 1 of 1 matched'))
  assert.ok(mdLines.includes('- Kinds: all'))
  assert.ok(mdLines.includes('- From: any; To: any'))
  assert.ok(mdLines.includes('- Task: any; Member: bob; Query: sqlite'))
  assert.ok(mdLines.includes('## Timeline'))
  assert.equal(mdLines[mdLines.length - 1], '- ' + new Date(NOW - 450).toISOString() + ' — **decision** `decision.created` — Decision ' + seededDecision.id + ' created by bob: Use SQLite WAL _(member bob)_')
  assert.equal(mdLines.length, 11 + 1)
  assertNoLeakedMaterial(r.text, 'markdown export')
  r = await replay({ format: 'markdown' })
  assert.equal(r.status, 200)
  assert.ok(r.text.includes('- Events: 4 of 4 matched'))
  assert.ok(r.text.includes('- Kinds: all'))
  assert.ok(r.text.includes('**task** `task.created` — Task t1 created: Completed work _(task t1)_'))
  assert.ok(r.text.includes('**attempt** `attempt.recorded` — Task t1 attempt 1 is completed _(member alice; task t1; attempt 1)_'))
  assertNoLeakedMaterial(r.text, 'full markdown export')
  assert.deepEqual(rh.warnings, [])
})

test('decisions: accepted and superseded statuses are immutable history once replaced', async (t) => {
  const f = fixture(t, 'decisionterminal')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha decisions' })
  const original = (await addDecision(f.stateRoot, 'alpha', { title: 'Use SQLite', body: 'Initial proposal', author: 'alice' }, { now: NOW, actor: 'alice' })).decision
  assert.equal(original.status, 'proposed')
  assert.equal(original.decidedBy, undefined)
  const accepted = (await editDecision(f.stateRoot, 'alpha', original.id, { expectedRevision: 1, status: 'accepted' }, { now: NOW + 10, actor: 'carol' })).decision
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.decidedBy, 'carol')
  assert.equal(accepted.lastEditedBy, 'carol')
  assert.equal(accepted.author, 'alice')
  assert.equal(accepted.revision, 2)
  // A caller cannot write the derived terminal status directly; only an accepted superseding decision sets it.
  await assert.rejects(editDecision(f.stateRoot, 'alpha', original.id, { expectedRevision: 2, status: 'superseded', title: 'Forged terminal state' }, { now: NOW + 20, actor: 'mallory' }), error => {
    assert.ok(error instanceof SharedWorkspaceError)
    assert.equal(error.code, 'invalid_request')
    assert.equal(error.status, 400)
    assert.deepEqual(error.details, { field: 'status' })
    assert.match(error.message, /status "superseded" is set only when an accepted decision supersedes another decision/)
    return true
  })
  const afterRejectedEdit = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision' })
  assert.equal(afterRejectedEdit.total, 1)
  assert.equal(afterRejectedEdit.items[0].status, 'accepted')
  assert.equal(afterRejectedEdit.items[0].title, 'Use SQLite')
  assert.equal(afterRejectedEdit.items[0].revision, 2)
  assert.equal(afterRejectedEdit.items[0].decidedBy, 'carol')
  const replacement = (await addDecision(f.stateRoot, 'alpha', { title: 'Use SQLite with WAL', body: 'Supersedes the first decision', status: 'accepted', supersedes: original.id }, { now: NOW + 30, actor: 'dave' })).decision
  assert.equal(replacement.status, 'accepted')
  assert.equal(replacement.author, 'dave')
  assert.equal(replacement.decidedBy, 'dave')
  assert.equal(replacement.supersedes, original.id)
  const snapshot = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', status: 'superseded' })
  assert.equal(snapshot.total, 1)
  const superseded = snapshot.items[0]
  assert.equal(superseded.id, original.id)
  assert.equal(superseded.status, 'superseded')
  assert.equal(superseded.revision, 3)
  assert.equal(superseded.updatedAt, NOW + 30)
  assert.equal(superseded.supersededBy, replacement.id)
  assert.equal(superseded.decidedBy, 'carol')
  // Superseded decisions are frozen audit history: title/body/status/task edits are refused even with the current revision.
  for (const change of [{ title: 'Rewritten history' }, { body: 'Edited after replacement' }, { status: 'accepted' }, { status: 'proposed' }, { taskId: null }, { title: 'Stale revision', expectedRevision: 2 }]) {
    await assert.rejects(editDecision(f.stateRoot, 'alpha', original.id, { expectedRevision: 3, ...change }, { now: NOW + 40, actor: 'mallory' }), error => {
      assert.ok(error instanceof SharedWorkspaceError)
      assert.equal(error.code, 'invalid_request')
      assert.equal(error.status, 400)
      assert.deepEqual(error.details, { decisionId: original.id })
      assert.equal(error.message, 'decision ' + original.id + ' is superseded and cannot be edited')
      return true
    })
  }
  const finalView = await searchWorkspace(f.stateRoot, 'alpha', { type: 'decision', status: 'superseded' })
  assert.equal(finalView.total, 1)
  assert.equal(finalView.items[0].title, 'Use SQLite', 'title must stay unchanged after refused edits')
  assert.equal(finalView.items[0].status, 'superseded')
  assert.equal(finalView.items[0].revision, 3)
  assert.equal(finalView.items[0].supersededBy, replacement.id)
  // The replacement accepted decision remains editable; refusing the terminal record does not freeze the chain head.
  const revised = (await editDecision(f.stateRoot, 'alpha', replacement.id, { expectedRevision: 1, body: 'Now with WAL checkpoint tuning', status: 'rejected' }, { now: NOW + 50, actor: 'erin' })).decision
  assert.equal(revised.status, 'rejected')
  assert.equal(revised.decidedBy, 'erin')
  assert.equal(revised.revision, 2)
  assert.equal(revised.supersedes, original.id)
})

