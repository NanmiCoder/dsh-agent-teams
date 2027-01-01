// t1 lifecycle, trash, purge, retention and storage core + authenticated route contract.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync as fsRename, readdirSync, symlinkSync, lstatSync, utimesSync, statSync } from 'node:fs'
import { rm as fsRm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  DAY_MS, PURGE_PREVIEW_TTL_MS, RETENTION_DEFAULT_DAYS, RETENTION_PRESETS, MAX_TOMBSTONES, LifecycleError,
  renameTeam, setTeamPinned, archiveTeam, trashTeam, restoreTeam, getTeamLifecycle, locateLifecycleTeam,
  inspectTeamActivity, assertValidTeamId, normalizeTeamName, validateRetentionDays, normalizePurgePolicy,
  getRetentionPolicy, setRetentionPolicy, selectRetentionCandidates, previewRetention, runRetention,
  previewPurge, confirmPurge, resumePurge, recoverPendingPurges, getStorageDashboard, readLifecycleAudit,
} from '../lib/team-lifecycle.js'
import {
  registerLifecycleRoutes, createLifecycleRoutes, LIFECYCLE_ROUTE_PREFIX,
  LIFECYCLE_TEAM_ROUTE_PATH, LIFECYCLE_STORAGE_ROUTE_PATH, LIFECYCLE_RETENTION_ROUTE_PATH, LIFECYCLE_ACTIONS_ROUTE_PATH,
} from '../lib/lifecycle-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir, readTeam } from '../lib/state.js'
import { canonicalTeamWorkspace } from '../lib/workspace-identity.js'

const NOW = 1_900_000_000_000
const createHashHex = value => createHash('sha256').update(value).digest('hex')
const SECRET_SUBJECT = 'TOP-SECRET-TASK-SUBJECT'
const SECRET_OUTPUT = 'TOP-SECRET-TASK-OUTPUT'
const SECRET_MESSAGE = 'TOP-SECRET-INBOX-MESSAGE'

function fixture(t, label) {
  const workspace = canonicalTeamWorkspace(mkdtempSync(join(tmpdir(), 'agent-t1-' + label + '-')))
  const stateRoot = join(workspace, '.agent-teams')
  mkdirSync(stateRoot, { recursive: true })
  const outside = mkdtempSync(join(tmpdir(), 'agent-t1-outside-'))
  writeFileSync(join(outside, 'keep.txt'), 'OUTSIDE-DATA-MUST-SURVIVE')
  t.after(() => {
    try { rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ }
    try { rmSync(outside, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ }
  })
  return { workspace, stateRoot, outside }
}

function makeTeam(id, overrides = {}) {
  const base = {
    id, name: 'Team ' + id, captainSessionId: 'captain-1', createdAt: NOW - 20 * DAY_MS, phase: 'running', taskSeq: 1,
    members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: NOW - 20 * DAY_MS, status: 'idle' }],
    tasks: [{ id: 't1', subject: SECRET_SUBJECT, status: 'completed', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: NOW - 19 * DAY_MS, updatedAt: NOW - 18 * DAY_MS, completedAt: NOW - 18 * DAY_MS, output: SECRET_OUTPUT }],
  }
  return { ...base, ...overrides }
}

async function addTeam(stateRoot, id, overrides = {}) {
  const team = makeTeam(id, overrides)
  await createTeamDir(stateRoot, team)
  mkdirSync(join(stateRoot, id, 'inbox'), { recursive: true })
  writeFileSync(join(stateRoot, id, 'inbox', 'messages.jsonl'), JSON.stringify({ from: 'captain', to: 'alice', content: SECRET_MESSAGE + ' ' + id }) + '\n')
  mkdirSync(join(stateRoot, id, 'history'), { recursive: true })
  writeFileSync(join(stateRoot, id, 'history', 'notes.md'), 'PRIVATE NOTES ' + id)
  return team
}

function readIndex(stateRoot) {
  return JSON.parse(readFileSync(join(stateRoot, '.lifecycle', 'records.json'), 'utf8'))
}

function readAuditRaw(stateRoot) {
  const lines = readFileSync(join(stateRoot, '.lifecycle', 'audit.jsonl'), 'utf8').split('\n').filter(line => line.trim() !== '')
  return lines.map(line => JSON.parse(line))
}

async function expectLifecycleError(promise, code, status) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof LifecycleError, 'expected LifecycleError, got ' + String(error))
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  })
}

function busyError(code) {
  return Object.assign(new Error('simulated ' + code), { code })
}

test('rename changes only the display name, keeps id/data/history, is idempotent and audited', async (t) => {
  const f = fixture(t, 'rename')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const inboxBefore = readFileSync(join(f.stateRoot, 'alpha', 'inbox', 'messages.jsonl'), 'utf8')
  const notesBefore = readFileSync(join(f.stateRoot, 'alpha', 'history', 'notes.md'), 'utf8')
  const first = await renameTeam(f.stateRoot, 'alpha', '  Beta Display  ', { now: NOW, actor: 'tester' })
  assert.equal(first.ok, true)
  assert.equal(first.action, 'rename')
  assert.equal(first.changed, true)
  assert.equal(first.teamId, 'alpha')
  assert.equal(first.team.name, 'Beta Display')
  assert.equal(first.team.state, 'live')
  assert.ok(existsSync(join(f.stateRoot, 'alpha', 'team.json')))
  assert.equal((await readTeam(f.stateRoot, 'alpha')).name, 'Beta Display')
  assert.equal(readFileSync(join(f.stateRoot, 'alpha', 'inbox', 'messages.jsonl'), 'utf8'), inboxBefore)
  assert.equal(readFileSync(join(f.stateRoot, 'alpha', 'history', 'notes.md'), 'utf8'), notesBefore)
  const again = await renameTeam(f.stateRoot, 'alpha', 'Beta Display', { now: NOW + 1, actor: 'tester' })
  assert.equal(again.changed, false)
  const record = readIndex(f.stateRoot).teams.alpha
  assert.equal(record.originalName, 'Alpha')
  assert.equal(record.renamedAt, NOW)
  const events = (await readLifecycleAudit(f.stateRoot)).filter(event => event.teamId === 'alpha' && event.action === 'rename')
  assert.equal(events.length, 1)
  assert.equal(events[0].actor, 'tester')
  assert.equal(events[0].details.fromName, 'Alpha')
  assert.equal(events[0].details.toName, 'Beta Display')
  await expectLifecycleError(renameTeam(f.stateRoot, 'alpha', '   ', { now: NOW }), 'invalid_name', 400)
  await expectLifecycleError(renameTeam(f.stateRoot, 'alpha', 'x'.repeat(121), { now: NOW }), 'invalid_name', 400)
  await expectLifecycleError(renameTeam(f.stateRoot, 'alpha', 'bad\u0007name', { now: NOW }), 'invalid_name', 400)
  await expectLifecycleError(renameTeam(f.stateRoot, 'missing', 'Name', { now: NOW }), 'team_not_found', 404)
  assert.equal(normalizeTeamName('  kept  '), 'kept')
})

test('pin and unpin are metadata-only, idempotent and never rewrite team data or history', async (t) => {
  const f = fixture(t, 'pin')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const teamBefore = readFileSync(join(f.stateRoot, 'alpha', 'team.json'), 'utf8')
  const inboxBefore = readFileSync(join(f.stateRoot, 'alpha', 'inbox', 'messages.jsonl'), 'utf8')
  const pinned = await setTeamPinned(f.stateRoot, 'alpha', true, { now: NOW, actor: 'tester' })
  assert.equal(pinned.action, 'pin')
  assert.equal(pinned.changed, true)
  assert.equal(pinned.team.pinned, true)
  assert.equal(pinned.team.state, 'live')
  assert.equal(readFileSync(join(f.stateRoot, 'alpha', 'team.json'), 'utf8'), teamBefore)
  assert.equal(readFileSync(join(f.stateRoot, 'alpha', 'inbox', 'messages.jsonl'), 'utf8'), inboxBefore)
  const again = await setTeamPinned(f.stateRoot, 'alpha', true, { now: NOW + 5 })
  assert.equal(again.changed, false)
  assert.equal(readIndex(f.stateRoot).teams.alpha.pinnedAt, NOW)
  const unpinned = await setTeamPinned(f.stateRoot, 'alpha', false, { now: NOW + 10 })
  assert.equal(unpinned.action, 'unpin')
  assert.equal(unpinned.changed, true)
  assert.equal(unpinned.team.pinned, false)
  assert.equal(readIndex(f.stateRoot).teams.alpha.pinnedAt, undefined)
  assert.equal(readFileSync(join(f.stateRoot, 'alpha', 'team.json'), 'utf8'), teamBefore)
  const events = (await readLifecycleAudit(f.stateRoot)).filter(event => event.teamId === 'alpha').map(event => event.action)
  assert.deepEqual(events, ['pin', 'unpin'])
  await expectLifecycleError(setTeamPinned(f.stateRoot, 'missing', true, { now: NOW }), 'team_not_found', 404)
})

test('archive, trash and restore refuse active/running/in-use teams and preserve all history', async (t) => {
  const f = fixture(t, 'moves')
  await addTeam(f.stateRoot, 'working', { members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: NOW - 20 * DAY_MS, status: 'working' }] })
  await addTeam(f.stateRoot, 'inflight', { tasks: [{ id: 't1', subject: 'Running task', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: NOW - DAY_MS, updatedAt: NOW - DAY_MS }] })
  await addTeam(f.stateRoot, 'queued', { tasks: [{ id: 't1', subject: 'Queued task', status: 'pending', dependencies: [], createdAt: NOW - DAY_MS, updatedAt: NOW - DAY_MS }] })
  for (const id of ['working', 'inflight', 'queued']) {
    await expectLifecycleError(archiveTeam(f.stateRoot, id, { now: NOW }), 'team_active', 409)
    await expectLifecycleError(trashTeam(f.stateRoot, id, 'test', { now: NOW }), 'team_active', 409)
    assert.ok(existsSync(join(f.stateRoot, id, 'team.json')), id + ' stays live')
    assert.equal((await locateLifecycleTeam(f.stateRoot, id)).state, 'live')
  }
  let hookCalls = []
  const hook = (teamId, root) => { hookCalls.push([teamId, root]); return teamId === 'hooky' }
  await addTeam(f.stateRoot, 'hooky')
  await expectLifecycleError(archiveTeam(f.stateRoot, 'hooky', { now: NOW, isTeamActive: hook }), 'team_active', 409)
  await expectLifecycleError(trashTeam(f.stateRoot, 'hooky', undefined, { now: NOW, isTeamActive: hook }), 'team_active', 409)
  assert.equal(hookCalls.length, 2)
  assert.ok(existsSync(join(f.stateRoot, 'hooky', 'team.json')))
  await expectLifecycleError(archiveTeam(f.stateRoot, 'hooky', { now: NOW, isTeamActive: () => { throw new Error('runtime unreachable') } }), 'in_use_or_locked', 409)
  await expectLifecycleError(trashTeam(f.stateRoot, 'hooky', undefined, { now: NOW, isTeamActive: () => { throw new Error('runtime unreachable') } }), 'in_use_or_locked', 409)
  assert.ok(existsSync(join(f.stateRoot, 'hooky', 'team.json')))
  const busy = await inspectTeamActivity(makeTeam('working', { members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: NOW, status: 'working' }] }))
  assert.equal(busy.active, true)
  assert.deepEqual(busy.reasons, ['member:working:alice'])
  assert.equal((await inspectTeamActivity(makeTeam('idle'))).active, false)

  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const inboxBefore = readFileSync(join(f.stateRoot, 'alpha', 'inbox', 'messages.jsonl'), 'utf8')
  const notesBefore = readFileSync(join(f.stateRoot, 'alpha', 'history', 'notes.md'), 'utf8')
  const archived = await archiveTeam(f.stateRoot, 'alpha', { now: NOW, actor: 'tester' })
  assert.equal(archived.action, 'archive')
  assert.equal(archived.changed, true)
  assert.equal(archived.team.state, 'archived')
  assert.equal(archived.team.location, 'archive/alpha')
  assert.equal(existsSync(join(f.stateRoot, 'alpha')), false)
  assert.ok(existsSync(join(f.stateRoot, 'archive', 'alpha', 'team.json')))
  assert.equal(readFileSync(join(f.stateRoot, 'archive', 'alpha', 'inbox', 'messages.jsonl'), 'utf8'), inboxBefore)
  assert.equal(readFileSync(join(f.stateRoot, 'archive', 'alpha', 'history', 'notes.md'), 'utf8'), notesBefore)
  assert.equal((await locateLifecycleTeam(f.stateRoot, 'alpha')).state, 'archived')
  const archivedAgain = await archiveTeam(f.stateRoot, 'alpha', { now: NOW + 50 })
  assert.equal(archivedAgain.changed, false)
  assert.equal(readIndex(f.stateRoot).teams.alpha.archivedAt, NOW)
  assert.equal((await renameTeam(f.stateRoot, 'alpha', 'Alpha Archived', { now: NOW + 60 })).team.name, 'Alpha Archived')
  assert.ok(existsSync(join(f.stateRoot, 'archive', 'alpha', 'team.json')))

  const toTrash = await trashTeam(f.stateRoot, 'alpha', '  old project  ', { now: NOW + 100 })
  assert.equal(toTrash.changed, true)
  assert.equal(toTrash.team.state, 'trash')
  assert.equal(toTrash.team.location, '.lifecycle/trash/alpha')
  assert.equal(toTrash.team.trashOrigin, 'archived')
  assert.equal(toTrash.team.trashReason, 'old project')
  assert.equal(toTrash.team.trashedAt, NOW + 100)
  assert.equal(toTrash.team.purgeAfterAt, NOW + 100 + RETENTION_DEFAULT_DAYS * DAY_MS)
  assert.equal(toTrash.team.active, false)
  assert.equal(existsSync(join(f.stateRoot, 'archive', 'alpha')), false)
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'alpha', 'team.json')))
  assert.ok(toTrash.team.bytes > 0 && toTrash.team.files >= 3)
  const trashAgain = await trashTeam(f.stateRoot, 'alpha', 'ignored', { now: NOW + 200 })
  assert.equal(trashAgain.changed, false)
  assert.equal(trashAgain.team.trashedAt, NOW + 100)
  assert.equal(trashAgain.team.trashReason, 'old project')
  await expectLifecycleError(renameTeam(f.stateRoot, 'alpha', 'Nope', { now: NOW + 200 }), 'illegal_state', 409)
  await expectLifecycleError(archiveTeam(f.stateRoot, 'alpha', { now: NOW + 200 }), 'illegal_state', 409)

  // Separate clean round-trips: archived -> restore unarchives to live.
  await addTeam(f.stateRoot, 'round')
  await archiveTeam(f.stateRoot, 'round', { now: NOW })
  const unarchived = await restoreTeam(f.stateRoot, 'round', { now: NOW + 1 })
  assert.equal(unarchived.changed, true)
  assert.equal(unarchived.team.state, 'live')
  assert.ok(existsSync(join(f.stateRoot, 'round', 'team.json')))
  assert.equal((await restoreTeam(f.stateRoot, 'round', { now: NOW + 2 })).changed, false)
  await archiveTeam(f.stateRoot, 'round', { now: NOW + 3 })
  await trashTeam(f.stateRoot, 'round', 'from archive', { now: NOW + 4 })
  const backToArchive = await restoreTeam(f.stateRoot, 'round', { now: NOW + 5 })
  assert.equal(backToArchive.changed, true)
  assert.equal(backToArchive.team.state, 'archived')
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'round')), false)
  assert.ok(existsSync(join(f.stateRoot, 'archive', 'round', 'team.json')))

  // Live round-trip restores original content byte for byte.
  await addTeam(f.stateRoot, 'beta')
  const betaInbox = readFileSync(join(f.stateRoot, 'beta', 'inbox', 'messages.jsonl'), 'utf8')
  await trashTeam(f.stateRoot, 'beta', 'tmp', { now: NOW })
  const restored = await restoreTeam(f.stateRoot, 'beta', { now: NOW + 1 })
  assert.equal(restored.changed, true)
  assert.equal(restored.team.state, 'live')
  assert.equal(restored.team.trashReason, undefined)
  assert.equal(readFileSync(join(f.stateRoot, 'beta', 'inbox', 'messages.jsonl'), 'utf8'), betaInbox)
  assert.equal((await restoreTeam(f.stateRoot, 'beta', { now: NOW + 2 })).changed, false)
  const auditForBeta = (await readLifecycleAudit(f.stateRoot)).filter(event => event.teamId === 'beta').map(event => event.action)
  assert.deepEqual(auditForBeta, ['trash', 'restore'])

  // Restore never overwrites an existing live team with the same id.
  await addTeam(f.stateRoot, 'gamma')
  await trashTeam(f.stateRoot, 'gamma', 'first copy', { now: NOW })
  await addTeam(f.stateRoot, 'gamma', { name: 'Gamma Recreated' })
  await expectLifecycleError(restoreTeam(f.stateRoot, 'gamma', { now: NOW + 1 }), 'conflict', 409)
  assert.equal((await readTeam(f.stateRoot, 'gamma')).name, 'Gamma Recreated')
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'gamma', 'team.json')))

  // Locked or failing moves never lose or relocate the team.
  await addTeam(f.stateRoot, 'locked')
  await expectLifecycleError(trashTeam(f.stateRoot, 'locked', undefined, { now: NOW, io: { rename: async () => { throw busyError('EBUSY') } } }), 'in_use_or_locked', 409)
  // archiveTeam delegates the real directory rename to state.archiveTeamDir (rollback + displaced-archive handling), so it does not take the injected io. Its refusal modes are covered in the containers test.
  assert.ok(existsSync(join(f.stateRoot, 'locked', 'team.json')))
  assert.equal((await locateLifecycleTeam(f.stateRoot, 'locked')).state, 'live')
  assert.equal(readIndex(f.stateRoot).teams.locked?.state, undefined)
})

