/** Offline audit-export verification: team-filtered views, limited windows after rotation, and declared local verification. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendSecurityAudit, exportSecurityAudit, verifyExportedAudit, verifySecurityAudit, hashAuditRecord } from '../lib/security-audit.js'

function withDir(run) {
  const root = mkdtempSync(join(tmpdir(), 'at-audit-export-'))
  try { return run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}
const clone = value => JSON.parse(JSON.stringify(value))
function append(root, teamId, index, reason = 'tool allowed') {
  return appendSecurityAudit(root, { type: 'tool_allowed', mode: 'hardened', teamId, memberName: 'coder', sessionId: 'session-1', callId: `call-${index}`, tool: 'read', risk: 'low', approvalRequired: false, code: 'ALLOWED', reason })
}
function codes(result) { return result.issues.map(issue => issue.code) }
function rehash(row) { row.hash = hashAuditRecord(row); return row }

test('full export verifies its chain and rejects a missing, failing or inconsistent declared local verification', () => withDir(root => {
  for (let i = 1; i <= 4; i += 1) append(root, 'team-a', i)
  const exported = exportSecurityAudit(root)
  assert.equal(exported.localVerification.ok, true)
  assert.equal(exported.localVerification.status, 'intact')
  assert.equal(exported.chain.filtered, false)
  const intact = verifyExportedAudit(exported)
  assert.equal(intact.ok, true); assert.equal(intact.status, 'intact'); assert.equal(intact.records, 4); assert.equal(intact.issues.length, 0)
  const missing = clone(exported); delete missing.localVerification
  const missingResult = verifyExportedAudit(missing)
  assert.equal(missingResult.ok, false); assert.ok(codes(missingResult).includes('local_verification_invalid'))
  const malformed = clone(exported); malformed.localVerification = { ok: 'yes', status: 'intact', issues: [] }
  assert.equal(verifyExportedAudit(malformed).ok, false)
  const failed = clone(exported); failed.localVerification = { ok: false, status: 'tampered', issues: [{ code: 'hash_mismatch', severity: 'tamper', detail: 'store copy was tampered' }] }
  const failedResult = verifyExportedAudit(failed)
  assert.equal(failedResult.ok, false); assert.equal(failedResult.status, 'tampered'); assert.ok(codes(failedResult).includes('local_verification_failed'))
  const admittedTamper = clone(exported); admittedTamper.localVerification = { ok: true, status: 'intact', issues: [{ code: 'hash_mismatch', severity: 'tamper', detail: 'contradictory tamper issue' }] }
  assert.ok(codes(verifyExportedAudit(admittedTamper)).includes('local_verification_failed'))
  const emptyClaim = clone(exported); emptyClaim.localVerification = { ok: true, status: 'empty', issues: [] }
  const emptyResult = verifyExportedAudit(emptyClaim)
  assert.equal(emptyResult.ok, false); assert.ok(codes(emptyResult).includes('local_verification_inconsistent'))
  const legacyClaim = clone(exported); legacyClaim.localVerification = { ok: true, status: 'legacy', issues: [] }
  assert.ok(codes(verifyExportedAudit(legacyClaim)).includes('local_verification_inconsistent'))
  const rewritten = clone(exported); rewritten.events[1].reason = 'rewritten reason'; rehash(rewritten.events[1])
  const rewrittenResult = verifyExportedAudit(rewritten)
  assert.equal(rewrittenResult.ok, false); assert.ok(codes(rewrittenResult).includes('chain_break'), 'a rehashed rewrite breaks the next record predecessor link')
  assert.equal(rewritten.localVerification.status, 'intact', 'the declared field alone cannot authenticate a self-consistent rewrite; linkage/hash checks must still do so')
}))

test('team-filtered export treats omitted other-team records as warnings while still rejecting tampering and unsound linkages', () => withDir(root => {
  append(root, 'team-a', 1); append(root, 'team-a', 2); append(root, 'team-b', 3); append(root, 'team-a', 4); append(root, 'team-b', 5); append(root, 'team-a', 6)
  const full = exportSecurityAudit(root)
  const scoped = exportSecurityAudit(root, { teamId: 'team-a' })
  assert.equal(scoped.chain.filtered, true); assert.equal(scoped.scope.teamId, 'team-a')
  assert.deepEqual(scoped.events.map(event => event.seq), [1, 2, 4, 6])
  assert.ok(scoped.events.every(event => event.teamId === 'team-a'))
  const view = verifyExportedAudit(scoped)
  assert.equal(view.ok, true); assert.equal(view.status, 'intact'); assert.equal(view.records, 4)
  assert.deepEqual(codes(view), ['filtered_scope_gap', 'filtered_scope_gap'], 'only the two omitted-record gaps warn; the adjacent same-team pair needs no warning')
  assert.ok(view.issues.every(issue => issue.severity === 'warning'))
  assert.equal(view.trustedHeadChecked, false)
  const anchored = verifyExportedAudit(scoped, { trustedHead: full.chain.head })
  assert.equal(anchored.ok, true); assert.equal(anchored.trustedHeadChecked, true); assert.ok(codes(anchored).every(code => code === 'filtered_scope_gap'), 'the filtered view ends at the full-store trusted head, so its tail is anchored; only omitted-record gap warnings remain')
  append(root, 'team-b', 7)
  const laterHead = exportSecurityAudit(root).chain.head
  const behind = verifyExportedAudit(scoped, { trustedHead: laterHead })
  assert.equal(behind.ok, true); assert.equal(behind.trustedHeadChecked, true); assert.ok(codes(behind).includes('filtered_tail_unverified')); assert.ok(!codes(behind).includes('tail_truncated'))
  const wrongHead = verifyExportedAudit(scoped, { trustedHead: { seq: 6, hash: '0'.repeat(64) } })
  assert.equal(wrongHead.ok, false); assert.ok(codes(wrongHead).includes('head_mismatch'))
  // A modified field without rehashing is tamper even in a filtered view.
  const edited = clone(scoped); edited.events[2].reason = 'changed'; const editedResult = verifyExportedAudit(edited)
  assert.equal(editedResult.ok, false); assert.ok(codes(editedResult).includes('hash_mismatch'))
  // Records adjacent in the full store (seq 1 and seq 2, both team-a) must still link directly. A rehashed predecessor rewrite is tamper.
  const rewired = clone(scoped); rewired.events[1].prev = 'f'.repeat(64); rehash(rewired.events[1])
  const rewiredResult = verifyExportedAudit(rewired)
  assert.equal(rewiredResult.ok, false); assert.ok(codes(rewiredResult).includes('chain_break')); assert.ok(codes(rewiredResult).includes('filtered_scope_gap'))
  // Across an omitted gap, prev must not point at the earlier exported same-team record; that cannot be an honest chain.
  append(root, 'team-a', 8)
  const gapped = exportSecurityAudit(root, { teamId: 'team-a' })
  assert.deepEqual(gapped.events.map(event => event.seq), [1, 2, 4, 6, 8])
  assert.equal(verifyExportedAudit(gapped).ok, true)
  const falseLink = clone(gapped); falseLink.events[2].prev = falseLink.events[1].hash; rehash(falseLink.events[2])
  const falseLinkResult = verifyExportedAudit(falseLink)
  assert.equal(falseLinkResult.ok, false); assert.ok(codes(falseLinkResult).includes('chain_break'))
  assert.ok(codes(falseLinkResult).includes('filtered_scope_gap'))
  // Honest omission of a middle same-team record inside a filtered view is NOT detectable from the view alone: it is a documented limit.
  const omitted = clone(gapped); omitted.events.splice(2, 1)
  const omittedResult = verifyExportedAudit(omitted)
  assert.equal(omittedResult.ok, true); assert.ok(codes(omittedResult).includes('filtered_scope_gap')); assert.ok(omittedResult.issues.every(issue => issue.severity === 'warning'))
  const mislabeled = clone(gapped); mislabeled.chain.filtered = false
  const mislabeledResult = verifyExportedAudit(mislabeled)
  assert.equal(mislabeledResult.ok, false); assert.ok(codes(mislabeledResult).includes('chain_metadata_invalid'))
  const narrowed = clone(gapped); narrowed.chain.filtered = false; narrowed.scope.teamId = null
  const narrowedResult = verifyExportedAudit(narrowed)
  assert.equal(narrowedResult.ok, false, 'claiming a filtered view is unfiltered cannot hide gaps'); assert.ok(codes(narrowedResult).includes('sequence_gap')); assert.ok(codes(narrowedResult).includes('chain_break'))
  const noScope = clone(gapped); delete noScope.scope
  const noScopeResult = verifyExportedAudit(noScope)
  assert.equal(noScopeResult.ok, false); assert.ok(codes(noScopeResult).includes('scope_invalid'), 'a filtered flag without a team scope is malformed')
  const legacyShape = clone(gapped); delete legacyShape.chain.filtered
  assert.equal(verifyExportedAudit(legacyShape).ok, true, 'a team-scoped export without the explicit flag is still treated as a filtered view from its scope, never as a full chain')
  const forged = clone(full); forged.chain.filtered = true; forged.scope.teamId = ''
  const forgedResult = verifyExportedAudit(forged)
  assert.equal(forgedResult.ok, false); assert.ok(codes(forgedResult).includes('scope_invalid'))
}))

test('empty team-filtered view with a full-store trusted head warns instead of claiming tamper or completeness', () => withDir(root => {
  append(root, 'team-b', 1); append(root, 'team-b', 2)
  const full = exportSecurityAudit(root)
  const emptyView = exportSecurityAudit(root, { teamId: 'team-a' })
  assert.equal(emptyView.events.length, 0); assert.equal(emptyView.chain.filtered, true)
  const plain = verifyExportedAudit(emptyView)
  assert.equal(plain.ok, true); assert.equal(plain.status, 'empty')
  const checked = verifyExportedAudit(emptyView, { trustedHead: full.chain.head })
  assert.equal(checked.ok, true); assert.equal(checked.status, 'empty'); assert.equal(checked.trustedHeadChecked, true); assert.ok(codes(checked).includes('filtered_tail_unverified')); assert.ok(!codes(checked).includes('tail_truncated'))
  const unfilteredEmpty = { ...clone(full), events: [] }
  const truncated = verifyExportedAudit(unfilteredEmpty, { trustedHead: full.chain.head })
  assert.equal(truncated.ok, false); assert.ok(codes(truncated).includes('tail_truncated'))
  const ghostHead = clone(emptyView); ghostHead.chain.head = { seq: 1, hash: 'a'.repeat(64) }
  const ghost = verifyExportedAudit(ghostHead)
  assert.equal(ghost.ok, false); assert.ok(codes(ghost).includes('declared_head_mismatch'))
}))

test('limited tail exports after real segment rotation verify as partial windows, while a wrong retained boundary is tamper', () => withDir(root => {
  let rotated = false
  for (let i = 1; i <= 1000 && !rotated; i += 1) {
    // Near-maximum-size metadata records mean each 128 KiB segment holds fewer than 100 records,
    // so the four retained segments stay under the export's 500-record snapshot bound and the
    // export can include the oldest retained record right after the dropped boundary.
    appendSecurityAudit(root, { type: 'tool_allowed', mode: 'hardened', teamId: 'team-a', memberName: `coder-${'m'.repeat(90)}`, sessionId: 's'.repeat(155), callId: `call-${String(i).padStart(4, '0')}-${'c'.repeat(125)}`, tool: `read-${'t'.repeat(150)}`, risk: 'low', approvalRequired: false, code: `ALLOWED-${'C'.repeat(66)}`, reason: `record ${String(i).padStart(4, '0')} ${'x'.repeat(210)}` })
    if (i % 10 === 0) { const dropped = verifySecurityAudit(root).dropped; rotated = dropped !== undefined && dropped !== null }
  }
  assert.equal(rotated, true, 'append loop must trigger a real segment rotation')
  for (let i = 0; i < 6; i += 1) append(root, 'team-a', 2000 + i)
  const head = exportSecurityAudit(root)
  assert.ok(head.chain.dropped !== undefined && head.chain.dropped !== null, 'rotated store reports its dropped retention boundary')
  assert.equal(head.chain.head.seq, exportSecurityAudit(root).events.at(-1).seq)
  const window = exportSecurityAudit(root, { limit: 3 })
  assert.equal(window.events.length, 3)
  assert.ok(window.events[0].seq > window.chain.dropped.seq + 1, 'the limited tail starts after the retention boundary, in the middle of retained records')
  const windowResult = verifyExportedAudit(window)
  assert.equal(windowResult.ok, true); assert.equal(windowResult.status, 'intact'); assert.deepEqual(codes(windowResult), ['partial_window']); assert.ok(windowResult.issues.every(issue => issue.severity === 'warning'))
  const anchoredWindow = verifyExportedAudit(window, { trustedHead: window.chain.head })
  assert.equal(anchoredWindow.ok, true); assert.equal(anchoredWindow.trustedHeadChecked, true)
  const anchoredFull = verifyExportedAudit(head, { trustedHead: head.chain.head })
  assert.equal(anchoredFull.ok, true); assert.equal(anchoredFull.issues.length, 0)
  assert.equal(head.events[0].seq, head.chain.dropped.seq + 1, 'an unlimited export starts exactly after the dropped head')
  assert.equal(head.events[0].prev, head.chain.dropped.hash)
  const brokenBoundary = clone(head); brokenBoundary.events[0].prev = '0'.repeat(64); rehash(brokenBoundary.events[0])
  const boundaryResult = verifyExportedAudit(brokenBoundary)
  assert.equal(boundaryResult.ok, false); assert.ok(codes(boundaryResult).includes('retention_gap'))
}))
