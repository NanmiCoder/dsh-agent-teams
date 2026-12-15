// Regression for #376. Use fresh module instances for the host startup settings.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { canDeclareDelivery } from '../lib/quality-gates.js'

async function loadArtifacts(limit, specifier = '../lib/artifacts.js?limit=' + limit) {
  const previous = process.env.DSH_AGENT_TEAMS_MAX_ARTIFACTS
  try {
    if (limit === undefined) delete process.env.DSH_AGENT_TEAMS_MAX_ARTIFACTS
    else process.env.DSH_AGENT_TEAMS_MAX_ARTIFACTS = limit
    return await import(specifier)
  } finally {
    if (previous === undefined) delete process.env.DSH_AGENT_TEAMS_MAX_ARTIFACTS
    else process.env.DSH_AGENT_TEAMS_MAX_ARTIFACTS = previous
  }
}

const defaults = await loadArtifacts(undefined)
const file = i => 'out/nested/' + String(i).padStart(4, '0') + '.bin'

function workspace(t, count) {
  const root = mkdtempSync(join(tmpdir(), 'issue-376-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'out', 'nested'), { recursive: true })
  for (let i = 1; i <= count; i++) writeFileSync(join(root, file(i)), String(i))
  return root
}

test('#376 counts distinct files across bare directories and overlapping patterns', t => {
  const root = workspace(t, 199)
  assert.equal(defaults.readArtifactScope(root, ['out']).artifacts.length, 199)
  writeFileSync(join(root, file(200)), '200')
  const paths = Array.from({ length: 200 }, (_, i) => file(i + 1))
  for (const patterns of [
    ['out'], ['out/', file(1)], [file(1), 'out/'], ['out/', 'out'], ['out', 'out/nested/'],
    ['out/', 'out/nested/'], [...paths, file(200)], [...paths, 'out'],
  ]) {
    const read = defaults.readArtifactScope(root, patterns)
    assert.deepEqual(read.gaps, [])
    assert.deepEqual(read.artifacts.map(a => a.path), paths)
  }
  writeFileSync(join(root, file(201)), '201')
  for (const patterns of [['out'], ['out/'], [...paths, file(201)], [...paths, 'out/']]) {
    const read = defaults.readArtifactScope(root, patterns)
    assert.equal(read.artifacts.length, 200)
    assert.match(read.gaps[0].reason, /200-(file|path) cap/)
  }
})

test('#376 uses a bounded decimal file limit and defaults to 200', async () => {
  assert.equal(defaults.MAX_EXPANDED_ARTIFACTS, 200)
  for (const value of ['', '0', '-1', '1.5', '1e3', '300x', 'Infinity', '10001']) {
    assert.equal((await loadArtifacts(value)).MAX_EXPANDED_ARTIFACTS, 200, value)
  }
  assert.equal((await loadArtifacts('1')).MAX_EXPANDED_ARTIFACTS, 1)
  assert.equal((await loadArtifacts('10000')).MAX_EXPANDED_ARTIFACTS, 10000)
})

for (const pattern of ['out/', 'out']) {
  test(`#376 raising the cap permits a full re-review of ${pattern} without waiving missing evidence`, async t => {
    const root = workspace(t, 274)
    const scope = [pattern]
    const partial = defaults.readArtifactScope(root, scope)
    assert.equal(partial.artifacts.length, 200)
    assert.equal(partial.gaps.length, 1)

    // Load the module used by the production workspace audit with the new host setting.
    const { readArtifactScope } = await loadArtifacts('274', '../lib/artifacts.js')
    const { auditTeamWorkspace } = await import('../lib/workspace-audit.js')
    const base = { status: 'completed', attempt: 1, createdAt: 1, updatedAt: 2 }
    const impl = { ...base, kind: 'implementation', id: 'i', subject: 'Build', assignee: 'dev',
      dependencies: [], inScope: ['out/'], changedPaths: [file(274)] }
    const review = (round, read) => ({
      ...base, id: 'r' + round, kind: 'review', subject: 'Review', assignee: 'reviewer',
      dependencies: ['i'], round, reviewedTaskId: 'i', reviewedAttempt: 1, verdict: 'pass',
      findings: [], reviewedScope: scope, reviewedArtifacts: read.artifacts, reviewedGaps: read.gaps,
    })
    const team = {
      id: 't', name: 'team', captainSessionId: 'captain', createdAt: 0, taskSeq: 2,
      members: ['dev', 'reviewer'].map(name => ({ id: name, name, role: name, joinedAt: 0, status: 'idle' })),
      tasks: [impl, review(1, partial)],
    }
    const delivery = () => canDeclareDelivery(team, auditTeamWorkspace(root, team))
    assert.equal(delivery().ok, false, 'the original partial review is still incomplete')
    const narrow = review(2, readArtifactScope(root, [file(1)]))
    team.tasks.push({ ...narrow, reviewedScope: [file(1)] })
    team.taskSeq++
    assert.equal(delivery().ok, false, 'a narrow review cannot cover the missing tail')
    const complete = readArtifactScope(root, scope)
    assert.deepEqual(complete.gaps, [])
    assert.equal(complete.artifacts.length, 274)
    team.tasks.push(review(3, complete))
    team.taskSeq++
    assert.equal(delivery().ok, true, 'the full review now covers the missing files')

    writeFileSync(join(root, file(274)), 'edited')
    assert.equal(delivery().ok, false, 'an edit beyond the old cap must invalidate the new review')
    writeFileSync(join(root, file(274)), '274')
    writeFileSync(join(root, file(275)), '275')
    assert.match(auditTeamWorkspace(root, team).gaps[0].reason, /274-file cap/)
    assert.equal(delivery().ok, false, 'the new cap still blocks incomplete audits')
  })
}