test('purge requires trash, quiescence, a fresh preview, matching token and explicit confirmation', async (t) => {
  const f = fixture(t, 'purge')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha', profile: { name: 'template:review-team' } })
  // Simulated reusable template registry living outside the team's data directory.
  mkdirSync(join(f.workspace, 'templates'), { recursive: true })
  writeFileSync(join(f.workspace, 'templates', 'review-team.json'), '{"id":"review-team"}')
  const livePreview = await previewPurge(f.stateRoot, 'alpha', undefined, { now: NOW })
  assert.equal(livePreview.ok, true)
  assert.equal(livePreview.eligible, false)
  assert.equal(livePreview.refusal.code, 'not_in_trash')
  assert.equal(livePreview.token, undefined)
  assert.equal(livePreview.effects.deletesData, true)
  assert.equal(livePreview.effects.hidingOnly, false)
  assert.ok(existsSync(join(f.stateRoot, 'alpha', 'team.json')))
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: 'x'.repeat(32), confirm: true }, { now: NOW }), 'stale_preview', 409)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'missing-team', { token: 'x'.repeat(32), confirm: true }, { now: NOW }), 'team_not_found', 404)
  await archiveTeam(f.stateRoot, 'alpha', { now: NOW })
  const archivedPreview = await previewPurge(f.stateRoot, 'alpha', undefined, { now: NOW })
  assert.equal(archivedPreview.refusal.code, 'not_in_trash')
  assert.ok(existsSync(join(f.stateRoot, 'archive', 'alpha', 'team.json')))
  await restoreTeam(f.stateRoot, 'alpha', { now: NOW + 1 })
  await trashTeam(f.stateRoot, 'alpha', 'old experiment', { now: NOW + 2 })
  const trashDir = join(f.stateRoot, '.lifecycle', 'trash', 'alpha')

  const busyPreview = await previewPurge(f.stateRoot, 'alpha', undefined, { now: NOW + 3, isTeamActive: id => id === 'alpha' })
  assert.equal(busyPreview.eligible, false)
  assert.equal(busyPreview.refusal.code, 'team_active')
  assert.equal(busyPreview.active, true)
  assert.ok(busyPreview.activeReasons.includes('runtime:live'))
  assert.equal(busyPreview.token, undefined)
  assert.equal(readIndex(f.stateRoot).teams.alpha.purgePreview, undefined)

  const preview = await previewPurge(f.stateRoot, 'alpha', undefined, { now: NOW + 10, actor: 'tester' })
  assert.equal(preview.eligible, true)
  assert.equal(preview.state, 'trash')
  assert.equal(preview.rootPath, trashDir)
  assert.equal(typeof preview.token, 'string')
  assert.ok(preview.token.length >= 32)
  assert.equal(preview.expiresAt, NOW + 10 + PURGE_PREVIEW_TTL_MS)
  assert.equal(preview.teamName, 'Alpha')
  assert.equal(preview.templateId, 'review-team')
  assert.equal(preview.trashReason, 'old experiment')
  assert.deepEqual(preview.counts.members, { total: 1, active: 1, removed: 0 }, 'active counts every member that is not removed')
  assert.equal(preview.counts.tasks.total, 1)
  assert.equal(preview.counts.tasks.completed, 1)
  assert.equal(preview.counts.tasks.pending, 0)
  assert.ok(preview.counts.inboxFiles >= 1)
  assert.ok(preview.counts.files >= 4)
  assert.ok(preview.counts.bytes > 0)
  assert.ok(preview.paths.some(entry => entry.relativePath === 'team.json' && entry.kind === 'file' && entry.bytes > 0 && entry.path === join(trashDir, 'team.json')))
  assert.ok(preview.paths.some(entry => entry.relativePath === 'history' && entry.kind === 'directory'))
  assert.ok(preview.paths.every(entry => entry.path === join(preview.rootPath, entry.relativePath) && !entry.relativePath.includes('..')))
  assert.equal(preview.pathsTruncated, false)
  assert.equal(preview.pathsTotalEntries, preview.counts.files + preview.counts.directories)
  assert.deepEqual(preview.policy, { keepTemplate: true, keepTombstone: true, auditPolicy: 'retain' })
  assert.equal(preview.effects.hidingOnly, false)
  assert.equal(preview.effects.removesHistory, true)
  assert.equal(preview.effects.deletesData, true)
  assert.equal(preview.effects.templateKept, true)
  assert.equal(preview.effects.tombstoneKept, true)
  assert.equal(preview.effects.auditRemoved, false)
  assert.match(preview.effects.note, /redacted/i)
  const stored = readIndex(f.stateRoot).teams.alpha.purgePreview
  assert.notEqual(stored.tokenHash, preview.token)
  const { createHash } = await import('node:crypto')
  const sha256 = value => createHash('sha256').update(value).digest('hex')
  assert.equal(stored.tokenHash, sha256(preview.token))
  assert.equal(stored.fingerprint, stored.fingerprint.toLowerCase())
  assert.equal(stored.expiresAt, preview.expiresAt)
  const previewEvent = readAuditRaw(f.stateRoot).find(event => event.teamId === 'alpha' && event.action === 'purge_preview')
  assert.equal(previewEvent.actor, 'tester')
  assert.equal(previewEvent.at, NOW + 10)
  assert.equal(previewEvent.details.bytes, preview.counts.bytes)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)

  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: preview.token }, { now: NOW + 11 }), 'confirmation_required', 400)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: preview.token, confirm: false }, { now: NOW + 11 }), 'confirmation_required', 400)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: preview.token, confirm: 'yes' }, { now: NOW + 11 }), 'confirmation_required', 400)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: 'short', confirm: true }, { now: NOW + 11 }), 'invalid_request', 400)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: 1234567890123456789, confirm: true }, { now: NOW + 11 }), 'invalid_request', 400)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: 'x'.repeat(43), confirm: true }, { now: NOW + 11 }), 'invalid_confirmation', 409)
  assert.ok(existsSync(join(trashDir, 'team.json')))
  assert.equal(readIndex(f.stateRoot).teams.alpha.state, 'trash')

  // Any content change after the preview invalidates it.
  writeFileSync(join(trashDir, 'history', 'notes.md'), 'changed after preview')
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: preview.token, confirm: true }, { now: NOW + 12 }), 'stale_preview', 409)
  assert.equal(readIndex(f.stateRoot).teams.alpha.purgePreview, undefined)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: preview.token, confirm: true }, { now: NOW + 13 }), 'preview_required', 409)
  assert.ok(existsSync(join(trashDir, 'history', 'notes.md')))

  // Expiry is enforced on confirm.
  const second = await previewPurge(f.stateRoot, 'alpha', undefined, { now: NOW + 20 })
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: second.token, confirm: true }, { now: NOW + 20 + PURGE_PREVIEW_TTL_MS + 1 }), 'preview_expired', 409)
  assert.equal(readIndex(f.stateRoot).teams.alpha.purgePreview, undefined)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: second.token, confirm: true }, { now: NOW + 21 }), 'preview_required', 409)

  // An active team is refused even with a valid fresh preview; the data stays in trash.
  const third = await previewPurge(f.stateRoot, 'alpha', undefined, { now: NOW + 30 })
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: third.token, confirm: true }, { now: NOW + 31, isTeamActive: id => id === 'alpha' }), 'team_active', 409)
  assert.ok(existsSync(join(trashDir, 'team.json')))
  assert.equal(readIndex(f.stateRoot).teams.alpha.state, 'trash')
  assert.equal((await locateLifecycleTeam(f.stateRoot, 'alpha')).state, 'trash')

  const before = readAuditRaw(f.stateRoot).length
  const result = await confirmPurge(f.stateRoot, 'alpha', { token: third.token, confirm: true }, { now: NOW + 40, actor: 'tester' })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'purge')
  assert.equal(result.teamId, 'alpha')
  assert.equal(result.alreadyPurged, false)
  assert.equal(result.resumed, false)
  assert.equal(result.purgedAt, NOW + 40)
  assert.equal(result.generation, 1)
  assert.equal(result.bytesFreed, third.counts.bytes)
  assert.equal(result.files, third.counts.files)
  assert.equal(result.directories, third.counts.directories)
  assert.equal(result.reason, 'explicit')
  assert.equal(result.templateId, 'review-team')
  assert.equal(result.auditPurged, false)
  assert.equal(result.tombstone.teamId, 'alpha')
  assert.equal(result.tombstone.generation, 1)
  assert.equal(result.tombstone.purgedAt, NOW + 40)
  assert.equal(result.tombstone.bytes, third.counts.bytes)
  assert.equal(result.tombstone.files, third.counts.files)
  assert.equal(result.tombstone.directories, third.counts.directories)
  assert.equal(result.tombstone.templateId, 'review-team')
  assert.equal(result.tombstone.receiptHash, sha256(third.token))
  assert.equal(result.tombstone.receiptHash, readIndex(f.stateRoot).tombstones.find(item => item.teamId === 'alpha').receiptHash, 'receipt binds to the token that authorised the purge (the third preview), not a superseded one')
  assert.equal(typeof result.tombstone.reason, 'string')
  const tombstoneJson = JSON.stringify(result.tombstone)
  for (const secret of [SECRET_SUBJECT, SECRET_OUTPUT, SECRET_MESSAGE, 'PRIVATE NOTES', 'Alpha', 'alice']) assert.ok(!tombstoneJson.includes(secret), 'tombstone must be redacted: ' + secret)

  assert.equal(existsSync(trashDir), false)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'alpha')), false)
  assert.ok(existsSync(join(f.workspace, 'templates', 'review-team.json')), 'reusable template definition is kept')
  assert.equal(readFileSync(join(f.workspace, 'templates', 'review-team.json'), 'utf8'), '{"id":"review-team"}')
  assert.ok(existsSync(join(f.outside, 'keep.txt')))
  const index = readIndex(f.stateRoot)
  assert.equal(index.teams.alpha, undefined)
  assert.equal(index.generations.alpha, 1)
  assert.equal(index.tombstones.length, 1)
  assert.deepEqual(index.tombstones[0], result.tombstone)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  const audit = readAuditRaw(f.stateRoot)
  assert.equal(audit.length, before + 1)
  const purgeEvent = audit[audit.length - 1]
  assert.equal(purgeEvent.action, 'purge')
  assert.equal(purgeEvent.teamId, 'alpha')
  assert.equal(purgeEvent.from, 'purging')
  assert.equal(purgeEvent.generation, 1)
  assert.equal(purgeEvent.actor, 'tester')
  assert.equal(purgeEvent.details.templateKept, true)
  assert.equal(purgeEvent.details.tombstoneKept, true)
  assert.equal(purgeEvent.details.auditPolicy, 'retain')
  assert.equal(purgeEvent.details.resumed, false)
  await expectLifecycleError(getTeamLifecycle(f.stateRoot, 'alpha'), 'team_not_found', 404)
  assert.equal(await locateLifecycleTeam(f.stateRoot, 'alpha'), undefined)

  // Replaying the same confirmation is idempotent and returns the original receipt.
  const replay = await confirmPurge(f.stateRoot, 'alpha', { token: third.token, confirm: true }, { now: NOW + 50 })
  assert.equal(replay.ok, true)
  assert.equal(replay.alreadyPurged, true)
  assert.equal(replay.resumed, false)
  assert.equal(replay.purgedAt, result.purgedAt)
  assert.equal(replay.generation, 1)
  assert.equal(replay.bytesFreed, result.bytesFreed)
  assert.equal(replay.files, result.files)
  assert.equal(replay.directories, result.directories)
  assert.equal(replay.auditPurged, false)
  assert.deepEqual(replay.tombstone, result.tombstone)
  assert.equal(readAuditRaw(f.stateRoot).length, before + 1)
  assert.equal(readIndex(f.stateRoot).tombstones.length, 1)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'alpha', { token: 'y'.repeat(43), confirm: true }, { now: NOW + 50 }), 'team_not_found', 404)
})

test('purge policy variants: explicit audit purge, no tombstone, no template reference, generation monotonicity', async (t) => {
  const f = fixture(t, 'policy')
  await addTeam(f.stateRoot, 'keep-sibling')
  assert.equal((await setTeamPinned(f.stateRoot, 'keep-sibling', true, { now: NOW })).changed, true)

  // Explicit audit purge removes only this team's lifecycle events.
  await addTeam(f.stateRoot, 'noaudit', { profile: { name: 'template:review-team' } })
  await trashTeam(f.stateRoot, 'noaudit', 'erase me', { now: NOW })
  const auditPreview = await previewPurge(f.stateRoot, 'noaudit', { keepTemplate: true, keepTombstone: true, auditPolicy: 'purge' }, { now: NOW + 1 })
  assert.equal(auditPreview.eligible, true)
  assert.equal(auditPreview.effects.auditRemoved, true)
  assert.equal(auditPreview.policy.auditPolicy, 'purge')
  const auditResult = await confirmPurge(f.stateRoot, 'noaudit', { token: auditPreview.token, confirm: true }, { now: NOW + 2 })
  assert.equal(auditResult.auditPurged, true)
  assert.equal(auditResult.templateId, 'review-team')
  assert.equal(auditResult.tombstone.receiptHash, auditPreview.token ? readIndex(f.stateRoot).tombstones.find(item => item.teamId === 'noaudit').receiptHash : '')
  const events = await readLifecycleAudit(f.stateRoot)
  assert.equal(events.some(event => event.teamId === 'noaudit'), false)
  assert.equal(events.some(event => event.teamId === 'keep-sibling' && event.action === 'pin'), true, 'other teams audit survives')
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  const indexAfterAudit = readIndex(f.stateRoot)
  assert.ok(indexAfterAudit.tombstones.some(item => item.teamId === 'noaudit'))
  assert.ok(indexAfterAudit.tombstones.some(item => item.teamId === 'noaudit' && item.reason === 'explicit'))
  assert.equal(JSON.stringify(indexAfterAudit.tombstones).includes('erase me'), false, 'free-text trash reason is never copied into a tombstone')

  // No tombstone: data is gone, nothing replayable; generation still advances.
  await addTeam(f.stateRoot, 'notomb')
  await trashTeam(f.stateRoot, 'notomb', undefined, { now: NOW })
  const noTombPreview = await previewPurge(f.stateRoot, 'notomb', { keepTemplate: false, keepTombstone: false, auditPolicy: 'retain' }, { now: NOW + 3 })
  assert.equal(noTombPreview.effects.tombstoneKept, false)
  assert.equal(noTombPreview.policy.keepTombstone, false)
  const noTombResult = await confirmPurge(f.stateRoot, 'notomb', { token: noTombPreview.token, confirm: true }, { now: NOW + 4 })
  assert.equal(noTombResult.ok, true)
  assert.equal(noTombResult.tombstone, undefined)
  assert.equal(noTombResult.generation, 1)
  assert.equal(readIndex(f.stateRoot).tombstones.some(item => item.teamId === 'notomb'), false)
  assert.equal(readIndex(f.stateRoot).generations.notomb, 1)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'notomb', { token: noTombPreview.token, confirm: true }, { now: NOW + 5 }), 'team_not_found', 404)
  // Reusing the same id later increments the purge generation.
  await addTeam(f.stateRoot, 'notomb', { name: 'Second incarnation' })
  assert.equal((await getTeamLifecycle(f.stateRoot, 'notomb')).generation, 1)
  await trashTeam(f.stateRoot, 'notomb', undefined, { now: NOW + 6 })
  const againPreview = await previewPurge(f.stateRoot, 'notomb', undefined, { now: NOW + 7 })
  const againResult = await confirmPurge(f.stateRoot, 'notomb', { token: againPreview.token, confirm: true }, { now: NOW + 8 })
  assert.equal(againResult.generation, 2)
  assert.equal(againResult.tombstone.generation, 2)
  assert.equal(readIndex(f.stateRoot).generations.notomb, 2)

  // keepTemplate false drops the template reference from the tombstone/effect report.
  await addTeam(f.stateRoot, 'notpl', { profile: { name: 'template:review-team' } })
  await trashTeam(f.stateRoot, 'notpl', undefined, { now: NOW })
  const noTplPreview = await previewPurge(f.stateRoot, 'notpl', { keepTemplate: false, keepTombstone: true, auditPolicy: 'retain' }, { now: NOW + 9 })
  assert.equal(noTplPreview.effects.templateKept, false)
  assert.equal(noTplPreview.templateId, 'review-team')
  const noTplResult = await confirmPurge(f.stateRoot, 'notpl', { token: noTplPreview.token, confirm: true }, { now: NOW + 10 })
  assert.equal(noTplResult.templateId, undefined)
  assert.equal(noTplResult.tombstone.templateId, undefined)
  assert.equal(noTplResult.tombstone.receiptHash, readIndex(f.stateRoot).tombstones.find(item => item.teamId === 'notpl').receiptHash)

  // Policy validation is strict and refuses unknown/dangerous shapes.
  assert.deepEqual(normalizePurgePolicy(undefined), { keepTemplate: true, keepTombstone: true, auditPolicy: 'retain' })
  for (const bad of [{ keepTemplate: 'yes' }, { keepTombstone: 1 }, { auditPolicy: 'delete' }, { extra: true }, 'retain-all', null, []]) {
    await expectLifecycleError(previewPurge(f.stateRoot, 'keep-sibling', bad, { now: NOW }), bad === 'retain-all' || bad === null || Array.isArray(bad) ? 'invalid_options' : 'invalid_options', 400)
  }
  assert.equal((await previewPurge(f.stateRoot, 'keep-sibling', { keepTemplate: false }, { now: NOW })).policy.keepTombstone, true)
  await pcall(() => normalizePurgePolicy({ keepTemplate: 'yes' }), 'invalid_options')
})

async function pcall(fn, code) {
  await assert.rejects(async () => fn(), (error) => {
    assert.ok(error instanceof LifecycleError)
    assert.equal(error.code, code)
    return true
  })
}

function rawAuditHasSecret(stateRoot) {
  const raw = existsSync(join(stateRoot, '.lifecycle', 'audit.jsonl')) ? readFileSync(join(stateRoot, '.lifecycle', 'audit.jsonl'), 'utf8') : ''
  return [SECRET_SUBJECT, SECRET_OUTPUT, SECRET_MESSAGE, 'PRIVATE NOTES'].some(secret => raw.includes(secret))
}

test('retention policy validation, dry-run candidate selection, pins/active protection and confirmed apply', async (t) => {
  const f = fixture(t, 'retention')
  const missingRoot = join(f.workspace, 'never-created')
  const empty = await previewRetention(f.stateRoot, { now: NOW }, {})
  assert.equal(empty.candidates.length, 0)
  const emptyDash = await getStorageDashboard(missingRoot)
  assert.equal(emptyDash.exists, false)
  assert.equal(existsSync(missingRoot), false, 'read-only dashboard must not create the state root')
  const policy0 = await getRetentionPolicy(f.stateRoot)
  assert.equal(policy0.retentionDays, 30)
  assert.equal(policy0.configured, false)
  assert.deepEqual(policy0.presets, RETENTION_PRESETS)
  assert.deepEqual(RETENTION_PRESETS, [7, 30, 90])
  assert.equal(policy0.minDays, 1)
  assert.equal(policy0.maxDays, 3650)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'records.json')), false, 'policy reads do not create metadata')

  for (const valid of [1, 7, 30, 90, 3650]) assert.equal(validateRetentionDays(valid), valid)
  for (const bad of [0, -1, 1.5, 3651, 7300, '30', null, undefined, NaN, Infinity, {}, true]) {
    await pcall(() => validateRetentionDays(bad), 'invalid_retention_days')
    await expectLifecycleError(setRetentionPolicy(f.stateRoot, bad, { now: NOW }), 'invalid_retention_days', 400)
  }
  const set = await setRetentionPolicy(f.stateRoot, 7, { now: NOW, actor: 'admin' })
  assert.equal(set.ok, true)
  assert.equal(set.retentionDays, 7)
  assert.equal(set.updatedAt, NOW)
  assert.equal(set.configured, true)
  assert.equal(set.preset, true)
  assert.equal(readIndex(f.stateRoot).retention.retentionDays, 7)
  const policyEvent = readAuditRaw(f.stateRoot).find(event => event.action === 'retention_policy')
  assert.equal(policyEvent.teamId, '*workspace*')
  assert.equal(policyEvent.actor, 'admin')
  assert.equal(policyEvent.details.retentionDays, 7)
  const p7 = await getRetentionPolicy(f.stateRoot)
  assert.equal(p7.retentionDays, 7)
  assert.equal(p7.configured, true)
  assert.equal(p7.updatedAt, NOW)

  await addTeam(f.stateRoot, 't-old', { name: 'Old One', profile: { name: 'template:demo-team' } })
  await addTeam(f.stateRoot, 't-mid')
  await addTeam(f.stateRoot, 't-fresh')
  await addTeam(f.stateRoot, 't-pinned')
  await addTeam(f.stateRoot, 't-active')
  await addTeam(f.stateRoot, 'live-old')
  await addTeam(f.stateRoot, 'm-aged')
  await trashTeam(f.stateRoot, 't-old', '40 days old', { now: NOW - 40 * DAY_MS })
  await trashTeam(f.stateRoot, 't-mid', undefined, { now: NOW - 10 * DAY_MS })
  await trashTeam(f.stateRoot, 't-fresh', undefined, { now: NOW - DAY_MS })
  await setTeamPinned(f.stateRoot, 't-pinned', true, { now: NOW - 50 * DAY_MS })
  await trashTeam(f.stateRoot, 't-pinned', undefined, { now: NOW - 40 * DAY_MS })
  await setTeamPinned(f.stateRoot, 't-active', true, { now: NOW - 50 * DAY_MS })
  await trashTeam(f.stateRoot, 't-active', undefined, { now: NOW - 40 * DAY_MS })
  await trashTeam(f.stateRoot, 'm-aged', undefined, { now: NOW - 20 * DAY_MS })

  // Strip the journal record for m-aged to exercise mtime-based aging of an untracked trash directory.
  const rawIndex = readIndex(f.stateRoot)
  delete rawIndex.teams['m-aged']
  writeFileSync(join(f.stateRoot, '.lifecycle', 'records.json'), JSON.stringify(rawIndex, null, 2))
  const agedDir = join(f.stateRoot, '.lifecycle', 'trash', 'm-aged')
  const oldSeconds = (NOW - 20 * DAY_MS) / 1000
  utimesSync(agedDir, oldSeconds, oldSeconds)

  const hook = id => id === 't-active'
  const selection = await previewRetention(f.stateRoot, { now: NOW }, { isTeamActive: hook })
  assert.equal(selection.retentionDays, 7)
  assert.equal(selection.retentionMs, 7 * DAY_MS)
  assert.equal(selection.now, NOW)
  assert.equal(selection.cutoff, NOW - 7 * DAY_MS)
  assert.equal(selection.configured, true)
  const ids = selection.candidates.map(item => item.teamId).sort()
  assert.deepEqual(ids, ['m-aged', 't-mid', 't-old'])
  assert.deepEqual(selection.skipped, { pinned: ['t-pinned'], active: ['t-active'], notExpired: 1 })
  assert.equal(selection.trashTeams, 6)
  assert.equal(selection.totalFiles, selection.candidates.reduce((sum, item) => sum + item.files, 0))
  assert.equal(selection.totalBytes, selection.candidates.reduce((sum, item) => sum + item.bytes, 0))
  const old = selection.candidates.find(item => item.teamId === 't-old')
  assert.equal(old.name, 'Old One')
  assert.equal(old.trashedAt, NOW - 40 * DAY_MS)
  assert.equal(old.ageDays, 40)
  assert.equal(old.ageMs, 40 * DAY_MS)
  assert.equal(old.templateId, 'demo-team')
  assert.ok(old.bytes > 0 && old.files >= 4 && old.directories >= 1)
  const mid = selection.candidates.find(item => item.teamId === 't-mid')
  assert.equal(mid.ageDays, 10)
  const aged = selection.candidates.find(item => item.teamId === 'm-aged')
  assert.equal(aged.trashedAtSource, 'mtime')
  assert.ok(Math.abs(aged.ageDays - 20) <= 1, 'mtime-derived age is approximately 20 days, got ' + aged.ageMs)
  assert.ok(Math.abs(aged.trashedAt - (NOW - 20 * DAY_MS)) < 5000)
  assert.equal(selection.candidates.some(item => item.teamId === 't-pinned' || item.teamId === 't-active' || item.teamId === 't-fresh' || item.teamId === 'live-old'), false)

  // Per-call retention override is not persisted.
  const override = await previewRetention(f.stateRoot, { retentionDays: 90, now: NOW }, { isTeamActive: hook })
  assert.equal(override.retentionDays, 90)
  assert.equal(override.candidates.length, 0)
  assert.deepEqual(override.skipped, { pinned: ['t-pinned'], active: ['t-active'], notExpired: 4 })
  assert.equal((await getRetentionPolicy(f.stateRoot)).retentionDays, 7)
  assert.equal(readIndex(f.stateRoot).retention.retentionDays, 7)
  const directSelect = await selectRetentionCandidates(f.stateRoot, { retentionDays: 30, now: NOW }, { isTeamActive: hook })
  assert.deepEqual(directSelect.candidates.map(item => item.teamId).sort(), ['t-old'], 'a 30-day override only selects the 40-day-old team; override is not persisted')

  // Dry-run is the default and never deletes anything.
  const dry = await runRetention(f.stateRoot, { now: NOW }, { isTeamActive: hook })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.purged, 0)
  assert.equal(dry.failed, 0)
  assert.equal(dry.skipped, 2)
  assert.equal(dry.bytesFreed, 0)
  assert.deepEqual(dry.results, [])
  assert.equal(dry.retentionDays, 7)
  assert.equal(dry.now, NOW)
  assert.equal(dry.selection.candidates.length, 3)
  assert.deepEqual(dry.policy, { keepTemplate: true, keepTombstone: true, auditPolicy: 'retain' })
  const dryConfirmOnly = await runRetention(f.stateRoot, { now: NOW, confirm: true }, { isTeamActive: hook })
  assert.equal(dryConfirmOnly.dryRun, true)
  assert.equal(dryConfirmOnly.purged, 0)
  for (const id of ['t-old', 't-mid', 't-fresh', 't-pinned', 't-active', 'm-aged']) assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', id, 'team.json')), id + ' intact after dry runs')
  assert.equal(readIndex(f.stateRoot).tombstones.length, 0)

  // Applying requires both dryRun:false and confirm:true.
  await expectLifecycleError(runRetention(f.stateRoot, { now: NOW, dryRun: false }, { isTeamActive: hook }), 'confirmation_required', 400)
  await expectLifecycleError(runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: false }, { isTeamActive: hook }), 'confirmation_required', 400)
  await expectLifecycleError(runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: 'true' }, { isTeamActive: hook }), 'confirmation_required', 400)
  await expectLifecycleError(runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: true, retentionDays: 0 }, { isTeamActive: hook }), 'invalid_retention_days', 400)
  await expectLifecycleError(runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: true, policy: { auditPolicy: 'wipe' } }, { isTeamActive: hook }), 'invalid_options', 400)
  assert.equal(readIndex(f.stateRoot).tombstones.length, 0)

  const expectedBytes = selection.totalBytes
  const applied = await runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: true }, { isTeamActive: hook, actor: 'retention-admin' })
  assert.equal(applied.ok, true)
  assert.equal(applied.dryRun, false)
  assert.equal(applied.purged, 3)
  assert.equal(applied.failed, 0)
  assert.equal(applied.skipped, 2)
  assert.equal(applied.bytesFreed, expectedBytes)
  assert.equal(applied.results.length, 3)
  assert.ok(applied.results.every(item => item.status === 'purged' && item.generation === 1 && item.bytesFreed > 0 && item.code === undefined))
  assert.deepEqual(applied.results.map(item => item.teamId).sort(), ['m-aged', 't-mid', 't-old'])
  assert.equal(applied.selection.candidates.length, 3)
  for (const id of ['t-old', 't-mid', 'm-aged']) {
    assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', id)), false, id + ' purged')
    assert.equal(readIndex(f.stateRoot).teams[id], undefined)
  }
  for (const id of ['t-fresh', 't-pinned', 't-active']) assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', id, 'team.json')), id + ' preserved')
  assert.ok(existsSync(join(f.stateRoot, 'live-old', 'team.json')))
  const pinnedView = await getTeamLifecycle(f.stateRoot, 't-pinned')
  assert.equal(pinnedView.pinned, true)
  assert.equal(pinnedView.state, 'trash')
  assert.equal((await getTeamLifecycle(f.stateRoot, 't-active')).active, false, 'without a live host hook the on-disk state is quiescent')
  assert.equal((await getTeamLifecycle(f.stateRoot, 't-active', { isTeamActive: hook })).active, true, 'the host runtime hook marks it live')
  assert.deepEqual((await getTeamLifecycle(f.stateRoot, 't-active', { isTeamActive: hook })).activeReasons, ['runtime:live'])
  assert.equal(readIndex(f.stateRoot).tombstones.length, 3)
  const purgeEvents = (await readLifecycleAudit(f.stateRoot)).filter(event => event.action === 'purge')
  assert.equal(purgeEvents.length, 3)
  assert.ok(purgeEvents.every(event => event.actor === 'retention-admin'))
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  for (const id of ['t-old', 't-mid', 'm-aged']) assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', id)), false)
  assert.ok(existsSync(join(f.outside, 'keep.txt')))

  const after = await previewRetention(f.stateRoot, { now: NOW }, { isTeamActive: hook })
  assert.equal(after.candidates.length, 0)
  assert.deepEqual(after.skipped, { pinned: ['t-pinned'], active: ['t-active'], notExpired: 1 })
  const idleApply = await runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: true }, { isTeamActive: hook })
  assert.equal(idleApply.ok, true)
  assert.equal(idleApply.purged, 0)
  assert.equal(idleApply.failed, 0)
  assert.equal(idleApply.bytesFreed, 0)
  assert.deepEqual(idleApply.results, [])

  // Custom retention: update, persistence, preset flags, validation failure leaves policy untouched.
  const custom = await setRetentionPolicy(f.stateRoot, 45, { now: NOW + 1, actor: 'admin' })
  assert.equal(custom.retentionDays, 45)
  assert.equal(custom.preset, false)
  assert.equal((await getRetentionPolicy(f.stateRoot)).retentionDays, 45)
  await expectLifecycleError(setRetentionPolicy(f.stateRoot, 0, { now: NOW + 2 }), 'invalid_retention_days', 400)
  assert.equal((await getRetentionPolicy(f.stateRoot)).retentionDays, 45)
  const preset90 = await setRetentionPolicy(f.stateRoot, 90, { now: NOW + 3 })
  assert.equal(preset90.preset, true)
  assert.equal((await getRetentionPolicy(f.stateRoot)).retentionDays, 90)
  // t-old etc. are already gone; pinned/fresh/active still protected after policy change.
  assert.equal((await previewRetention(f.stateRoot, { now: NOW }, { isTeamActive: hook })).candidates.length, 0)
})

test('retention apply continues past a failing team and background recovery completes the pending purge', async (t) => {
  const f = fixture(t, 'retpart')
  await setRetentionPolicy(f.stateRoot, 7, { now: NOW })
  for (const id of ['r1', 'r2', 'r3']) {
    await addTeam(f.stateRoot, id)
    await trashTeam(f.stateRoot, id, undefined, { now: NOW - 10 * DAY_MS })
  }
  const selection = await selectRetentionCandidates(f.stateRoot, { now: NOW })
  assert.deepEqual(selection.candidates.map(item => item.teamId).sort(), ['r1', 'r2', 'r3'])
  const r2Bytes = selection.candidates.find(item => item.teamId === 'r2').bytes
  const expectedBytes = selection.candidates.filter(item => item.teamId !== 'r2').reduce((sum, item) => sum + item.bytes, 0)
  let removeAttempts = []
  const io = {
    removeTree: async (target) => {
      removeAttempts.push(target)
      if (target.includes('r2.g')) throw busyError('EIO')
      await fsRm(target, { recursive: true, force: false })
    },
  }
  const result = await runRetention(f.stateRoot, { now: NOW, dryRun: false, confirm: true }, { io })
  assert.equal(result.ok, false)
  assert.equal(result.purged, 2)
  assert.equal(result.failed, 1)
  assert.equal(result.bytesFreed, expectedBytes)
  const byTeam = Object.fromEntries(result.results.map(item => [item.teamId, item]))
  assert.equal(byTeam.r1.status, 'purged')
  assert.equal(byTeam.r3.status, 'purged')
  assert.equal(byTeam.r2.status, 'failed')
  assert.equal(byTeam.r2.code, 'purge_incomplete')
  assert.equal(typeof byTeam.r2.error, 'string')
  assert.equal(byTeam.r2.bytesFreed, undefined)
  assert.equal(removeAttempts.length, 3)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'r2')), false, 'r2 moved to purge staging')
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'r1')), false)
  assert.equal(existsSync(join(f.stateRoot, 'r1')), false)
  const index = readIndex(f.stateRoot)
  assert.equal(index.teams.r2.state, 'purging')
  assert.equal(index.teams.r2.purge.generation, 1)
  assert.equal(index.teams.r2.purge.bytes, r2Bytes)
  assert.equal(index.teams.r2.purge.stagingName.startsWith('r2.g1.'), true)
  assert.equal(index.tombstones.some(item => item.teamId === 'r2'), false)
  assert.equal(index.tombstones.length, 2)
  const stagingPath = join(f.stateRoot, '.lifecycle', 'purging', index.teams.r2.purge.stagingName)
  assert.ok(existsSync(join(stagingPath, 'team.json')))
  const purgingView = await getTeamLifecycle(f.stateRoot, 'r2')
  assert.equal(purgingView.state, 'purging')
  assert.equal(purgingView.active, true)
  assert.deepEqual(purgingView.activeReasons, ['purge:pending'])
  assert.equal(purgingView.location, '.lifecycle/purging/' + index.teams.r2.purge.stagingName)
  assert.deepEqual(purgingView.purging, { stagingPath, startedAt: NOW, generation: 1 })
  // A pending purge blocks a fresh preview until recovered.
  await expectLifecycleError(previewPurge(f.stateRoot, 'r2', undefined, { now: NOW + 1 }), 'illegal_state', 409)
  // A normal retention run sees no trash candidate for r2 and leaves its staging untouched.
  const midRun = await runRetention(f.stateRoot, { now: NOW + 2, dryRun: true })
  assert.equal(midRun.selection.candidates.length, 0)
  // Dashboard accounts for the pending purge without deleting anything.
  const dashPending = await getStorageDashboard(f.stateRoot, { now: NOW + 3 })
  const pendingEntry = dashPending.teams.find(item => item.teamId === 'r2')
  assert.equal(pendingEntry.state, 'purging')
  assert.equal(pendingEntry.bytes, r2Bytes)
  assert.equal(pendingEntry.files, index.teams.r2.purge.files)
  assert.equal(dashPending.totals.purgingTeams, 1)

  const warnings = []
  const auditBefore = readAuditRaw(f.stateRoot).length
  const recovered = await recoverPendingPurges(f.stateRoot, { now: NOW + 100 })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.completed, 1)
  assert.equal(recovered.failed, 0)
  assert.equal(recovered.results.length, 1)
  assert.equal(recovered.results[0].teamId, 'r2')
  assert.equal(recovered.results[0].status, 'completed')
  assert.equal(recovered.results[0].generation, 1)
  assert.equal(recovered.results[0].bytesFreed, r2Bytes)
  assert.equal(existsSync(stagingPath), false)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'r2')), false)
  assert.equal(existsSync(join(f.outside, 'keep.txt')), true)
  const indexAfter = readIndex(f.stateRoot)
  assert.equal(indexAfter.teams.r2, undefined)
  assert.equal(indexAfter.generations.r2, 1)
  const tomb = indexAfter.tombstones.find(item => item.teamId === 'r2')
  assert.equal(tomb.generation, 1)
  assert.equal(tomb.purgedAt, NOW + 100)
  assert.equal(tomb.bytes, r2Bytes)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  const newEvents = readAuditRaw(f.stateRoot).slice(auditBefore)
  assert.equal(newEvents.length, 1)
  assert.equal(newEvents[0].action, 'purge')
  assert.equal(newEvents[0].teamId, 'r2')
  assert.equal(newEvents[0].details.resumed, true)
  assert.equal(warnings.length, 0)
  const recoveredAgain = await recoverPendingPurges(f.stateRoot, { now: NOW + 101 })
  assert.deepEqual(recoveredAgain, { ok: true, completed: 0, failed: 0, results: [] })
  const finalDash = await getStorageDashboard(f.stateRoot, { now: NOW + 102 })
  assert.equal(finalDash.totals.purgingTeams, 0)
  assert.equal(finalDash.totals.teams, 0)
})

test('confirm purge rolls back cleanly when the move or the journal write fails, then succeeds on retry', async (t) => {
  const f = fixture(t, 'purgefail')
  await addTeam(f.stateRoot, 'locked')
  await trashTeam(f.stateRoot, 'locked', 'retry me', { now: NOW })
  const trashDir = join(f.stateRoot, '.lifecycle', 'trash', 'locked')
  const preview = await previewPurge(f.stateRoot, 'locked', undefined, { now: NOW + 1 })
  assert.equal(preview.eligible, true)
  for (const [code, expected] of [['EBUSY', 'in_use_or_locked'], ['EACCES', 'in_use_or_locked'], ['EPERM', 'in_use_or_locked'], ['EIO', 'io_error'], ['ENOTEMPTY', 'conflict']]) {
    await expectLifecycleError(confirmPurge(f.stateRoot, 'locked', { token: preview.token, confirm: true }, { now: NOW + 2, io: { rename: async () => { throw busyError(code) } } }), expected, expected === 'io_error' ? 500 : 409)
    assert.ok(existsSync(join(trashDir, 'team.json')), 'trash data intact after ' + code)
    assert.equal(readIndex(f.stateRoot).teams.locked.state, 'trash')
    assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'purging', 'locked.g1.anything')), false)
  }
  // The same preview remains valid after a failed move attempt.
  assert.equal(readIndex(f.stateRoot).teams.locked.purgePreview.expiresAt, preview.expiresAt)

  // Journal failure after the staging rename must roll the team data back to trash.
  const indexFile = join(f.stateRoot, '.lifecycle', 'records.json')
  const savedIndex = readFileSync(indexFile, 'utf8')
  let sabotaged = false
  let renameCalls = 0
  const io = {
    rename: async (from, to) => {
      renameCalls += 1
      await fsRename(from, to)
      if (!sabotaged) {
        sabotaged = true
        rmSync(indexFile, { force: true })
        mkdirSync(indexFile)
      }
    },
  }
  await expectLifecycleError(confirmPurge(f.stateRoot, 'locked', { token: preview.token, confirm: true }, { now: NOW + 3, io }), 'unsafe_path', 409)
  assert.equal(sabotaged, true)
  assert.equal(renameCalls, 2, 'rename to staging then rollback rename back to trash')
  assert.ok(existsSync(join(trashDir, 'team.json')), 'data restored to trash after journal failure')
  assert.equal(existsSync(join(trashDir, 'inbox', 'messages.jsonl')), true)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'purging')), true)
  const leftover = readdirSync(join(f.stateRoot, '.lifecycle', 'purging'))
  assert.deepEqual(leftover, [], 'no staging residue after rollback')
  rmSync(indexFile, { recursive: true, force: true })
  writeFileSync(indexFile, savedIndex)
  assert.equal(readIndex(f.stateRoot).teams.locked.state, 'trash')

  // Retry with the still-fresh preview succeeds exactly once.
  const retried = await confirmPurge(f.stateRoot, 'locked', { token: preview.token, confirm: true }, { now: NOW + 4 })
  assert.equal(retried.ok, true)
  assert.equal(retried.alreadyPurged, false)
  assert.equal(retried.resumed, false)
  assert.equal(retried.generation, 1)
  assert.equal(retried.bytesFreed, preview.counts.bytes)
  assert.equal(existsSync(trashDir), false)
  assert.equal(readAuditRaw(f.stateRoot).filter(event => event.action === 'purge').length, 1)
})

test('a purge interrupted mid-delete stays recoverable; resume verifies staging and finalizes the receipt once', async (t) => {
  const f = fixture(t, 'resume')
  await addTeam(f.stateRoot, 'stuck', { name: 'Stuck Team', profile: { name: 'template:kept' } })
  await trashTeam(f.stateRoot, 'stuck', 'interrupted', { now: NOW })
  const preview = await previewPurge(f.stateRoot, 'stuck', undefined, { now: NOW + 5, actor: 'operator' })
  let attempts = 0
  const failDelete = { removeTree: async () => { attempts += 1; throw busyError('EIO') } }
  let failure
  try {
    await confirmPurge(f.stateRoot, 'stuck', { token: preview.token, confirm: true }, { now: NOW + 6, io: failDelete })
    assert.fail('expected purge_incomplete')
  } catch (error) {
    failure = error
  }
  assert.ok(failure instanceof LifecycleError)
  assert.equal(failure.code, 'purge_incomplete')
  assert.equal(failure.status, 500)
  assert.equal(failure.details.teamId, 'stuck')
  assert.equal(failure.details.recoverable, true)
  assert.equal(failure.details.generation, 1)
  assert.equal(failure.details.cause, 'simulated EIO')
  assert.equal(attempts, 1)
  const stagingPath = failure.details.stagingPath
  assert.ok(stagingPath.startsWith(join(f.stateRoot, '.lifecycle', 'purging', 'stuck.g1.')))
  assert.ok(existsSync(join(stagingPath, 'team.json')), 'unfinished deletion keeps staging data')
  assert.equal(readFileSync(join(stagingPath, 'history', 'notes.md'), 'utf8'), 'PRIVATE NOTES stuck')
  const pendingIndex = readIndex(f.stateRoot)
  assert.equal(pendingIndex.teams.stuck.state, 'purging')
  assert.equal(pendingIndex.teams.stuck.purge.stagingName, basename(stagingPath))
  assert.equal(pendingIndex.teams.stuck.purge.tokenHash, preview.token ? createHashHex(preview.token) : '')
  assert.equal(pendingIndex.teams.stuck.purge.bytes, preview.counts.bytes)
  assert.equal(pendingIndex.tombstones.length, 0)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'stuck')), false)
  // The team is visible as purging, not as an ordinary live/trash team, and cannot be renamed.
  const view = await getTeamLifecycle(f.stateRoot, 'stuck')
  assert.equal(view.state, 'purging')
  assert.equal(view.bytes, preview.counts.bytes)
  assert.equal(view.location, '.lifecycle/purging/' + basename(stagingPath))
  assert.equal(view.purgeAfterAt, undefined)
  await expectLifecycleError(renameTeam(f.stateRoot, 'stuck', 'New Name', { now: NOW + 7 }), 'illegal_state', 409)
  await expectLifecycleError(trashTeam(f.stateRoot, 'stuck', undefined, { now: NOW + 7 }), 'illegal_state', 409)
  await expectLifecycleError(archiveTeam(f.stateRoot, 'stuck', { now: NOW + 7 }), 'illegal_state', 409)
  await expectLifecycleError(restoreTeam(f.stateRoot, 'stuck', { now: NOW + 7 }), 'illegal_state', 409)
  await expectLifecycleError(previewPurge(f.stateRoot, 'stuck', undefined, { now: NOW + 7 }), 'illegal_state', 409)
  await expectLifecycleError(setTeamPinned(f.stateRoot, 'stuck', true, { now: NOW + 7 }), 'illegal_state', 409)

  // Wrong token cannot hijack a pending purge; the matching token resumes it.
  await expectLifecycleError(confirmPurge(f.stateRoot, 'stuck', { token: 'z'.repeat(43), confirm: true }, { now: NOW + 8 }), 'invalid_confirmation', 409)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'stuck', { token: preview.token, confirm: false }, { now: NOW + 8 }), 'confirmation_required', 400)
  assert.ok(existsSync(stagingPath))
  const resumed = await confirmPurge(f.stateRoot, 'stuck', { token: preview.token, confirm: true }, { now: NOW + 9 })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.alreadyPurged, false)
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.generation, 1)
  assert.equal(resumed.purgedAt, NOW + 9)
  assert.equal(resumed.bytesFreed, preview.counts.bytes)
  assert.equal(resumed.templateId, 'kept')
  assert.equal(resumed.tombstone.receiptHash, createHashHex(preview.token))
  assert.equal(resumed.tombstone.reason, 'explicit')
  assert.equal(existsSync(stagingPath), false)
  const finalIndex = readIndex(f.stateRoot)
  assert.equal(finalIndex.teams.stuck, undefined)
  assert.equal(finalIndex.tombstones.length, 1)
  const purgeEvents = readAuditRaw(f.stateRoot).filter(event => event.action === 'purge')
  assert.equal(purgeEvents.length, 1)
  assert.equal(purgeEvents[0].details.resumed, true)
  assert.equal(purgeEvents[0].actor, 'operator')
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  const replay = await confirmPurge(f.stateRoot, 'stuck', { token: preview.token, confirm: true }, { now: NOW + 10 })
  assert.equal(replay.alreadyPurged, true)
  assert.equal(replay.resumed, false)
  assert.equal(replay.purgedAt, NOW + 9)
  await expectLifecycleError(resumePurge(f.stateRoot, 'stuck', { now: NOW + 11 }), 'team_not_found', 404)
  await expectLifecycleError(resumePurge(f.stateRoot, 'never-existed', { now: NOW + 11 }), 'team_not_found', 404)
})

test('recovery fails closed on a corrupt staging reference, reports each failure, and finishes after repair', async (t) => {
  const f = fixture(t, 'recover')
  const noopDelete = { removeTree: async () => { throw busyError('EIO') } }
  for (const id of ['ok-team', 'tampered']) {
    await addTeam(f.stateRoot, id)
    await trashTeam(f.stateRoot, id, undefined, { now: NOW })
  }
  const okPreview = await previewPurge(f.stateRoot, 'ok-team', undefined, { now: NOW + 1 })
  await expectLifecycleError(confirmPurge(f.stateRoot, 'ok-team', { token: okPreview.token, confirm: true }, { now: NOW + 2, io: noopDelete }), 'purge_incomplete', 500)
  const tamperPreview = await previewPurge(f.stateRoot, 'tampered', undefined, { now: NOW + 1 })
  await expectLifecycleError(confirmPurge(f.stateRoot, 'tampered', { token: tamperPreview.token, confirm: true }, { now: NOW + 2, io: noopDelete }), 'purge_incomplete', 500)
  const indexFile = join(f.stateRoot, '.lifecycle', 'records.json')
  const original = readFileSync(indexFile, 'utf8')
  const goodName = readIndex(f.stateRoot).teams.tampered.purge.stagingName
  const tamperedIndex = JSON.parse(original)
  tamperedIndex.teams.tampered.purge.stagingName = '../outside'
  writeFileSync(indexFile, JSON.stringify(tamperedIndex, null, 2))

  const blocked = await recoverPendingPurges(f.stateRoot, { now: NOW + 10 })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.completed, 1)
  assert.equal(blocked.failed, 1)
  const byTeam = Object.fromEntries(blocked.results.map(item => [item.teamId, item]))
  assert.equal(byTeam['ok-team'].status, 'completed')
  assert.equal(byTeam['ok-team'].generation, 1)
  assert.equal(byTeam['ok-team'].bytesFreed, okPreview.counts.bytes)
  assert.equal(byTeam.tampered.status, 'failed')
  assert.equal(byTeam.tampered.code, 'index_corrupt')
  assert.equal(typeof byTeam.tampered.error, 'string')
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'purging', goodName, 'team.json')), 'tampered journal never deletes staging')
  assert.ok(existsSync(join(f.outside, 'keep.txt')), 'path traversal target outside state root is untouched')
  assert.equal(readIndex(f.stateRoot).teams.tampered.state, 'purging')
  assert.equal(readIndex(f.stateRoot).tombstones.some(item => item.teamId === 'tampered'), false)
  await expectLifecycleError(resumePurge(f.stateRoot, 'tampered', { now: NOW + 11 }), 'index_corrupt', 500)

  // Repair the reference; the next recovery pass completes only the remaining team.
  const repaired = JSON.parse(readFileSync(indexFile, 'utf8'))
  repaired.teams.tampered.purge.stagingName = goodName
  writeFileSync(indexFile, JSON.stringify(repaired, null, 2))
  const done = await recoverPendingPurges(f.stateRoot, { now: NOW + 20 })
  assert.equal(done.ok, true)
  assert.equal(done.completed, 1)
  assert.equal(done.failed, 0)
  assert.deepEqual(done.results.map(item => item.teamId), ['tampered'])
  assert.equal(done.results[0].status, 'completed')
  assert.equal(done.results[0].purgedAt, undefined)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'purging', goodName)), false)
  const finalIndex = readIndex(f.stateRoot)
  assert.equal(finalIndex.teams.tampered, undefined)
  assert.equal(finalIndex.teams['ok-team'], undefined)
  assert.equal(finalIndex.tombstones.length, 2)
  assert.equal(finalIndex.generations.tampered, 1)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  // Recovery is a no-op when nothing is pending and never creates a missing state root.
  const missing = join(f.workspace, 'absent-root')
  assert.deepEqual(await recoverPendingPurges(missing), { ok: true, completed: 0, failed: 0, results: [] })
  assert.equal(existsSync(missing), false)
})

test('a removeTree that silently leaves staging reports incomplete and recovery still finalizes', async (t) => {
  const f = fixture(t, 'silent')
  await addTeam(f.stateRoot, 'silent')
  await trashTeam(f.stateRoot, 'silent', undefined, { now: NOW })
  const preview = await previewPurge(f.stateRoot, 'silent', undefined, { now: NOW + 1 })
  await expectLifecycleError(confirmPurge(f.stateRoot, 'silent', { token: preview.token, confirm: true }, { now: NOW + 2, io: { removeTree: async () => undefined } }), 'purge_incomplete', 500)
  const staging = join(f.stateRoot, '.lifecycle', 'purging', readIndex(f.stateRoot).teams.silent.purge.stagingName)
  assert.ok(existsSync(join(staging, 'team.json')))
  assert.equal(readIndex(f.stateRoot).teams.silent.state, 'purging')
  const done = await recoveryRun(f.stateRoot, NOW + 3)
  assert.equal(done, true)
  assert.equal(existsSync(staging), false)
  assert.equal(readIndex(f.stateRoot).teams.silent, undefined)
})

async function recoveryRun(stateRoot, at) {
  const result = await recoverPendingPurges(stateRoot, { now: at })
  return result.ok && result.completed === 1 && result.failed === 0
}

test('concurrent confirmations with the same token delete once and replay the same receipt', async (t) => {
  const f = fixture(t, 'race')
  await addTeam(f.stateRoot, 'race')
  await trashTeam(f.stateRoot, 'race', undefined, { now: NOW })
  const preview = await previewPurge(f.stateRoot, 'race', undefined, { now: NOW + 1 })
  const [a, b] = await Promise.all([
    confirmPurge(f.stateRoot, 'race', { token: preview.token, confirm: true }, { now: NOW + 2 }),
    confirmPurge(f.stateRoot, 'race', { token: preview.token, confirm: true }, { now: NOW + 3 }),
  ])
  const firsts = [a, b].filter(item => item.alreadyPurged === false)
  const replays = [a, b].filter(item => item.alreadyPurged === true)
  assert.equal(firsts.length, 1)
  assert.equal(replays.length, 1)
  assert.equal(firsts[0].generation, 1)
  assert.equal(replays[0].generation, 1)
  assert.equal(replays[0].purgedAt, firsts[0].purgedAt)
  assert.equal(replays[0].bytesFreed, firsts[0].bytesFreed)
  const index = readIndex(f.stateRoot)
  assert.equal(index.tombstones.length, 1)
  assert.equal(index.generations.race, 1)
  assert.equal(readAuditRaw(f.stateRoot).filter(event => event.action === 'purge').length, 1)
})

test('identifiers reject traversal, reserved names and lookalikes; purge refuses symlink escapes at preview and confirm', async (t) => {
  const f = fixture(t, 'safety')
  for (const good of ['alpha', 'team-1', 'a', 'x'.repeat(48), 'beta-2-team']) assert.doesNotThrow(() => assertValidTeamId(good))
  for (const bad of ['', ' ', 'Alpha', '../escape', '..', 'a/b', 'a\\b', 'a..b', '.hidden', 'with space', '-leading', 'trailing-', 'a--b', 'x'.repeat(65), 'archive', 'traces', 'worktrees', 'insights', 'security-secrets', 'trash', 'purging', 123, null, undefined]) {
    await pcall(() => assertValidTeamId(bad), 'invalid_team_id')
  }
  for (const fn of [renameTeam, setTeamPinned, archiveTeam, trashTeam, restoreTeam, getTeamLifecycle]) {
    await pcall(() => fn(f.stateRoot, '../escape', fn === setTeamPinned ? true : fn === renameTeam ? 'Safe' : undefined, { now: NOW }), 'invalid_team_id')
  }
  await pcall(() => previewPurge(f.stateRoot, '../escape', undefined, { now: NOW }), 'invalid_team_id')
  await pcall(() => confirmPurge(f.stateRoot, 'archive', { token: 'x'.repeat(32), confirm: true }, { now: NOW }), 'invalid_team_id')
  assert.equal(existsSync(join(f.workspace, 'escape')), false)

  // Symlink planted inside trashed data blocks both preview and confirm; outside data survives.
  await addTeam(f.stateRoot, 'linky', { name: 'Linky' })
  await trashTeam(f.stateRoot, 'linky', undefined, { now: NOW })
  const trashDir = join(f.stateRoot, '.lifecycle', 'trash', 'linky')
  const first = await previewPurge(f.stateRoot, 'linky', undefined, { now: NOW + 1 })
  assert.equal(first.eligible, true)
  const linkPath = join(trashDir, 'escape-link')
  try {
    symlinkSync(f.outside, linkPath, 'junction')
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
      t.diagnostic('symlink creation unavailable on this host: ' + error.code)
      return
    }
    throw error
  }
  let unsafe
  try {
    await confirmPurge(f.stateRoot, 'linky', { token: first.token, confirm: true }, { now: NOW + 2 })
    assert.fail('expected unsafe_path')
  } catch (error) { unsafe = error }
  assert.ok(unsafe instanceof LifecycleError)
  assert.equal(unsafe.code, 'unsafe_path')
  assert.equal(unsafe.status, 409)
  assert.ok(Array.isArray(unsafe.details.entries) && unsafe.details.entries.length >= 1)
  assert.equal(unsafe.details.entries.length <= 10, true)
  assert.ok(existsSync(join(f.outside, 'keep.txt')), 'symlink target outside state root is never deleted')
  assert.equal(readFileSync(join(f.outside, 'keep.txt'), 'utf8'), 'OUTSIDE-DATA-MUST-SURVIVE')
  assert.ok(existsSync(join(trashDir, 'team.json')))
  assert.equal(readIndex(f.stateRoot).teams.linky.state, 'trash')
  assert.equal(readIndex(f.stateRoot).tombstones.length, 0)
  await expectLifecycleError(previewPurge(f.stateRoot, 'linky', undefined, { now: NOW + 3 }), 'unsafe_path', 409)
  assert.equal(readIndex(f.stateRoot).teams.linky.purgePreview, undefined)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'purging')) && readdirSync(join(f.stateRoot, '.lifecycle', 'purging')).length > 0, false)

  // Removing the symlink restores eligibility; the real team is then purged normally.
  rmSync(linkPath, { recursive: false, force: false })
  const second = await previewPurge(f.stateRoot, 'linky', undefined, { now: NOW + 4 })
  assert.equal(second.eligible, true)
  assert.equal(second.paths.some(entry => entry.relativePath === 'escape-link'), false)
  const confirmed = await confirmPurge(f.stateRoot, 'linky', { token: second.token, confirm: true }, { now: NOW + 5 })
  assert.equal(confirmed.ok, true)
  assert.equal(existsSync(trashDir), false)
  assert.equal(readFileSync(join(f.outside, 'keep.txt'), 'utf8'), 'OUTSIDE-DATA-MUST-SURVIVE')
})

test('archive and trash refuse symlinked container directories instead of following them outside the state root', async (t) => {
  const f = fixture(t, 'containers')
  await addTeam(f.stateRoot, 'gamma')
  const evilArchive = join(f.outside, 'evil-archive')
  mkdirSync(evilArchive)
  writeFileSync(join(evilArchive, 'marker.txt'), 'ARCHIVE-TARGET')
  symlinkSync(evilArchive, join(f.stateRoot, 'archive'), 'junction')
  await expectLifecycleError(archiveTeam(f.stateRoot, 'gamma', { now: NOW }), 'unsafe_path', 409)
  assert.ok(existsSync(join(f.stateRoot, 'gamma', 'team.json')))
  assert.equal(readdirSync(evilArchive).join(','), 'marker.txt')
  assert.equal(readFileSync(join(evilArchive, 'marker.txt'), 'utf8'), 'ARCHIVE-TARGET')
  // The refusal happens before any lifecycle index is created.
  if (existsSync(join(f.stateRoot, '.lifecycle', 'records.json'))) assert.equal(readIndex(f.stateRoot).teams?.gamma?.state ?? undefined, undefined)

  await addTeam(f.stateRoot, 'delta')
  mkdirSync(join(f.stateRoot, '.lifecycle'), { recursive: true })
  const evilTrash = join(f.outside, 'evil-trash')
  mkdirSync(evilTrash)
  writeFileSync(join(evilTrash, 'marker.txt'), 'TRASH-TARGET')
  symlinkSync(evilTrash, join(f.stateRoot, '.lifecycle', 'trash'), 'junction')
  await pcall(() => trashTeam(f.stateRoot, 'delta', undefined, { now: NOW }), 'unsafe_path')
  assert.ok(existsSync(join(f.stateRoot, 'delta', 'team.json')))
  assert.equal(readdirSync(evilTrash).join(','), 'marker.txt')
  assert.equal(readFileSync(join(evilTrash, 'marker.txt'), 'utf8'), 'TRASH-TARGET')
})

test('scan limits: hard cap refuses purge preview, soft cap truncates reports, preview path list is bounded', async (t) => {
  const f = fixture(t, 'bounds')
  await setRetentionPolicy(f.stateRoot, 7, { now: NOW })
  await addTeam(f.stateRoot, 'big')
  for (let i = 0; i < 8; i += 1) writeFileSync(join(f.stateRoot, 'big', 'history', 'extra-' + i + '.txt'), 'x'.repeat(100 + i))
  await trashTeam(f.stateRoot, 'big', undefined, { now: NOW - 10 * DAY_MS })

  // Hard cap: no purge preview token is issued and nothing is modified.
  let tooLarge
  try {
    await previewPurge(f.stateRoot, 'big', undefined, { now: NOW, maxScanEntries: 2 })
    assert.fail('expected too_large')
  } catch (error) { tooLarge = error }
  assert.ok(tooLarge instanceof LifecycleError)
  assert.equal(tooLarge.code, 'too_large')
  assert.equal(tooLarge.status, 422)
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'big', 'team.json')))
  assert.equal(readIndex(f.stateRoot).teams.big.purgePreview, undefined)
  assert.equal(readIndex(f.stateRoot).tombstones.length, 0)

  // Soft cap: retention selection and dashboard still work with incomplete scan markers.
  const soft = await previewRetention(f.stateRoot, { now: NOW }, { maxScanEntries: 2 })
  assert.equal(soft.candidates.length, 1)
  assert.equal(soft.candidates[0].teamId, 'big')
  assert.equal(soft.candidates[0].truncated, true)
  const dash = await getStorageDashboard(f.stateRoot, { now: NOW, maxScanEntries: 2 })
  const entry = dash.teams.find(item => item.teamId === 'big')
  assert.equal(entry.truncated, true)
  assert.equal(dash.totals.truncated, true)

  // Bounded path preview lists still report totals.
  const preview = await previewPurge(f.stateRoot, 'big', undefined, { now: NOW + 1, maxPreviewEntries: 3 })
  assert.equal(preview.eligible, true)
  assert.equal(preview.pathsTruncated, true)
  assert.ok(preview.paths.length <= 3)
  assert.ok(preview.pathsTotalEntries > preview.paths.length)
  assert.equal(preview.pathsTotalEntries, preview.counts.files + preview.counts.directories)
  assert.equal(preview.counts.files, 12)
  const countDir = dir => readdirSync(dir, { withFileTypes: true }).reduce((acc, entry) => {
    if (entry.isDirectory()) { const sub = countDir(join(dir, entry.name)); return { bytes: acc.bytes + sub.bytes, files: acc.files + sub.files } }
    return { bytes: acc.bytes + statSync(join(dir, entry.name)).size, files: acc.files + 1 }
  }, { bytes: 0, files: 0 })
  const actual = countDir(join(f.stateRoot, '.lifecycle', 'trash', 'big'))
  assert.equal(preview.counts.files, actual.files)
  assert.equal(preview.counts.bytes, actual.bytes)
  assert.equal(preview.counts.directories, preview.pathsTotalEntries - preview.counts.files)
})

test('tombstone receipts are bounded and retention/tombstone metadata stays free of team content', async (t) => {
  const f = fixture(t, 'tombstones')
  await setRetentionPolicy(f.stateRoot, 30, { now: NOW })
  const indexFile = join(f.stateRoot, '.lifecycle', 'records.json')
  const seeded = JSON.parse(readFileSync(indexFile, 'utf8'))
  seeded.tombstones = Array.from({ length: MAX_TOMBSTONES + 2 }, (_, i) => ({ teamId: 'old-' + i, generation: 1, purgedAt: i, reason: 'seeded', bytes: 1, files: 1, directories: 0, receiptHash: 'seed-' + i }))
  writeFileSync(indexFile, JSON.stringify(seeded, null, 2))
  await addTeam(f.stateRoot, 'newest')
  await trashTeam(f.stateRoot, 'newest', 'latest', { now: NOW })
  const preview = await previewPurge(f.stateRoot, 'newest', undefined, { now: NOW + 1 })
  const result = await confirmPurge(f.stateRoot, 'newest', { token: preview.token, confirm: true }, { now: NOW + 2 })
  const index = readIndex(f.stateRoot)
  assert.equal(index.tombstones.length, MAX_TOMBSTONES)
  assert.equal(MAX_TOMBSTONES, 500)
  assert.equal(index.tombstones.some(item => item.teamId === 'old-0'), false)
  assert.equal(index.tombstones.some(item => item.teamId === 'old-1'), false)
  assert.equal(index.tombstones.some(item => item.teamId === 'old-2'), false, 'seeding over the bound is trimmed on read; the applied purge trims the oldest of the remaining receipts')
  assert.equal(index.tombstones.some(item => item.teamId === 'old-3'), true)
  assert.equal(index.tombstones[index.tombstones.length - 1].teamId, 'newest')
  assert.equal(index.tombstones[index.tombstones.length - 1].generation, result.generation)
  // The newest receipt is still replayable.
  assert.equal((await confirmPurge(f.stateRoot, 'newest', { token: preview.token, confirm: true }, { now: NOW + 3 })).alreadyPurged, true)
  await expectLifecycleError(confirmPurge(f.stateRoot, 'newest', { token: 'q'.repeat(43), confirm: true }, { now: NOW + 3 }), 'team_not_found', 404)
  const rawIndex = readFileSync(indexFile, 'utf8')
  for (const secret of [SECRET_SUBJECT, SECRET_OUTPUT, SECRET_MESSAGE, 'PRIVATE NOTES']) assert.equal(rawIndex.includes(secret), false)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
})

test('storage dashboard reports per-team bytes, archives, trash, shared directories and orphans without mutating them', async (t) => {
  const f = fixture(t, 'dashboard')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha', profile: { name: 'template:docs' } })
  await setTeamPinned(f.stateRoot, 'alpha', true, { now: NOW })
  await addTeam(f.stateRoot, 'beta', { name: 'Beta' })
  await archiveTeam(f.stateRoot, 'beta', { now: NOW })
  await addTeam(f.stateRoot, 'gamma', { name: 'Gamma' })
  await trashTeam(f.stateRoot, 'gamma', 'old notes', { now: NOW - 2 * DAY_MS })
  await addTeam(f.stateRoot, 'mixed', { name: 'Mixed' })
  await setRetentionPolicy(f.stateRoot, 30, { now: NOW, actor: 'admin' })

  // Shared workspace directories are measured, not reported as teams.
  mkdirSync(join(f.stateRoot, 'traces', 'nested'), { recursive: true })
  writeFileSync(join(f.stateRoot, 'traces', 'a.jsonl'), 'aaaa')
  writeFileSync(join(f.stateRoot, 'traces', 'b.jsonl'), 'bbbbbb')
  writeFileSync(join(f.stateRoot, 'traces', 'nested', 'c.txt'), 'cc')
  mkdirSync(join(f.stateRoot, 'worktrees'), { recursive: true })
  assert.equal((await setTeamPinned(f.stateRoot, 'gamma', true, { now: NOW - DAY_MS })).changed, true)

  // Deliberate debris and incomplete directories.
  writeFileSync(join(f.stateRoot, 'stray.txt'), 'stray')
  mkdirSync(join(f.stateRoot, 'Bad Name'), { recursive: true })
  writeFileSync(join(f.stateRoot, 'Bad Name', 'inside.txt'), 'x')
  mkdirSync(join(f.stateRoot, 'empty-team'), { recursive: true })
  mkdirSync(join(f.stateRoot, 'broken-team'), { recursive: true })
  writeFileSync(join(f.stateRoot, 'broken-team', 'team.json'), '{ not valid json')
  mkdirSync(join(f.stateRoot, 'archive', '.beta.previous-old'), { recursive: true })
  writeFileSync(join(f.stateRoot, 'archive', '.beta.previous-old', 'old.txt'), 'old')
  writeFileSync(join(f.stateRoot, 'archive', 'loose.txt'), 'loose')
  mkdirSync(join(f.stateRoot, '.lifecycle', 'purging'), { recursive: true })
  mkdirSync(join(f.stateRoot, '.lifecycle', 'purging', 'zombie.g1.abc'), { recursive: true })
  writeFileSync(join(f.stateRoot, '.lifecycle', 'purging', 'zombie.g1.abc', 'team.json'), 'zzz')
  writeFileSync(join(f.stateRoot, '.lifecycle', 'trash', 'loose.bin'), 'bin')
  // Dangling journal records: one for a vanished archive, one claiming a live team is purging.
  const indexFile = join(f.stateRoot, '.lifecycle', 'records.json')
  const index = JSON.parse(readFileSync(indexFile, 'utf8'))
  index.teams['ghost-archived'] = { teamId: 'ghost-archived', state: 'archived', pinned: false, generation: 0, updatedAt: NOW }
  index.teams.mixed = { teamId: 'mixed', state: 'purging', pinned: false, generation: 1, updatedAt: NOW }
  writeFileSync(indexFile, JSON.stringify(index, null, 2))

  const dash = await getStorageDashboard(f.stateRoot, { now: NOW })
  assert.equal(dash.stateRoot, f.stateRoot)
  assert.equal(dash.exists, true)
  assert.equal(dash.generatedAt, NOW)
  assert.equal(dash.retention.retentionDays, 30)
  assert.equal(dash.retention.configured, true)
  const validIds = dash.teams.map(item => item.teamId).sort()
  assert.deepEqual(validIds, ['alpha', 'beta', 'gamma', 'mixed'])
  const alpha = dash.teams.find(item => item.teamId === 'alpha')
  assert.equal(alpha.name, 'Alpha')
  assert.equal(alpha.state, 'live')
  assert.equal(alpha.location, 'alpha')
  assert.equal(alpha.relativePath, '.agent-teams/alpha')
  assert.equal(alpha.pinned, true)
  assert.equal(alpha.active, false)
  assert.equal(alpha.renameable, true)
  assert.equal(alpha.templateId, 'docs')
  assert.equal(alpha.generation, 0)
  assert.ok(alpha.bytes > 0 && alpha.files >= 4 && alpha.directories >= 1)
  assert.equal(alpha.truncated, false)
  assert.equal(alpha.archivedAt, undefined)
  const beta = dash.teams.find(item => item.teamId === 'beta')
  assert.equal(beta.state, 'archived')
  assert.equal(beta.location, 'archive/beta')
  assert.equal(beta.relativePath, '.agent-teams/archive/beta')
  assert.equal(beta.archivedAt, NOW)
  assert.equal(beta.renameable, true)
  assert.ok(beta.bytes > 0)
  const gamma = dash.teams.find(item => item.teamId === 'gamma')
  assert.equal(gamma.state, 'trash')
  assert.equal(gamma.location, '.lifecycle/trash/gamma')
  assert.equal(gamma.relativePath, '.agent-teams/.lifecycle/trash/gamma')
  assert.equal(gamma.trashedAt, NOW - 2 * DAY_MS)
  assert.equal(gamma.purgeAfterAt, NOW - 2 * DAY_MS + 30 * DAY_MS)
  assert.equal(gamma.pinned, true)
  assert.equal(gamma.renameable, false)
  assert.ok(gamma.bytes > 0 && gamma.files > 0)
  const mixed = dash.teams.find(item => item.teamId === 'mixed')
  assert.equal(mixed.state, 'live')
  assert.ok(mixed.bytes > 0)

  assert.equal(dash.shared.length, 2)
  const traces = dash.shared.find(item => item.name === 'traces')
  assert.equal(traces.relativePath, '.agent-teams/traces')
  assert.equal(traces.bytes, 4 + 6 + 2)
  assert.equal(traces.files, 3)
  assert.equal(traces.directories, 1, 'scan counts nested entries; the traces root itself is not an entry')
  assert.equal(traces.truncated, false)
  const worktrees = dash.shared.find(item => item.name === 'worktrees')
  assert.equal(worktrees.bytes, 0)
  assert.equal(worktrees.files, 0)
  assert.equal(worktrees.directories, 0)

  const findOrphan = needle => dash.orphans.find(item => JSON.stringify(item).includes(needle))
  for (const [needle, kind] of [['stray.txt', 'orphan_file'], ['Bad Name', 'orphan_directory'], ['empty-team', 'orphan_directory'], ['broken-team', 'orphan_directory'], ['.beta.previous-old', 'orphan_directory'], ['loose.txt', 'orphan_file'], ['loose.bin', 'orphan_file'], ['zombie.g1.abc', 'unreferenced_purge_residue'], ['ghost-archived', 'dangling_record'], ['mixed', 'dangling_record']]) {
    const orphan = findOrphan(needle)
    assert.ok(orphan, 'missing orphan ' + needle)
    assert.equal(orphan.kind, kind, needle)
    assert.equal(typeof orphan.relativePath, 'string')
  }
  const stray = findOrphan('stray.txt')
  assert.equal(stray.bytes, 5)
  assert.equal(stray.files, 1)
  assert.equal(stray.directories, 0)
  const zombie = findOrphan('zombie.g1.abc')
  assert.equal(zombie.bytes, 3)
  assert.equal(zombie.files, 1)
  const sharedNames = dash.shared.map(item => item.name).sort()
  assert.deepEqual(sharedNames, ['traces', 'worktrees'])
  for (const reserved of ['traces', 'worktrees', '.lifecycle', 'archive']) {
    assert.equal(dash.orphans.some(item => item.kind === 'orphan_directory' && typeof item.relativePath === 'string' && item.relativePath.endsWith('/' + reserved)), false, reserved + ' is not an orphan team')
  }
  assert.equal(dash.orphans.some(item => item.kind === 'dangling_record' && JSON.stringify(item).includes('old-')), false)

  const all = [...dash.teams, ...dash.orphans, ...dash.shared]
  assert.equal(dash.totals.bytes, all.reduce((sum, item) => sum + item.bytes, 0))
  assert.equal(dash.totals.files, all.reduce((sum, item) => sum + item.files, 0))
  assert.equal(dash.totals.directories, all.reduce((sum, item) => sum + item.directories, 0))
  assert.equal(dash.totals.teams, 4)
  assert.equal(dash.totals.liveTeams, 2)
  assert.equal(dash.totals.archivedTeams, 1)
  assert.equal(dash.totals.trashTeams, 1)
  assert.equal(dash.totals.purgingTeams, 0)
  assert.equal(dash.totals.pinnedTeams, 2)
  assert.equal(dash.totals.orphans, dash.orphans.length)
  assert.equal(dash.totals.truncated, false)
  const metadataFiles = ['records.json', 'audit.jsonl'].map(name => statSync(join(f.stateRoot, '.lifecycle', name)).size)
  assert.equal(dash.totals.metadataBytes, metadataFiles[0] + metadataFiles[1])
  assert.ok(dash.totals.metadataBytes > 0)
  // Read-only: everything still exists and per-team bytes match an isolated scan.
  assert.ok(existsSync(join(f.stateRoot, 'alpha', 'team.json')))
  assert.ok(existsSync(join(f.stateRoot, 'archive', 'beta', 'team.json')))
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'gamma', 'team.json')))
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'purging', 'zombie.g1.abc', 'team.json')))
  assert.equal(readFileSync(join(f.stateRoot, 'traces', 'a.jsonl'), 'utf8'), 'aaaa')
  const isolated = await getStorageDashboard(f.stateRoot, { now: NOW })
  assert.deepEqual(isolated.teams, dash.teams)
  // Per-team bytes agree with the on-disk file sizes for the live team (recursive, symlink-free).
  const alphaPath = join(f.stateRoot, 'alpha')
  const walk = dir => readdirSync(dir, { withFileTypes: true }).reduce((acc, entry) => entry.isDirectory() ? { bytes: acc.bytes + walk(join(dir, entry.name)).bytes, files: acc.files + walk(join(dir, entry.name)).files } : { bytes: acc.bytes + statSync(join(dir, entry.name)).size, files: acc.files + 1 }, { bytes: 0, files: 0 })
  const walked = walk(alphaPath)
  assert.equal(alpha.bytes, walked.bytes)
  assert.equal(alpha.files, walked.files)
})

function responseObject() {
  const chunks = []
  let status = 0
  let headers = {}
  const res = {
    writeHead(code, extra = {}) { status = code; headers = { ...headers, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])) }; return res },
    end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) },
  }
  return { res, read() { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text) } catch { json = undefined } return { status, headers, text, json } } }
}

async function invoke(handler, method, url, body, peer) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  const holder = responseObject()
  await handler(req, holder.res, peer)
  return holder.read()
}

function routeHarness(f, overrides = {}) {
  let gate
  const routes = []
  const host = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate)
  const clock = { at: NOW }
  const warnings = []
  const targetCalls = []
  const defaultDeps = {
    resolveTeamTarget: async (sessionId, teamId) => {
      targetCalls.push(['team', sessionId, teamId])
      return sessionId === 'captain-1' && teamId !== 'ghost' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined
    },
    resolveWorkspace: async (sessionId) => {
      targetCalls.push(['workspace', sessionId])
      return sessionId === 'captain-1' ? { workspace: f.workspace, stateRoot: f.stateRoot } : undefined
    },
    now: () => clock.at,
    actor: 'route-owner',
    warn: message => warnings.push(message),
  }
  const deps = { ...defaultDeps, ...overrides }
  const dispose = registerLifecycleRoutes(host, deps)
  async function call(method, url, body, peer) {
    const parsed = new URL(url, 'http://localhost')
    const route = routes.find(candidate => candidate.path === parsed.pathname)
    assert.ok(route, 'registered route for ' + parsed.pathname)
    assert.equal(route.auth, 'required')
    assert.equal(route.kind, 'exact')
    return await invoke(route.handler, method, url, body, peer)
  }
  return { routes, host, call, setGate(next) { gate = next }, clock, warnings, targetCalls, deps, dispose }
}

const OWNER_PEER = { principal: { kind: 'owner' } }

test('lifecycle routes register behind authenticatedWebRoutes and fail closed on missing auth, guests and aborted peers', async (t) => {
  const f = fixture(t, 'routeauth')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  const rh = routeHarness(f)
  assert.deepEqual(rh.routes.map(route => route.path).sort(), [LIFECYCLE_ACTIONS_ROUTE_PATH, LIFECYCLE_RETENTION_ROUTE_PATH, LIFECYCLE_STORAGE_ROUTE_PATH, LIFECYCLE_TEAM_ROUTE_PATH].sort())
  for (const route of rh.routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required')
    assert.equal(route.path.startsWith(LIFECYCLE_ROUTE_PREFIX + '/'), true)
    assert.equal(typeof route.handler, 'function')
  }
  const teamUrl = LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha'
  const storageUrl = LIFECYCLE_STORAGE_ROUTE_PATH + '?sessionId=captain-1'
  const retentionUrl = LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1'
  const actionBody = { action: 'pin', sessionId: 'captain-1', teamId: 'alpha' }
  const requests = [['GET', teamUrl, undefined], ['GET', storageUrl, undefined], ['GET', retentionUrl, undefined], ['POST', LIFECYCLE_ACTIONS_ROUTE_PATH, actionBody]]

  rh.setGate(undefined)
  for (const [method, url, body] of requests) {
    const r = await rh.call(method, url, body)
    assert.equal(r.status, 503, method + ' ' + url)
    assert.equal(r.json.error, 'authentication unavailable')
    assert.equal(r.headers['cache-control'], 'no-store')
  }
  rh.setGate({ requestRejection: () => 401 })
  for (const [method, url, body] of requests) assert.equal((await rh.call(method, url, body)).status, 401)
  rh.setGate({ requestRejection: () => 403 })
  for (const [method, url, body] of requests) assert.equal((await rh.call(method, url, body)).status, 403)
  assert.equal(rh.targetCalls.length, 0, 'rejected requests never reach target resolution')
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle')), false, 'rejected requests never touch lifecycle storage')

  rh.setGate(undefined)
  for (const [method, url, body] of requests) {
    const guest = await rh.call(method, url, body, { principal: { kind: 'guest' } })
    assert.equal(guest.status, 403, method + ' ' + url)
    assert.equal(guest.json.error, 'forbidden')
    assert.equal(guest.headers['cache-control'], 'no-store')
  }
  const aborted = new AbortController()
  aborted.abort()
  for (const [method, url, body] of requests) {
    const r = await rh.call(method, url, body, { principal: { kind: 'owner' }, signal: aborted.signal })
    assert.equal(r.status, 401, method + ' ' + url)
    assert.equal(r.json.error, 'unauthorized')
  }
  assert.equal(rh.targetCalls.length, 0)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle')), false)

  // Defense in depth: the raw handlers (without the wrapper) enforce the same checks.
  const raw = createLifecycleRoutes(rh.deps)
  for (const route of raw) {
    const isPost = route.path === LIFECYCLE_ACTIONS_ROUTE_PATH
    const url = isPost ? route.path : route.path + '?sessionId=captain-1' + (route.path === LIFECYCLE_TEAM_ROUTE_PATH ? '&teamId=alpha' : '')
    const guest = await invoke(route.handler, isPost ? 'POST' : 'GET', url, isPost ? actionBody : undefined, { principal: { kind: 'guest' } })
    assert.equal(guest.status, 403, 'raw ' + route.path)
    assert.equal(guest.json.code, 'forbidden')
    const dead = await invoke(route.handler, isPost ? 'POST' : 'GET', url, isPost ? actionBody : undefined, { principal: { kind: 'owner' }, signal: aborted.signal })
    assert.equal(dead.status, 401, 'raw ' + route.path)
    assert.equal(dead.json.code, 'unauthorized')
  }
  assert.equal(rh.targetCalls.length, 0)
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle')), false)

  // Admitted owner peer works with no gate; a legacy gate without a peer also passes through.
  const owner = await rh.call('GET', teamUrl, undefined, OWNER_PEER)
  assert.equal(owner.status, 200)
  assert.equal(owner.json.team.teamId, 'alpha')
  assert.equal(owner.headers['cache-control'], 'no-store')
  assert.match(owner.headers['content-type'], /application\/json/)
  rh.setGate({ requestRejection: () => undefined })
  const legacy = await rh.call('GET', teamUrl)
  assert.equal(legacy.status, 200)
  assert.equal(legacy.json.team.name, 'Alpha')
  const storage = await rh.call('GET', storageUrl)
  assert.equal(storage.status, 200)
  assert.equal(storage.json.exists, true)
  const retention = await rh.call('GET', retentionUrl)
  assert.equal(retention.status, 200)
  assert.equal(retention.json.retentionDays, 30)
  const pinned = await rh.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH, actionBody)
  assert.equal(pinned.status, 200)
  assert.equal(pinned.json.team.pinned, true)
  assert.equal(rh.warnings.length, 0)
  rh.dispose()
  rh.dispose()
})

test('lifecycle routes validate methods, query/body shapes and expose the full rename/pin/move/purge flow', async (t) => {
  const f = fixture(t, 'routeflow')
  await addTeam(f.stateRoot, 'alpha', { name: 'Alpha' })
  await addTeam(f.stateRoot, 'beta', { name: 'Beta' })
  const rh = routeHarness(f)
  rh.setGate({ requestRejection: () => undefined })
  const post = (body, peer = OWNER_PEER) => rh.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH, body, peer)
  const teamUrl = '?sessionId=captain-1&teamId='
  const getTeam = async teamId => rh.call('GET', LIFECYCLE_TEAM_ROUTE_PATH + teamUrl + teamId, undefined, OWNER_PEER)

  // Method handling and Allow headers.
  for (const [method, path, allow, body] of [['POST', LIFECYCLE_TEAM_ROUTE_PATH, 'GET', {}], ['GET', LIFECYCLE_ACTIONS_ROUTE_PATH, 'POST', undefined], ['DELETE', LIFECYCLE_STORAGE_ROUTE_PATH, 'GET', undefined], ['PUT', LIFECYCLE_RETENTION_ROUTE_PATH, 'GET', undefined]]) {
    if (method === 'GET' && path === LIFECYCLE_RETENTION_ROUTE_PATH && allow !== 'GET') continue
    const r = await rh.call(method, path + '?sessionId=captain-1', body, OWNER_PEER)
    assert.equal(r.status, 405, method + ' ' + path)
    assert.equal(r.headers.allow, allow)
    assert.equal(r.json.code, 'method_not_allowed')
  }

  // GET /team query validation and view.
  const team = await getTeam('ALPHA')
  assert.equal(team.status, 200)
  assert.equal(team.json.ok, true)
  assert.equal(team.json.generatedAt, NOW)
  assert.equal(team.json.workspace, f.workspace)
  assert.equal(team.json.team.teamId, 'alpha')
  assert.equal(team.json.team.name, 'Alpha')
  assert.equal(team.json.team.state, 'live')
  assert.equal(team.json.team.pinned, false)
  assert.equal(team.json.team.active, false)
  assert.equal(team.json.team.generation, 0)
  assert.ok(team.json.team.bytes > 0)
  assert.equal(team.headers['cache-control'], 'no-store')
  assert.deepEqual(rh.targetCalls.filter(call => call[0] === 'team').pop(), ['team', 'captain-1', 'alpha'])
  for (const [url, status, code] of [
    [LIFECYCLE_TEAM_ROUTE_PATH, 400, 'invalid_request'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1', 400, 'invalid_request'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?teamId=alpha', 400, 'invalid_request'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha&extra=1', 400, 'invalid_request'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&sessionId=captain-1&teamId=alpha', 400, 'invalid_request'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=bad/id', 400, 'invalid_team_id'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=bad..id', 400, 'invalid_team_id'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=archive', 400, 'invalid_team_id'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=intruder&teamId=alpha', 404, 'team_not_found'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=ghost', 404, 'team_not_found'],
    [LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=' + 'a'.repeat(70), 400, 'invalid_team_id'],
  ]) {
    const r = await rh.call('GET', url, undefined, OWNER_PEER)
    assert.equal(r.status, status, url)
    assert.equal(r.json.code, code, url)
    assert.equal(typeof r.json.error, 'string')
    assert.equal(r.headers['cache-control'], 'no-store')
  }
  assert.equal((await rh.call('GET', LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=' + 'a'.repeat(300), undefined, OWNER_PEER)).status, 400)

  // GET /storage and /retention.
  const storage = await rh.call('GET', LIFECYCLE_STORAGE_ROUTE_PATH + '?sessionId=captain-1', undefined, OWNER_PEER)
  assert.equal(storage.status, 200)
  assert.equal(storage.json.exists, true)
  assert.equal(storage.json.workspace, f.workspace)
  assert.equal(storage.json.generatedAt, NOW)
  assert.deepEqual(storage.json.teams.map(item => item.teamId).sort(), ['alpha', 'beta'])
  assert.equal(storage.json.retention.retentionDays, 30)
  assert.equal((await rh.call('GET', LIFECYCLE_STORAGE_ROUTE_PATH + '?sessionId=intruder', undefined, OWNER_PEER)).status, 404)
  assert.equal((await rh.call('GET', LIFECYCLE_STORAGE_ROUTE_PATH, undefined, OWNER_PEER)).status, 400)
  const retention = await rh.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1', undefined, OWNER_PEER)
  assert.equal(retention.status, 200)
  assert.equal(retention.json.ok, true)
  assert.equal(retention.json.generatedAt, NOW)
  assert.equal(retention.json.workspace, f.workspace)
  assert.equal(retention.json.policy.retentionDays, 30)
  assert.equal(retention.json.policy.configured, false)
  assert.equal(retention.json.retentionDays, 30)
  assert.deepEqual(retention.json.selection.candidates, [])
  const retentionScoped = await rh.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1&teamId=beta', undefined, OWNER_PEER)
  assert.equal(retentionScoped.status, 200)
  assert.equal(retentionScoped.json.workspace, f.workspace)
  assert.equal((await rh.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=intruder', undefined, OWNER_PEER)).status, 404)

  // POST /actions envelope validation.
  const badEnvelopes = [
    ['{', 400, 'invalid_request'],
    ['[]', 400, 'invalid_request'],
    ['null', 400, 'invalid_request'],
    [{ action: 'drop_everything', sessionId: 'captain-1' }, 400, 'invalid_request'],
    [{ sessionId: 'captain-1' }, 400, 'invalid_request'],
    [{ action: 'pin', teamId: 'alpha' }, 400, 'invalid_request'],
    [{ action: 'pin', sessionId: 42, teamId: 'alpha' }, 400, 'invalid_request'],
    [{ action: 'pin', sessionId: 'captain-1' }, 400, 'invalid_request'],
    [{ action: 'pin', sessionId: 'captain-1', teamId: 42 }, 400, 'invalid_request'],
    [{ action: 'pin', sessionId: 'captain-1', teamId: 'alpha', extra: true }, 400, 'invalid_request'],
    [{ action: 'pin', sessionId: 'captain-1', teamId: 'alpha', name: 'sneaky' }, 400, 'invalid_request'],
    [{ action: 'rename', sessionId: 'captain-1', teamId: 'alpha', name: 123 }, 400, 'invalid_request'],
    [{ action: 'rename', sessionId: 'captain-1', teamId: 'alpha', name: '   ' }, 400, 'invalid_name'],
    [{ action: 'trash', sessionId: 'captain-1', teamId: 'alpha', reason: 7 }, 400, 'invalid_request'],
    [{ action: 'purge_preview', sessionId: 'captain-1', teamId: 'alpha', policy: 'keep-all' }, 400, 'invalid_options'],
    [{ action: 'purge_preview', sessionId: 'captain-1', teamId: 'alpha', policy: [] }, 400, 'invalid_options'],
    [{ action: 'purge_preview', sessionId: 'captain-1', teamId: 'alpha', policy: { auditPolicy: 'wipe' } }, 400, 'invalid_options'],
    [{ action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token: 1234567890123456789, confirm: true }, 400, 'invalid_request'],
    [{ action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token: 'short', confirm: true }, 400, 'invalid_request'],
    [{ action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token: 'x'.repeat(43), confirm: 'yes' }, 400, 'invalid_request'],
    [{ action: 'pin', sessionId: 'captain-1', teamId: 'ghost' }, 404, 'team_not_found'],
    [{ action: 'pin', sessionId: 'intruder', teamId: 'alpha' }, 404, 'team_not_found'],
    [{ action: 'pin', sessionId: 'captain-1', teamId: 'bad/id' }, 400, 'invalid_team_id'],
    [{ action: 'set_retention', sessionId: 'captain-1' }, 400, 'invalid_retention_days'],
    [{ action: 'set_retention', sessionId: 'captain-1', retentionDays: '7' }, 400, 'invalid_request'],
    [{ action: 'set_retention', sessionId: 'captain-1', retentionDays: 0 }, 400, 'invalid_retention_days'],
    [{ action: 'set_retention', sessionId: 'captain-1', retentionDays: 30, teamId: 'alpha' }, 400, 'invalid_request'],
    [{ action: 'run_retention', sessionId: 'captain-1', dryRun: 'false' }, 400, 'invalid_request'],
    [{ action: 'run_retention', sessionId: 'captain-1', confirm: 'yes' }, 400, 'invalid_request'],
    [{ action: 'run_retention', sessionId: 'captain-1', policy: 'x' }, 400, 'invalid_options'],
    [{ action: 'run_retention', sessionId: 'captain-1', retentionDays: '7' }, 400, 'invalid_request'],
    [{ action: 'recover_purges', sessionId: 'captain-1', teamId: 'alpha' }, 400, 'invalid_request'],
  ]
  for (const [body, status, code] of badEnvelopes) {
    const r = await post(body)
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 120))
    assert.equal(r.json.code, code, JSON.stringify(body).slice(0, 120))
    assert.equal(typeof r.json.error, 'string')
    assert.equal(r.headers['cache-control'], 'no-store')
  }
  assert.equal((await post({ action: 'unpin', sessionId: 'captain-1', teamId: 'alpha' }, undefined)).status, 200, 'missing peer with permissive legacy gate is allowed')
  const oversized = await post({ action: 'pin', sessionId: 'captain-1', teamId: 'beta', padding: 'x'.repeat(70_000) })
  assert.equal(oversized.status, 413)
  assert.equal(oversized.json.code, 'invalid_request')
  assert.equal((await rh.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH + '?sessionId=captain-1', { action: 'pin', sessionId: 'captain-1', teamId: 'beta' }, OWNER_PEER)).status, 400)
  assert.equal((await getTeam('beta')).json.team.pinned, false)
  assert.equal(rh.warnings.length, 0, 'client errors are mapped without internal warnings')

  // Rename / pin / unpin.
  const renamed = await post({ action: 'rename', sessionId: 'captain-1', teamId: 'ALPHA', name: '  Route Alpha  ' })
  assert.equal(renamed.status, 200)
  assert.equal(renamed.json.action, 'rename')
  assert.equal(renamed.json.changed, true)
  assert.equal(renamed.json.team.name, 'Route Alpha')
  assert.equal(renamed.json.team.teamId, 'alpha')
  const renameAudit = readAuditRaw(f.stateRoot).find(event => event.action === 'rename')
  assert.equal(renameAudit.actor, 'route-owner')
  assert.equal(renameAudit.at, NOW)
  const pin = await post({ action: 'pin', sessionId: 'captain-1', teamId: 'alpha' })
  assert.equal(pin.status, 200)
  assert.equal(pin.json.action, 'pin')
  assert.equal(pin.json.changed, true)
  assert.equal(pin.json.team.pinned, true)
  const pinAgain = await post({ action: 'pin', sessionId: 'captain-1', teamId: 'alpha' })
  assert.equal(pinAgain.status, 200)
  assert.equal(pinAgain.json.changed, false)
  const unpin = await post({ action: 'unpin', sessionId: 'captain-1', teamId: 'alpha' })
  assert.equal(unpin.status, 200)
  assert.equal(unpin.json.action, 'unpin')
  assert.equal(unpin.json.team.pinned, false)
  assert.equal(readAuditRaw(f.stateRoot).filter(event => event.action === 'pin' || event.action === 'unpin').length, 2)

  // Archive -> view -> restore -> trash -> illegal rename -> restore.
  const archived = await post({ action: 'archive', sessionId: 'captain-1', teamId: 'alpha' })
  assert.equal(archived.status, 200)
  assert.equal(archived.json.team.state, 'archived')
  assert.equal(archived.json.team.location, 'archive/alpha')
  const archivedView = await getTeam('alpha')
  assert.equal(archivedView.status, 200)
  assert.equal(archivedView.json.team.state, 'archived')
  const unarchived = await post({ action: 'restore', sessionId: 'captain-1', teamId: 'alpha' })
  assert.equal(unarchived.status, 200)
  assert.equal(unarchived.json.team.state, 'live')
  assert.equal(unarchived.json.changed, true)
  const trashed = await post({ action: 'trash', sessionId: 'captain-1', teamId: 'alpha', reason: '  route trash  ' })
  assert.equal(trashed.status, 200)
  assert.equal(trashed.json.team.state, 'trash')
  assert.equal(trashed.json.team.trashReason, 'route trash')
  assert.equal(trashed.json.team.trashedAt, NOW)
  assert.equal(trashed.json.team.purgeAfterAt, NOW + 30 * DAY_MS)
  const illegal = await post({ action: 'rename', sessionId: 'captain-1', teamId: 'alpha', name: 'Nope' })
  assert.equal(illegal.status, 409)
  assert.equal(illegal.json.code, 'illegal_state')
  assert.equal((await post({ action: 'archive', sessionId: 'captain-1', teamId: 'alpha' })).status, 409)
  assert.equal((await getTeam('alpha')).json.team.name, 'Route Alpha')
  const restored = await post({ action: 'restore', sessionId: 'captain-1', teamId: 'alpha' })
  assert.equal(restored.status, 200)
  assert.equal(restored.json.team.state, 'live')

  // Purge preview -> explicit confirm -> replay -> gone.
  assert.equal((await post({ action: 'trash', sessionId: 'captain-1', teamId: 'alpha', reason: 'purge via route' })).status, 200)
  const preview = await post({ action: 'purge_preview', sessionId: 'captain-1', teamId: 'alpha', policy: { keepTemplate: true, keepTombstone: true, auditPolicy: 'retain' } })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.eligible, true)
  assert.equal(typeof preview.json.token, 'string')
  assert.equal(preview.json.expiresAt, NOW + PURGE_PREVIEW_TTL_MS)
  assert.equal(preview.json.counts.files > 0, true)
  assert.equal(preview.json.effects.deletesData, true)
  assert.equal(preview.json.effects.removesHistory, true)
  assert.equal(preview.json.effects.hidingOnly, false)
  const token = preview.json.token
  for (const body of [
    { action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token },
    { action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token, confirm: false },
  ]) {
    const r = await post(body)
    assert.equal(r.status, 400)
    assert.equal(r.json.code, 'confirmation_required')
  }
  const wrong = await post({ action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token: 'w'.repeat(43), confirm: true })
  assert.equal(wrong.status, 409)
  assert.equal(wrong.json.code, 'invalid_confirmation')
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'alpha', 'team.json')))
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  const purged = await post({ action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token, confirm: true })
  assert.equal(purged.status, 200)
  assert.equal(purged.json.ok, true)
  assert.equal(purged.json.action, 'purge')
  assert.equal(purged.json.alreadyPurged, false)
  assert.equal(purged.json.generation, 1)
  assert.equal(purged.json.bytesFreed, preview.json.counts.bytes)
  assert.equal(purged.json.tombstone.teamId, 'alpha')
  assert.equal(purged.json.tombstone.receiptHash, createHashHex(token))
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'alpha')), false)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
  const purgeAudit = readAuditRaw(f.stateRoot).find(event => event.action === 'purge')
  assert.equal(purgeAudit.actor, 'route-owner')
  const replay = await post({ action: 'purge_confirm', sessionId: 'captain-1', teamId: 'alpha', token, confirm: true })
  assert.equal(replay.status, 200)
  assert.equal(replay.json.alreadyPurged, true)
  assert.equal(replay.json.generation, 1)
  assert.equal(replay.json.purgedAt, purged.json.purgedAt)
  const gone = await getTeam('alpha')
  assert.equal(gone.status, 404)
  assert.equal(gone.json.code, 'team_not_found')
  assert.equal((await post({ action: 'purge_preview', sessionId: 'captain-1', teamId: 'ghost' })).status, 404)
  assert.equal(rh.warnings.length, 0)

  // Workspace retention actions via the route.
  const set7 = await post({ action: 'set_retention', sessionId: 'captain-1', retentionDays: 7 })
  assert.equal(set7.status, 200)
  assert.equal(set7.json.ok, true)
  assert.equal(set7.json.retentionDays, 7)
  assert.equal(set7.json.configured, true)
  assert.equal(set7.json.updatedAt, NOW)
  const policyView = await rh.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1', undefined, OWNER_PEER)
  assert.equal(policyView.json.policy.configured, true)
  assert.equal(policyView.json.policy.retentionDays, 7)
  assert.equal(policyView.json.retentionDays, 7)
  const dry = await post({ action: 'run_retention', sessionId: 'captain-1' })
  assert.equal(dry.status, 200)
  assert.equal(dry.json.ok, true)
  assert.equal(dry.json.dryRun, true)
  assert.equal(dry.json.purged, 0)
  assert.equal(dry.json.skipped, 0)
  assert.equal((await post({ action: 'run_retention', sessionId: 'captain-1', dryRun: false })).status, 400)
  await addTeam(f.stateRoot, 'retire', { name: 'Retire' })
  const retireTrash = await post({ action: 'trash', sessionId: 'captain-1', teamId: 'retire', reason: 'aged out' })
  assert.equal(retireTrash.status, 200)
  assert.equal(retireTrash.json.team.trashedAt, NOW)
  rh.clock.at = NOW + 8 * DAY_MS
  const applyDry = await post({ action: 'run_retention', sessionId: 'captain-1' })
  assert.equal(applyDry.status, 200)
  assert.equal(applyDry.json.dryRun, true)
  assert.equal(applyDry.json.selection.candidates.length, 1)
  assert.equal(applyDry.json.selection.candidates[0].teamId, 'retire')
  assert.equal(applyDry.json.purged, 0)
  const refusedApply = await post({ action: 'run_retention', sessionId: 'captain-1', dryRun: false })
  assert.equal(refusedApply.status, 400)
  assert.equal(refusedApply.json.code, 'confirmation_required')
  assert.equal(refusedApply.json.retentionDays, 7)
  assert.equal(refusedApply.json.candidates, 1, 'refusal reports the candidate count')
  assert.ok(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'retire', 'team.json')))
  const applied = await post({ action: 'run_retention', sessionId: 'captain-1', dryRun: false, confirm: true })
  assert.equal(applied.status, 200)
  assert.equal(applied.json.ok, true)
  assert.equal(applied.json.dryRun, false)
  assert.equal(applied.json.purged, 1)
  assert.equal(applied.json.failed, 0)
  assert.equal(applied.json.results[0].teamId, 'retire')
  assert.equal(applied.json.results[0].status, 'purged')
  assert.equal(existsSync(join(f.stateRoot, '.lifecycle', 'trash', 'retire')), false)
  const retentionPurgeAudit = readAuditRaw(f.stateRoot).filter(event => event.action === 'purge' && event.teamId === 'retire')
  assert.equal(retentionPurgeAudit.length, 1)
  assert.equal(retentionPurgeAudit[0].actor, 'route-owner')
  const recovered = await post({ action: 'recover_purges', sessionId: 'captain-1' })
  assert.equal(recovered.status, 200)
  assert.deepEqual(recovered.json, { ok: true, completed: 0, failed: 0, results: [] })
  const finalStorage = await rh.call('GET', LIFECYCLE_STORAGE_ROUTE_PATH + '?sessionId=captain-1', undefined, OWNER_PEER)
  assert.equal(finalStorage.status, 200)
  assert.deepEqual(finalStorage.json.teams.map(item => item.teamId), ['beta'])
  assert.equal(finalStorage.json.generatedAt, NOW + 8 * DAY_MS)
  assert.equal(finalStorage.json.totals.teams, 1)
  assert.equal(finalStorage.json.totals.liveTeams, 1)
  assert.equal(rh.warnings.length, 0)
})

test('lifecycle route dependency failures map to typed errors and warn without leaking internals', async (t) => {
  const f = fixture(t, 'routedeps')
  await addTeam(f.stateRoot, 'alpha')
  const rh = routeHarness(f, { resolveWorkspace: undefined })
  rh.setGate({ requestRejection: () => undefined })
  const noWorkspace = await rh.call('GET', LIFECYCLE_STORAGE_ROUTE_PATH + '?sessionId=captain-1')
  assert.equal(noWorkspace.status, 500)
  assert.equal(noWorkspace.json.code, 'storage_unavailable')
  assert.equal(noWorkspace.headers['cache-control'], 'no-store')
  const noActionWorkspace = await rh.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH, { action: 'set_retention', sessionId: 'captain-1', retentionDays: 7 })
  assert.equal(noActionWorkspace.status, 500)
  assert.equal(noActionWorkspace.json.code, 'workspace_unavailable')
  const noRetentionWorkspace = await rh.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1')
  assert.equal(noRetentionWorkspace.status, 404)
  assert.equal(noRetentionWorkspace.json.code, 'workspace_not_found')
  // Team-scoped retention still works through resolveTeamTarget.
  assert.equal((await rh.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha')).status, 200)
  assert.equal(rh.warnings.length, 0)

  const failingTeam = routeHarness(f, { resolveTeamTarget: async () => { throw new Error('sensitive backend detail') } })
  failingTeam.setGate({ requestRejection: () => undefined })
  const teamFailure = await failingTeam.call('GET', LIFECYCLE_TEAM_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha')
  assert.equal(teamFailure.status, 500)
  assert.equal(teamFailure.json.code, 'internal_error')
  assert.equal(JSON.stringify(teamFailure.json).includes('sensitive backend detail'), false)
  assert.equal(failingTeam.warnings.length, 1)
  assert.match(failingTeam.warnings[0], /lifecycle target resolution failed/)
  const actionFailure = await failingTeam.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH, { action: 'rename', sessionId: 'captain-1', teamId: 'alpha', name: 'Nope' })
  assert.equal(actionFailure.status, 404)
  assert.equal(actionFailure.json.code, 'team_not_found')
  assert.equal(failingTeam.warnings.length, 2)
  // Workspace maintenance does not consult the team resolver.
  assert.equal((await failingTeam.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH, { action: 'recover_purges', sessionId: 'captain-1' })).status, 200)
  assert.equal(failingTeam.warnings.length, 2)
  assert.equal((await readTeam(f.stateRoot, 'alpha')).name, 'Team alpha')

  const failingWorkspace = routeHarness(f, { resolveWorkspace: async () => { throw new Error('workspace backend exploded') } })
  failingWorkspace.setGate({ requestRejection: () => undefined })
  const storageFailure = await failingWorkspace.call('GET', LIFECYCLE_STORAGE_ROUTE_PATH + '?sessionId=captain-1')
  assert.equal(storageFailure.status, 500)
  assert.equal(storageFailure.json.code, 'internal_error')
  assert.equal(storageFailure.json.error, 'workspace resolution failed')
  assert.equal(JSON.stringify(storageFailure.json).includes('exploded'), false)
  assert.equal(failingWorkspace.warnings.length, 1)
  assert.match(failingWorkspace.warnings[0], /workspace resolution failed/)
  const retentionFailure = await failingWorkspace.call('GET', LIFECYCLE_RETENTION_ROUTE_PATH + '?sessionId=captain-1')
  assert.equal(retentionFailure.status, 500)
  assert.equal(retentionFailure.json.code, 'internal_error')
  assert.equal(failingWorkspace.warnings.length, 2)
  const actionResolveFailure = await failingWorkspace.call('POST', LIFECYCLE_ACTIONS_ROUTE_PATH, { action: 'run_retention', sessionId: 'captain-1' })
  assert.equal(actionResolveFailure.status, 404)
  assert.equal(actionResolveFailure.json.code, 'workspace_not_found')
  assert.equal(failingWorkspace.warnings.length, 3)
  assert.equal(rawAuditHasSecret(f.stateRoot), false)
})
