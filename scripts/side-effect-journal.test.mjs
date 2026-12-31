// Side-effect journal contract: durable generations, content-addressed pre-images, receipt states and controlled restore.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  SideEffectJournal, SideEffectJournalError, SIDE_EFFECT_JOURNAL_SCHEMA, SIDE_EFFECT_JOURNAL_VERSION,
  DEFAULT_MAX_RETAINED_BLOBS, DEFAULT_MAX_BLOB_BYTES,
  canonicalSideEffectJson, sideEffectSha256, sideEffectContentSha256, normalizeSideEffectTarget,
  classifySideEffect, listSideEffectClassifications, SIDE_EFFECT_RECOVERY_BOUNDARY, inspectSideEffectJournal, sideEffectJournalPaths,
} from '../lib/side-effect-journal.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const LIB_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'side-effect-journal.js')).href
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const imageOf = (value) => ({ exists: true, sha256: sha256(value), size: Buffer.byteLength(value) })

async function world(t, prefix = 'agent-teams-sidefx-') {
  const base = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = join(base, 'workspace')
  const dir = join(base, 'journal')
  await mkdir(root, { recursive: true })
  return { base, root, dir }
}
async function openJournal(w, extra = {}) {
  return await SideEffectJournal.open({ dir: w.dir, root: w.root, ...extra })
}
async function expectCode(promiseOrFactory, code) {
  let error
  try {
    await (typeof promiseOrFactory === 'function' ? promiseOrFactory() : promiseOrFactory)
  } catch (caught) {
    error = caught
  }
  assert.ok(error, 'expected rejection with code ' + code)
  assert.ok(error instanceof SideEffectJournalError, 'expected SideEffectJournalError, got ' + (error && error.name) + ': ' + (error && error.message))
  assert.equal(error.code, code, 'unexpected error code: ' + error.message)
  return error
}
async function exists(p) { try { await lstat(p); return true } catch { return false } }
async function blobNames(w) { try { return (await readdir(join(w.dir, 'blobs'))).sort() } catch { return [] } }
async function genNames(w) { try { return (await readdir(join(w.dir, 'generations'))).sort() } catch { return [] } }

// A fresh Node process opens the journal, performs one scenario and exits
// immediately (process.exit) without closing handles, simulating a hard crash
// at that exact durable point. The parent process then recovers from disk.
function runChild(scenario, w, ...rest) {
  const script = [
    "import { writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "const [libUrl, dir, root, scenario, ...rest] = process.argv.slice(1)",
    "const { SideEffectJournal } = await import(libUrl)",
    "const journal = await SideEffectJournal.open({ dir, root })",
    "const target = rest[0]",
    "const receiptId = rest[1]",
    "const full = join(root, target)",
    "try {",
    "  if (scenario === 'pending-applied') { const post = rest[2]; await journal.prepareFileEffect({ id: receiptId, operation: 'modify', target, expectedPostImage: { exists: true, sha256: rest[3], size: Buffer.byteLength(post) } }); writeFileSync(full, post); process.exit(0) }",
    "  if (scenario === 'pending-untouched') { await journal.prepareFileEffect({ id: receiptId, operation: 'modify', target }); process.exit(0) }",
    "  if (scenario === 'pending-partial') { await journal.prepareFileEffect({ id: receiptId, operation: 'modify', target }); writeFileSync(full, rest[2]); process.exit(0) }",
    "  if (scenario === 'committed') { await journal.prepareFileEffect({ id: receiptId, operation: 'modify', target }); writeFileSync(full, rest[2]); await journal.commitSideEffect(receiptId); process.exit(0) }",
    "  if (scenario === 'rolled-back') { await journal.prepareFileEffect({ id: receiptId, operation: 'modify', target }); writeFileSync(full, rest[2]); const result = await journal.abortSideEffect(receiptId); if (result.outcome !== 'restored') process.exit(3); process.exit(0) }",
    "  if (scenario === 'unknown') { await journal.prepareFileEffect({ id: receiptId, operation: 'modify', target }); writeFileSync(full, rest[2]); await journal.markSideEffectUnknown(receiptId, 'child lost confirmation'); process.exit(0) }",
    "  process.exit(9)",
    "} catch (error) { process.stderr.write(String(error && error.stack || error)); process.exit(1) }",
  ].join('\n')
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, LIB_URL, w.dir, w.root, scenario, ...rest], { cwd: REPO_ROOT, encoding: 'utf8' })
}

test('prepare snapshots a content-addressed pre-image; prepare/commit are idempotent; generations are durable, checksummed and chained', async (t) => {
  const w = await world(t)
  const original = 'original-content-v1'
  const post = 'agent-written-content-v2'
  await mkdir(join(w.root, 'notes'), { recursive: true })
  await writeFile(join(w.root, 'notes', 'draft.txt'), original)
  const journal = await openJournal(w)
  assert.equal(journal.generationNumber, 0)
  assert.equal(journal.revisionDigest, null)
  assert.match(journal.sessionId, /^[0-9a-f-]{36}$/)
  assert.equal(journal.maxRetainedBlobs, DEFAULT_MAX_RETAINED_BLOBS)
  assert.equal(journal.maxBlobBytes, DEFAULT_MAX_BLOB_BYTES)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'empty')

  const r1 = await journal.prepareFileEffect({ id: 'fx-1', operation: 'modify', target: './notes//draft.txt', intent: 'write:call-1', note: 'write_file\ntool', expectedPostImage: imageOf(post) })
  assert.equal(r1.status, 'pending')
  assert.equal(r1.target, 'notes/draft.txt')
  assert.equal(r1.operation, 'modify')
  assert.equal(r1.preImage.exists, true)
  assert.equal(r1.preImage.sha256, sha256(original))
  assert.equal(r1.preImage.size, Buffer.byteLength(original))
  assert.equal(r1.ownerSession, journal.sessionId)
  assert.equal(r1.ownerPid, process.pid)
  assert.equal(r1.restoreCount, 0)
  assert.equal(r1.clientIntent, 'write:call-1')
  assert.equal(r1.note, 'write_file tool')
  assert.equal(journal.generationNumber, 1)
  assert.equal(await readFile(join(w.root, 'notes', 'draft.txt'), 'utf8'), original, 'prepare must never touch the target')

  // Content-addressed blob store holds the exact pre-image under its SHA-256.
  const blobsDir = join(w.dir, 'blobs')
  assert.deepEqual(await readdir(blobsDir), [sha256(original)])
  assert.equal(await readFile(join(blobsDir, sha256(original)), 'utf8'), original)
  assert.equal(sideEffectContentSha256(Buffer.from(original)), sha256(original))

  // Durable layout: contiguous generation file + head pointer + canonical checksummed envelope.
  const gens = await genNames(w)
  assert.deepEqual(gens, ['00000000000000000001.json'])
  const genRaw = readFileSync(join(w.dir, 'generations', gens[0]))
  assert.equal(existsSync(join(w.dir, 'head.json')), true)
  const inspection1 = await inspectSideEffectJournal(w.dir)
  assert.equal(inspection1.status, 'valid')
  assert.equal(inspection1.generation, 1)
  assert.equal(inspection1.revisionDigest, sha256(genRaw))
  assert.deepEqual(inspection1.pendingReceiptIds, ['fx-1'])
  assert.equal(inspection1.receiptCount, 1)
  assert.equal(inspection1.receipts[0].preImage.sha256, sha256(original))
  const head = JSON.parse(readFileSync(join(w.dir, 'head.json'), 'utf8'))
  assert.equal(head.schema, 'agent-teams-side-effect-journal-head')
  assert.equal(head.generation, 1)
  assert.equal(head.digest, inspection1.revisionDigest)
  const rawGen = JSON.parse(genRaw.toString('utf8'))
  assert.equal(rawGen.schema, SIDE_EFFECT_JOURNAL_SCHEMA)
  assert.equal(rawGen.version, SIDE_EFFECT_JOURNAL_VERSION)
  assert.equal(rawGen.generation, 1)
  assert.equal(rawGen.previousDigest, null)
  const { checksum, ...genBody } = rawGen
  assert.equal(sideEffectSha256(genBody), checksum)
  assert.deepEqual(await readdir(join(w.dir, 'generations')), ['00000000000000000001.json'], 'no temp leftovers after durable write')
  assert.deepEqual(await readdir(w.dir).then(names => names.filter(n => n.endsWith('.tmp'))), [])

  // Idempotent prepare replay: same receipt, no new generation, no re-snapshot.
  const replay = await journal.prepareFileEffect({ id: 'fx-1', operation: 'modify', target: 'notes\\draft.txt', intent: 'write:call-1' })
  assert.deepEqual(replay, r1)
  assert.equal(journal.generationNumber, 1)
  // Reusing the id for a different intent/operation/target is a conflict.
  await expectCode(journal.prepareFileEffect({ id: 'fx-1', operation: 'delete', target: 'notes/draft.txt' }), 'idempotency_conflict')
  await expectCode(journal.prepareFileEffect({ id: 'fx-1', operation: 'modify', target: 'notes/other.txt' }), 'idempotency_conflict')
  await expectCode(journal.prepareFileEffect({ id: 'fx-1', operation: 'modify', target: 'notes/draft.txt', intent: 'write:call-DIFFERENT' }), 'idempotency_conflict')
  assert.equal(journal.generationNumber, 1)

  // Committing before the declared effect landed is refused and changes nothing.
  await expectCode(journal.commitSideEffect('fx-1'), 'commit_mismatch')
  assert.equal(journal.getReceipt('fx-1').status, 'pending')
  assert.equal(journal.generationNumber, 1)

  // Apply the effect, then commit: the actual observed post-image is recorded.
  await writeFile(join(w.root, 'notes', 'draft.txt'), post)
  const committed = await journal.commitSideEffect('fx-1')
  assert.equal(committed.status, 'committed')
  assert.equal(committed.postImage.exists, true)
  assert.equal(committed.postImage.sha256, sha256(post))
  assert.equal(typeof committed.committedAt, 'number')
  assert.equal(journal.generationNumber, 2)
  // Idempotent commit replay.
  const committedAgain = await journal.commitSideEffect('fx-1')
  assert.deepEqual(committedAgain, committed)
  assert.equal(journal.generationNumber, 2)
  // Generation 2 links to the raw digest of generation 1.
  const gens2 = await genNames(w)
  assert.deepEqual(gens2, ['00000000000000000001.json', '00000000000000000002.json'])
  const gen2 = JSON.parse(readFileSync(join(w.dir, 'generations', gens2[1]), 'utf8'))
  assert.equal(gen2.previousDigest, sha256(genRaw))
  assert.equal(JSON.parse(readFileSync(join(w.dir, 'head.json'), 'utf8')).generation, 2)

  // A fresh handle (new owner session) sees the same committed state; nothing is unconfirmed.
  const reopened = await openJournal(w)
  assert.equal(reopened.generationNumber, 2)
  assert.notEqual(reopened.sessionId, journal.sessionId)
  assert.deepEqual(reopened.getReceipt('fx-1'), committed)
  assert.deepEqual(reopened.unconfirmedReceipts(), [])
  assert.deepEqual(await reopened.listReceipts('committed'), [committed])
  assert.equal(reopened.listReceipts('pending').length, 0)
  await reopened.close()

  // Closed handles refuse mutations.
  await journal.close()
  await expectCode(journal.prepareFileEffect({ id: 'after-close', operation: 'create', target: 'new.txt' }), 'journal_closed')
  await expectCode(journal.commitSideEffect('fx-1'), 'journal_closed')
})

test('controlled restore covers modify, create and delete; restores are idempotent and release blobs', async (t) => {
  const w = await world(t)
  const original = 'pre-image-for-modify'
  const post = 'post-image-for-modify'
  await writeFile(join(w.root, 'modify.txt'), original)
  const journal = await openJournal(w)

  const pending = await journal.prepareFileEffect({ id: 'mod', operation: 'modify', target: 'modify.txt' })
  assert.equal(pending.status, 'pending')
  await writeFile(join(w.root, 'modify.txt'), post)
  const committed = await journal.commitSideEffect('mod')
  assert.equal(committed.postImage.sha256, sha256(post))
  await expectCode(journal.abortSideEffect('mod'), 'receipt_committed')
  const genBefore = journal.generationNumber

  const restored = await journal.restoreSideEffect('mod')
  assert.equal(restored.outcome, 'restored')
  assert.equal(restored.changed, true)
  assert.equal(restored.receipt.status, 'rolled_back')
  assert.equal(typeof restored.receipt.rolledBackAt, 'number')
  assert.equal(restored.receipt.restoreCount, 1)
  assert.equal(restored.receipt.committedAt, committed.committedAt, 'commit history is retained for audit')
  assert.deepEqual(restored.receipt.postImage, committed.postImage)
  assert.equal(await readFile(join(w.root, 'modify.txt'), 'utf8'), original)
  assert.deepEqual(await blobNames(w), [], 'rolled-back pre-image blob is released')
  assert.equal(journal.generationNumber, genBefore + 1)

  // Restore and abort are idempotent on rolled_back receipts: no write, no new generation.
  const again = await journal.restoreSideEffect('mod')
  assert.equal(again.outcome, 'already_rolled_back')
  assert.equal(again.changed, false)
  assert.equal(again.receipt.restoreCount, 1)
  assert.deepEqual(again.receipt, restored.receipt)
  const againAbort = await journal.abortSideEffect('mod')
  assert.equal(againAbort.outcome, 'already_rolled_back')
  assert.equal(againAbort.changed, false)
  assert.equal(journal.generationNumber, genBefore + 1)
  await expectCode(journal.commitSideEffect('mod'), 'receipt_terminal')
  assert.equal(await readFile(join(w.root, 'modify.txt'), 'utf8'), original)
  // Replaying prepare for the same id after rollback returns the terminal receipt without re-snapshotting.
  const replay = await journal.prepareFileEffect({ id: 'mod', operation: 'modify', target: 'modify.txt' })
  assert.deepEqual(replay, restored.receipt)
  assert.equal(journal.generationNumber, genBefore + 1)

  // create -> restore removes the created file (and never removes directories).
  const createdPending = await journal.prepareFileEffect({ id: 'create-1', operation: 'create', target: 'fresh/created.txt', expectedPostImage: imageOf('brand-new') })
  assert.deepEqual(createdPending.preImage, { exists: false })
  await mkdir(join(w.root, 'fresh'), { recursive: true })
  await writeFile(join(w.root, 'fresh', 'created.txt'), 'brand-new')
  const createdCommitted = await journal.commitSideEffect('create-1')
  assert.equal(createdCommitted.postImage.exists, true)
  assert.equal(createdCommitted.postImage.sha256, sha256('brand-new'))
  const createdRestored = await journal.restoreSideEffect('create-1')
  assert.equal(createdRestored.outcome, 'restored')
  assert.equal(createdRestored.changed, true)
  assert.equal(await exists(join(w.root, 'fresh', 'created.txt')), false)
  assert.equal(await exists(join(w.root, 'fresh')), true, 'directories are never removed by file restore')
  const createdAgain = await journal.restoreSideEffect('create-1')
  assert.equal(createdAgain.outcome, 'already_rolled_back')
  assert.equal(createdAgain.changed, false)
  // create on an existing target is refused; modify/delete on a missing target is refused.
  await expectCode(journal.prepareFileEffect({ id: 'create-existing', operation: 'create', target: 'modify.txt' }), 'pre_image_state_mismatch')
  await expectCode(journal.prepareFileEffect({ id: 'modify-missing', operation: 'modify', target: 'missing.txt' }), 'pre_image_state_mismatch')
  await expectCode(journal.prepareFileEffect({ id: 'delete-missing', operation: 'delete', target: 'missing.txt' }), 'pre_image_state_mismatch')

  // delete -> restore recreates the deleted file with its pre-image bytes.
  const deletable = 'to-be-deleted-preimage'
  await writeFile(join(w.root, 'gone.txt'), deletable)
  const deletedPending = await journal.prepareFileEffect({ id: 'del-1', operation: 'delete', target: 'gone.txt', expectedPostImage: { exists: false } })
  assert.equal(deletedPending.preImage.exists, true)
  assert.equal(deletedPending.preImage.sha256, sha256(deletable))
  await unlink(join(w.root, 'gone.txt'))
  const deletedCommitted = await journal.commitSideEffect('del-1')
  assert.deepEqual(deletedCommitted.postImage, { exists: false })
  const deletedRestored = await journal.restoreSideEffect('del-1')
  assert.equal(deletedRestored.outcome, 'restored')
  assert.equal(deletedRestored.changed, true)
  assert.equal(await readFile(join(w.root, 'gone.txt'), 'utf8'), deletable)
  assert.deepEqual(await blobNames(w), [])
  await journal.close()
})

test('receipt state machine: unknown, commit after unknown, live-pending abort and invalid transitions', async (t) => {
  const w = await world(t)
  await writeFile(join(w.root, 'a.txt'), 'A-original')
  await writeFile(join(w.root, 'b.txt'), 'B-original')
  await writeFile(join(w.root, 'c.txt'), 'C-original')
  const journal = await openJournal(w)

  const a = await journal.prepareFileEffect({ id: 'a', operation: 'modify', target: 'a.txt' })
  assert.equal(a.status, 'pending')
  const unknown = await journal.markSideEffectUnknown('a', 'tool timed out\nwhile writing')
  assert.equal(unknown.status, 'unknown')
  assert.equal(typeof unknown.unknownAt, 'number')
  assert.equal(unknown.unknownReason, 'tool timed out while writing')
  const genAfterUnknown = journal.generationNumber
  const unknownAgain = await journal.markSideEffectUnknown('a', 'different reason')
  assert.deepEqual(unknownAgain, unknown)
  assert.equal(journal.generationNumber, genAfterUnknown, 'idempotent unknown transition writes no generation')
  await writeFile(join(w.root, 'a.txt'), 'A-post')
  const committedFromUnknown = await journal.commitSideEffect('a')
  assert.equal(committedFromUnknown.status, 'committed')
  assert.equal(committedFromUnknown.postImage.sha256, sha256('A-post'))
  assert.equal(committedFromUnknown.unknownReason, 'tool timed out while writing', 'unknown evidence is retained for audit')
  await expectCode(journal.markSideEffectUnknown('a'), 'invalid_transition')
  const restoredA = await journal.restoreSideEffect('a')
  assert.equal(restoredA.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'a.txt'), 'utf8'), 'A-original')

  // unknown receipt whose target is still the pre-image: abort marks rolled_back without rewriting the file.
  await journal.prepareFileEffect({ id: 'b', operation: 'modify', target: 'b.txt' })
  await journal.markSideEffectUnknown('b')
  const abortedB = await journal.abortSideEffect('b')
  assert.equal(abortedB.outcome, 'already_at_pre_image')
  assert.equal(abortedB.changed, false)
  assert.equal(abortedB.receipt.status, 'rolled_back')
  assert.equal(await readFile(join(w.root, 'b.txt'), 'utf8'), 'B-original')

  // Live pending abort: the owner cancels an in-flight/partial effect without any baseline.
  const cPending = await journal.prepareFileEffect({ id: 'c', operation: 'modify', target: 'c.txt' })
  assert.equal(cPending.expectedPostImage, undefined)
  await writeFile(join(w.root, 'c.txt'), 'C-partial-write')
  const genBeforeC = journal.generationNumber
  const abortedC = await journal.abortSideEffect('c')
  assert.equal(abortedC.outcome, 'restored')
  assert.equal(abortedC.changed, true)
  assert.equal(await readFile(join(w.root, 'c.txt'), 'utf8'), 'C-original')
  const abortedC2 = await journal.abortSideEffect('c')
  assert.equal(abortedC2.outcome, 'already_rolled_back')
  assert.equal(abortedC2.changed, false)
  assert.equal(journal.generationNumber, genBeforeC + 1)

  // Invalid ids and missing receipts.
  await expectCode(journal.commitSideEffect('missing-id'), 'receipt_not_found')
  await expectCode(journal.restoreSideEffect('missing-id'), 'receipt_not_found')
  await expectCode(journal.abortSideEffect('missing-id'), 'receipt_not_found')
  await expectCode(journal.markSideEffectUnknown('missing-id'), 'receipt_not_found')
  for (const bad of ['', '../x', 'a b', 'x/y', '-leading', 'a'.repeat(129)]) await expectCode(journal.commitSideEffect(bad), 'invalid_receipt_id')
  // Auto-generated ids and invalid options.
  const auto = await journal.prepareFileEffect({ operation: 'create', target: 'auto.txt' })
  assert.match(auto.id, /^se-[0-9a-f-]{36}$/)
  assert.equal(auto.status, 'pending')
  // A pending receipt of this session is not reported as unconfirmed.
  assert.deepEqual(journal.unconfirmedReceipts(), [])
  await journal.abortSideEffect(auto.id)
  await expectCode(journal.prepareFileEffect({ id: 'bad-op', operation: 'rename', target: 'x.txt' }), 'invalid_options')
  await expectCode(journal.prepareFileEffect({ id: 'bad-image', operation: 'modify', target: 'a.txt', expectedPostImage: { exists: true, sha256: 'nope', size: 1 } }), 'invalid_options')
  await expectCode(journal.prepareFileEffect({ id: 'bad id', operation: 'create', target: 'x.txt' }), 'invalid_receipt_id')
  await expectCode(SideEffectJournal.open({ dir: w.dir, root: w.root, maxRetainedBlobs: 0 }), 'invalid_options')
  await expectCode(SideEffectJournal.open({ dir: w.dir, root: w.root, maxBlobBytes: -1 }), 'invalid_options')
  await expectCode(SideEffectJournal.open({ dir: '', root: w.root }), 'invalid_options')
  await expectCode(inspectSideEffectJournal(''), 'invalid_options')
  await journal.close()
})

test('fresh child processes: unconfirmed pending receipts are detected after hard exits and recovered as unknown across every state', async (t) => {
  const w = await world(t)
  let journal = await openJournal(w)
  const gen = () => journal.generationNumber

  // --- crash after prepare + effect applied, before commit (expected baseline declared) ---
  const appliedOrig = 'applied-original'; const appliedPost = 'applied-post-content'
  await writeFile(join(w.root, 'applied.txt'), appliedOrig)
  await journal.close()
  runChild('pending-applied', w, 'applied.txt', 'crash-applied', appliedPost, sha256(appliedPost))
  assert.equal(await readFile(join(w.root, 'applied.txt'), 'utf8'), appliedPost)
  let inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'valid')
  assert.deepEqual(inspected.pendingReceiptIds, ['crash-applied'], 'the dead child left an unconfirmed pending receipt')
  assert.equal(inspected.receipts[0].ownerPid === process.pid, false)
  journal = await openJournal(w)
  const unconfirmed = journal.unconfirmedReceipts()
  assert.deepEqual(unconfirmed.map(r => [r.id, r.status]), [['crash-applied', 'pending']])
  const genBeforeRecover = gen()
  const recovered = await journal.recoverUnconfirmedReceipts({ reason: 'parent recovery after child crash' })
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].status, 'unknown')
  assert.equal(typeof recovered[0].unknownAt, 'number')
  assert.equal(recovered[0].unknownReason, 'parent recovery after child crash')
  assert.equal(gen(), genBeforeRecover + 1, 'recovery persists one new generation')
  assert.deepEqual(journal.unconfirmedReceipts(), [])
  assert.deepEqual(await journal.recoverUnconfirmedReceipts(), [], 'second recovery is a no-op')
  assert.equal(gen(), genBeforeRecover + 1)
  inspected = await inspectSideEffectJournal(w.dir)
  assert.deepEqual(inspected.pendingReceiptIds, [])
  assert.equal(inspected.receipts[0].status, 'unknown')
  // The declared expected post-image is the crash baseline: restore is allowed without force.
  const restoredApplied = await journal.restoreSideEffect('crash-applied')
  assert.equal(restoredApplied.outcome, 'restored')
  assert.equal(restoredApplied.changed, true)
  assert.equal(restoredApplied.receipt.status, 'rolled_back')
  assert.equal(await readFile(join(w.root, 'applied.txt'), 'utf8'), appliedOrig)
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.receipts.find(r => r.id === 'crash-applied').status, 'rolled_back')

  // --- crash after prepare, before any effect ---
  await writeFile(join(w.root, 'untouched.txt'), 'untouched-original')
  await journal.close()
  runChild('pending-untouched', w, 'untouched.txt', 'crash-untouched')
  journal = await openJournal(w)
  assert.deepEqual(journal.unconfirmedReceipts().map(r => r.id), ['crash-untouched'])
  const [recU] = await journal.recoverUnconfirmedReceipts()
  assert.equal(recU.status, 'unknown')
  const restoredUntouched = await journal.restoreSideEffect('crash-untouched')
  assert.equal(restoredUntouched.outcome, 'already_at_pre_image')
  assert.equal(restoredUntouched.changed, false)
  assert.equal(restoredUntouched.receipt.status, 'rolled_back')
  assert.equal(await readFile(join(w.root, 'untouched.txt'), 'utf8'), 'untouched-original')
  // Idempotent after a reopen by yet another owner session.
  await journal.close()
  journal = await openJournal(w)
  assert.deepEqual(journal.unconfirmedReceipts(), [])
  assert.equal((await journal.restoreSideEffect('crash-untouched')).outcome, 'already_rolled_back')

  // --- crash after commit ---
  const committedOrig = 'committed-original'; const committedPost = 'committed-post'
  await writeFile(join(w.root, 'committed.txt'), committedOrig)
  await journal.close()
  runChild('committed', w, 'committed.txt', 'crash-committed', committedPost)
  journal = await openJournal(w)
  assert.deepEqual(journal.unconfirmedReceipts(), [], 'a committed receipt is confirmed')
  const committedReceipt = journal.getReceipt('crash-committed')
  assert.equal(committedReceipt.status, 'committed')
  assert.equal(committedReceipt.postImage.sha256, sha256(committedPost))
  const genBeforeRestore = gen()
  const restoredCommitted = await journal.restoreSideEffect('crash-committed')
  assert.equal(restoredCommitted.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'committed.txt'), 'utf8'), committedOrig)
  assert.equal(gen(), genBeforeRestore + 1)

  // --- crash after abort/rollback ---
  const abortedOrig = 'aborted-original'; const abortedPost = 'aborted-post'
  await writeFile(join(w.root, 'aborted.txt'), abortedOrig)
  await journal.close()
  runChild('rolled-back', w, 'aborted.txt', 'crash-aborted', abortedPost)
  assert.equal(await readFile(join(w.root, 'aborted.txt'), 'utf8'), abortedOrig)
  journal = await openJournal(w)
  assert.deepEqual(journal.unconfirmedReceipts(), [])
  const abortedReceipt = journal.getReceipt('crash-aborted')
  assert.equal(abortedReceipt.status, 'rolled_back')
  assert.equal(abortedReceipt.restoreCount, 1)
  assert.equal(typeof abortedReceipt.rolledBackAt, 'number')
  assert.equal((await journal.restoreSideEffect('crash-aborted')).outcome, 'already_rolled_back')

  // --- crash after explicit unknown ---
  await writeFile(join(w.root, 'unknown.txt'), 'unknown-original')
  await journal.close()
  runChild('unknown', w, 'unknown.txt', 'crash-unknown', 'unknown-post')
  journal = await openJournal(w)
  assert.deepEqual(journal.unconfirmedReceipts(), [], 'an already-classified unknown is not pending')
  const unknownReceipt = journal.getReceipt('crash-unknown')
  assert.equal(unknownReceipt.status, 'unknown')
  assert.equal(unknownReceipt.unknownReason, 'child lost confirmation')
  const genUnknown = gen()
  await expectCode(journal.restoreSideEffect('crash-unknown'), 'post_image_unverified')
  assert.equal(gen(), genUnknown)
  assert.equal(journal.getReceipt('crash-unknown').status, 'unknown')
  assert.equal(await readFile(join(w.root, 'unknown.txt'), 'utf8'), 'unknown-post')
  const forcedUnknown = await journal.restoreSideEffect('crash-unknown', { force: true })
  assert.equal(forcedUnknown.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'unknown.txt'), 'utf8'), 'unknown-original')

  // --- crash mid-write leaving a partial target, never committed ---
  await writeFile(join(w.root, 'partial.txt'), 'partial-original')
  await journal.close()
  runChild('pending-partial', w, 'partial.txt', 'crash-partial', 'partial-')
  journal = await openJournal(w)
  assert.deepEqual(journal.unconfirmedReceipts().map(r => r.id), ['crash-partial'])
  await journal.recoverUnconfirmedReceipts()
  await expectCode(journal.restoreSideEffect('crash-partial'), 'post_image_unverified')
  assert.equal(await readFile(join(w.root, 'partial.txt'), 'utf8'), 'partial-')
  const forcedPartial = await journal.restoreSideEffect('crash-partial', { force: true })
  assert.equal(forcedPartial.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'partial.txt'), 'utf8'), 'partial-original')

  // --- final on-disk state is coherent and no temp files were left by crashed children ---
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'valid')
  assert.equal(inspected.pendingReceiptIds.length, 0)
  assert.equal(inspected.receipts.length, 6)
  assert.deepEqual(inspected.receipts.map(r => r.status), ['rolled_back', 'rolled_back', 'rolled_back', 'rolled_back', 'rolled_back', 'rolled_back'])
  assert.deepEqual((await readdir(join(w.dir, 'generations'))).filter(name => name.endsWith('.tmp')), [])
  assert.deepEqual((await readdir(w.dir)).filter(name => name.endsWith('.tmp')), [])
  assert.deepEqual(await blobNames(w), [])
  await journal.close()
})

test('restore refuses post-image drift and unverified targets unless explicitly forced; already-restored disks reconcile idempotently', async (t) => {
  const w = await world(t)
  const original = 'drift-original'; const intended = 'drift-intended'; const drifted = 'drift-external-edit'
  await writeFile(join(w.root, 'drift.txt'), original)
  await writeFile(join(w.root, 'u1.txt'), 'U1-original')
  await writeFile(join(w.root, 'u2.txt'), 'U2-original')
  await writeFile(join(w.root, 'ext.txt'), 'E-original')
  const journal = await openJournal(w)

  // Committed receipt with a recorded post-image.
  await journal.prepareFileEffect({ id: 'drift', operation: 'modify', target: 'drift.txt', expectedPostImage: imageOf(intended) })
  await writeFile(join(w.root, 'drift.txt'), intended)
  const committed = await journal.commitSideEffect('drift')
  assert.equal(committed.postImage.sha256, sha256(intended))
  // Someone edits the target after the committed effect: post-image drift.
  await writeFile(join(w.root, 'drift.txt'), drifted)
  const gen = journal.generationNumber
  const driftError = await expectCode(journal.restoreSideEffect('drift'), 'post_image_drift')
  assert.equal(driftError.details.target, 'drift.txt')
  assert.equal(driftError.details.expected.sha256, sha256(intended))
  assert.equal(driftError.details.observed.sha256, sha256(drifted))
  assert.equal(await readFile(join(w.root, 'drift.txt'), 'utf8'), drifted, 'refusal must not touch the drifted target')
  assert.equal(journal.getReceipt('drift').status, 'committed')
  assert.equal(journal.generationNumber, gen, 'refusal writes no generation')
  // The recorded postImage stays authoritative even when the caller proposes another baseline.
  await expectCode(journal.restoreSideEffect('drift', { expectedPostImage: imageOf(drifted) }), 'post_image_drift')
  assert.equal(await readFile(join(w.root, 'drift.txt'), 'utf8'), drifted)
  // Explicit force accepts overwriting the drift and restores the pre-image.
  const forced = await journal.restoreSideEffect('drift', { force: true })
  assert.equal(forced.outcome, 'restored')
  assert.equal(forced.changed, true)
  assert.equal(forced.receipt.status, 'rolled_back')
  assert.equal(await readFile(join(w.root, 'drift.txt'), 'utf8'), original)

  // Unknown receipt with NO baseline: any changed target is unverified until force or evidence is supplied.
  await journal.prepareFileEffect({ id: 'u1', operation: 'modify', target: 'u1.txt' })
  await writeFile(join(w.root, 'u1.txt'), 'U1-post')
  await journal.markSideEffectUnknown('u1', 'lost ack')
  const genU = journal.generationNumber
  const unverifiedError = await expectCode(journal.restoreSideEffect('u1'), 'post_image_unverified')
  assert.equal(unverifiedError.details.target, 'u1.txt')
  assert.equal(await readFile(join(w.root, 'u1.txt'), 'utf8'), 'U1-post')
  assert.equal(journal.getReceipt('u1').status, 'unknown')
  assert.equal(journal.generationNumber, genU)
  // A caller-supplied baseline that matches the observed target is explicit evidence and needs no force.
  const viaEvidence = await journal.restoreSideEffect('u1', { expectedPostImage: imageOf('U1-post') })
  assert.equal(viaEvidence.outcome, 'restored')
  assert.equal(viaEvidence.receipt.status, 'rolled_back')
  assert.equal(await readFile(join(w.root, 'u1.txt'), 'utf8'), 'U1-original')

  // Caller-supplied baseline that does not match is still drift; force accepts it.
  await journal.prepareFileEffect({ id: 'u2', operation: 'modify', target: 'u2.txt' })
  await writeFile(join(w.root, 'u2.txt'), 'U2-post')
  await journal.markSideEffectUnknown('u2')
  await expectCode(journal.restoreSideEffect('u2', { expectedPostImage: imageOf('something-else') }), 'post_image_drift')
  assert.equal(await readFile(join(w.root, 'u2.txt'), 'utf8'), 'U2-post')
  const forcedU2 = await journal.restoreSideEffect('u2', { force: true })
  assert.equal(forcedU2.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'u2.txt'), 'utf8'), 'U2-original')

  // Crash window after the pre-image reached disk but before rolled_back was persisted:
  // a committed receipt whose target already equals the pre-image reconciles without rewriting.
  await journal.prepareFileEffect({ id: 'ext', operation: 'modify', target: 'ext.txt', expectedPostImage: imageOf('E-post') })
  await writeFile(join(w.root, 'ext.txt'), 'E-post')
  await journal.commitSideEffect('ext')
  await writeFile(join(w.root, 'ext.txt'), 'E-original') // simulate the written pre-image without receipt update
  const genE = journal.generationNumber
  const reconciled = await journal.restoreSideEffect('ext')
  assert.equal(reconciled.outcome, 'already_at_pre_image')
  assert.equal(reconciled.changed, false)
  assert.equal(reconciled.receipt.status, 'rolled_back')
  assert.equal(reconciled.receipt.restoreCount, 1)
  assert.equal(journal.generationNumber, genE + 1)
  assert.equal((await journal.restoreSideEffect('ext')).outcome, 'already_rolled_back')
  assert.equal(await readFile(join(w.root, 'ext.txt'), 'utf8'), 'E-original')
  await journal.close()
})

test('tampered, truncated, forked or schema-invalid journals are detected and never trusted, repaired or mutated', async (t) => {
  const w = await world(t)
  await writeFile(join(w.root, 'a.txt'), 'A0')
  await writeFile(join(w.root, 'b.txt'), 'B0')
  const journal = await openJournal(w)
  await journal.prepareFileEffect({ id: 'a', operation: 'modify', target: 'a.txt', expectedPostImage: imageOf('A1') })
  await writeFile(join(w.root, 'a.txt'), 'A1')
  await journal.commitSideEffect('a')
  await journal.prepareFileEffect({ id: 'b', operation: 'modify', target: 'b.txt', expectedPostImage: imageOf('B1') })
  await writeFile(join(w.root, 'b.txt'), 'B1')
  await journal.commitSideEffect('b')
  assert.equal(journal.generationNumber, 4)
  await journal.close()
  const paths = sideEffectJournalPaths(w.dir)
  const gen1Path = join(paths.generations, '00000000000000000001.json')
  const gen3Path = join(paths.generations, '00000000000000000003.json')
  const gen4Path = join(paths.generations, '00000000000000000004.json')
  const originalGen1 = readFileSync(gen1Path)
  const originalGen3 = readFileSync(gen3Path)
  const originalGen4 = readFileSync(gen4Path)
  const originalHead = readFileSync(paths.head)
  const originalBlobs = await blobNames(w)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'valid')
  assert.deepEqual(originalBlobs, [sha256('A0'), sha256('B0')].sort())

  // 1. Tamper the latest generation body without fixing the checksum.
  const tampered = originalGen3.toString('utf8').replace('"committed"', '"pending"')
  assert.notEqual(tampered, originalGen3.toString('utf8'))
  writeFileSync(gen3Path, tampered)
  let inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.equal(inspected.generation, 0)
  assert.equal(inspected.receipts, undefined, 'corrupt journals never expose receipts as trusted state')
  assert.equal(inspected.corruptGeneration, 3)
  assert.match(inspected.reason, /generation 3:/)
  await expectCode(openJournal(w), 'journal_corrupt')
  assert.equal(readFileSync(gen3Path, 'utf8'), tampered, 'corrupt bytes are preserved untouched')
  assert.deepEqual(await genNames(w), ['00000000000000000001.json', '00000000000000000002.json', '00000000000000000003.json', '00000000000000000004.json'], 'opening a corrupt journal writes nothing')
  assert.equal(readFileSync(join(w.root, 'a.txt'), 'utf8'), 'A1')
  assert.equal(readFileSync(join(w.root, 'b.txt'), 'utf8'), 'B1')
  writeFileSync(gen3Path, originalGen3)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'valid')

  // 2. Schema-invalid receipt inside a checksum-valid, head-consistent rewrite is rejected structurally.
  const gen4 = JSON.parse(originalGen4.toString('utf8'))
  gen4.journal.receipts[0].status = 'bogus'
  const { checksum: _dropChecksum, ...gen4Body } = gen4
  const forgedRaw = canonicalSideEffectJson({ ...gen4Body, checksum: sideEffectSha256(gen4Body) }) + '\n'
  writeFileSync(gen4Path, forgedRaw)
  writeFileSync(paths.head, canonicalSideEffectJson({ schema: 'agent-teams-side-effect-journal-head', version: 1, generation: 4, digest: sha256(Buffer.from(forgedRaw, 'utf8')) }) + '\n')
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /generation 4:/)
  assert.match(inspected.reason, /invalid status/)
  await expectCode(openJournal(w), 'journal_corrupt')
  writeFileSync(gen4Path, originalGen4)
  writeFileSync(paths.head, originalHead)

  // 3. head.json digest mismatch.
  const headObject = JSON.parse(originalHead.toString('utf8'))
  writeFileSync(paths.head, canonicalSideEffectJson({ ...headObject, digest: 'f'.repeat(64) }) + '\n')
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /head digest does not match generation 4/)
  await expectCode(openJournal(w), 'journal_corrupt')
  writeFileSync(paths.head, originalHead)

  // 4. Truncation: head points to a generation whose file was deleted.
  const savedGen4 = readFileSync(gen4Path)
  unlinkSync(gen4Path)
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /head points to missing generation 4/)
  await expectCode(openJournal(w), 'journal_corrupt')
  assert.equal(readFileSync(join(w.root, 'b.txt'), 'utf8'), 'B1', 'detection never rolls the target back implicitly')
  writeFileSync(gen4Path, savedGen4)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'valid')

  // 5. Chain gap: a middle generation disappears.
  renameSync(gen3Path, gen3Path + '.gap')
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /chain gap/)
  renameSync(gen3Path + '.gap', gen3Path)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'valid')

  // 6. Tampering an older generation breaks the chain even though the latest generation and head are untouched.
  writeFileSync(gen1Path, originalGen1.toString('utf8').replace('"pending"', '"unknown"'))
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /generation 1:/)
  writeFileSync(gen1Path, originalGen1)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'valid')

  // 7. Invalid JSON head, then invalid JSON generation.
  writeFileSync(paths.head, '{not json')
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /head is not valid JSON/)
  writeFileSync(paths.head, originalHead)
  writeFileSync(gen4Path, '{"schema":')
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'corrupt')
  assert.match(inspected.reason, /generation 4: invalid JSON/)
  await expectCode(openJournal(w), 'journal_corrupt')
  writeFileSync(gen4Path, savedGen4)

  // Healthy again; none of the corrupted states changed target files, blobs, receipt bytes or generation count.
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'valid')
  assert.equal(readFileSync(join(w.root, 'a.txt'), 'utf8'), 'A1')
  assert.equal(readFileSync(join(w.root, 'b.txt'), 'utf8'), 'B1')
  assert.deepEqual(await blobNames(w), originalBlobs)
  assert.deepEqual(await genNames(w), ['00000000000000000001.json', '00000000000000000002.json', '00000000000000000003.json', '00000000000000000004.json'])
  assert.deepEqual(readFileSync(gen4Path), originalGen4)

  // A crash between generation rename and head update is tolerated: head stays one generation behind.
  const wLag = await world(t)
  await writeFile(join(wLag.root, 'lag.txt'), 'L0')
  const lagJournal = await openJournal(wLag)
  await lagJournal.prepareFileEffect({ id: 'lag', operation: 'modify', target: 'lag.txt' })
  await lagJournal.close()
  const lagPaths = sideEffectJournalPaths(wLag.dir)
  const lagHead = JSON.parse(readFileSync(lagPaths.head, 'utf8'))
  assert.equal(lagHead.generation, 1)
  const lagHeadGen1 = JSON.parse(readFileSync(lagPaths.head, 'utf8'))
  // Advance the journal to generation 2 by reopening and aborting, then rewind only head.json to generation 1.
  const lag2 = await openJournal(wLag)
  const abortedLag = await lag2.abortSideEffect('lag')
  assert.equal(abortedLag.receipt.status, 'rolled_back')
  assert.equal(lag2.generationNumber, 2)
  await lag2.close()
  const staleHead = { schema: 'agent-teams-side-effect-journal-head', version: 1, generation: 1, digest: lagHeadGen1.digest }
  const gen1Bytes = readFileSync(join(lagPaths.generations, '00000000000000000001.json'))
  assert.equal(lagHeadGen1.digest, sha256(gen1Bytes))
  writeFileSync(lagPaths.head, canonicalSideEffectJson(staleHead) + '\n')
  const lagInspection = await inspectSideEffectJournal(wLag.dir)
  assert.equal(lagInspection.status, 'valid')
  assert.equal(lagInspection.generation, 2, 'a chained generation ahead of a stale head is adopted')
  const lag3 = await openJournal(wLag)
  assert.equal(lag3.generationNumber, 2)
  assert.equal(lag3.getReceipt('lag').status, 'rolled_back')
  // Writing after a stale head repairs head.json via the normal atomic head update.
  await lag3.prepareFileEffect({ id: 'lag-next', operation: 'modify', target: 'lag.txt' })
  assert.equal(JSON.parse(readFileSync(lagPaths.head, 'utf8')).generation, 3)
  await lag3.close()

  // Temp leftovers and an empty generations directory are ignored (still an empty journal).
  const wEmpty = await world(t)
  mkdirSync(join(wEmpty.dir, 'generations'), { recursive: true })
  writeFileSync(join(wEmpty.dir, 'generations', '00000000000000000001.json.123.tmp'), '{partial')
  const emptyInspection = await inspectSideEffectJournal(wEmpty.dir)
  assert.equal(emptyInspection.status, 'empty')
  assert.equal(emptyInspection.generation, 0)
  assert.equal(emptyInspection.receiptCount, 0)
  const emptyJournal = await openJournal(wEmpty)
  assert.equal(emptyJournal.generationNumber, 0)
  await emptyJournal.close()
})

test('target normalization and filesystem safety: traversal, absolute/drive/UNC/ADS forms, symlinks/junctions and directories are refused', async (t) => {
  // Pure normalization: allowed forms.
  assert.equal(normalizeSideEffectTarget('a/../b.txt'), 'b.txt')
  assert.equal(normalizeSideEffectTarget('./dir//sub/./file.txt'), 'dir/sub/file.txt')
  assert.equal(normalizeSideEffectTarget('dir\\sub\\file.txt'), 'dir/sub/file.txt')
  assert.equal(normalizeSideEffectTarget('a/b/../c.txt'), 'a/c.txt')
  // Traversal / anchoring forms.
  for (const bad of ['../escape.txt', 'a/../../escape.txt', 'a/b/../../../escape.txt', '/etc/passwd', '/tmp/x', '\\\\server\\share\\x', '//server/share/x', '/']) {
    await expectCode(async () => normalizeSideEffectTarget(bad), 'path_traversal')
  }
  // Malformed, colon/ADS, drive-relative, reserved and control-character forms.
  for (const bad of ['', '   ', '.', 'dir/..', 'a/./..', 'C:\\Windows\\win.ini', 'c:relative.txt', 'file.txt:evil', 'file.txt::$DATA', 'CON', 'dir/NUL.txt', 'trailing.', 'trailing ', 'bad\u0000name', 'line\nbreak', 'x'.repeat(4097)]) {
    await expectCode(async () => normalizeSideEffectTarget(bad), 'invalid_target')
  }
  await expectCode(async () => normalizeSideEffectTarget(42), 'invalid_target')

  const w = await world(t)
  const outsideDir = join(w.base, 'outside')
  await mkdir(outsideDir, { recursive: true })
  const outsideFile = join(outsideDir, 'outside.txt')
  await writeFile(outsideFile, 'outside-secret')
  await writeFile(join(w.root, 'inside.txt'), 'inside-original')
  await mkdir(join(w.root, 'realdir'), { recursive: true })
  const journal = await openJournal(w)

  // Traversal/escape attempts never touch files outside the root and never journal anything.
  await expectCode(journal.prepareFileEffect({ id: 'trav-1', operation: 'modify', target: '../outside/outside.txt' }), 'path_traversal')
  await expectCode(journal.prepareFileEffect({ id: 'trav-2', operation: 'create', target: 'realdir/../../outside/new.txt' }), 'path_traversal')
  // outsideFile is native: on POSIX it begins with '/', which normalizeSideEffectTarget refuses as path_traversal;
  // on Windows its drive prefix contains ':', which is refused earlier as invalid_target. Both are safe refusals before any filesystem access.
  const absoluteTargetCode = process.platform === 'win32' ? 'invalid_target' : 'path_traversal'
  await expectCode(journal.prepareFileEffect({ id: 'trav-3', operation: 'create', target: outsideFile }), absoluteTargetCode)
  await expectCode(journal.prepareFileEffect({ id: 'trav-4', operation: 'create', target: 'realdir/file.txt:ads' }), 'invalid_target')
  await expectCode(journal.prepareFileEffect({ id: 'trav-5', operation: 'create', target: 'CON' }), 'invalid_target')
  await expectCode(journal.prepareFileEffect({ id: 'trav-6', operation: 'create', target: 'realdir\\..\\..\\outside\\new.txt' }), 'path_traversal')
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside-secret')
  assert.equal(await exists(join(outsideDir, 'new.txt')), false)
  assert.equal(journal.generationNumber, 0)
  assert.equal((await inspectSideEffectJournal(w.dir)).status, 'empty')

  // Directories are refused as targets.
  await expectCode(journal.prepareFileEffect({ id: 'dir-1', operation: 'modify', target: 'realdir' }), 'target_is_directory')
  await expectCode(journal.prepareFileEffect({ id: 'dir-2', operation: 'delete', target: 'realdir' }), 'target_is_directory')

  // A directory link (junction on Windows, symlink on POSIX) at an ancestor is refused at prepare.
  const linked = join(w.root, 'linked')
  let linkKind
  try {
    await symlink(outsideDir, linked, process.platform === 'win32' ? 'junction' : 'dir')
    linkKind = 'junction'
  } catch (error) {
    linkKind = undefined
    t.diagnostic('directory link creation failed: ' + error.message)
  }
  assert.ok(linkKind, 'a directory link could not be created on this host; symlink/junction safety could not be verified')
  await expectCode(journal.prepareFileEffect({ id: 'link-1', operation: 'modify', target: 'linked/outside.txt' }), 'symlink_rejected')
  await expectCode(journal.prepareFileEffect({ id: 'link-2', operation: 'create', target: 'linked/new-via-link.txt' }), 'symlink_rejected')
  await expectCode(journal.prepareFileEffect({ id: 'link-3', operation: 'delete', target: 'linked/outside.txt' }), 'symlink_rejected')
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside-secret')
  assert.equal(await exists(join(outsideDir, 'new-via-link.txt')), false)
  assert.equal(journal.generationNumber, 0)

  // A file symlink at the target itself is refused when the host permits creating one.
  const fileLink = join(w.root, 'file-link.txt')
  let fileLinkCreated = false
  try {
    await symlink(outsideFile, fileLink, 'file')
    fileLinkCreated = true
  } catch (error) {
    t.diagnostic('file symlink creation not permitted on this host (' + (error.code || error.message) + '); ancestor-junction cases still exercise symlink refusal at prepare and restore')
  }
  if (fileLinkCreated) {
    await expectCode(journal.prepareFileEffect({ id: 'flink-1', operation: 'modify', target: 'file-link.txt' }), 'symlink_rejected')
    await expectCode(journal.prepareFileEffect({ id: 'flink-2', operation: 'delete', target: 'file-link.txt' }), 'symlink_rejected')
    await expectCode(journal.prepareFileEffect({ id: 'flink-3', operation: 'create', target: 'file-link.txt' }), 'symlink_rejected')
    assert.equal(await readFile(outsideFile, 'utf8'), 'outside-secret')
  }

  // Restore-time refusal: the tracked file's directory is replaced by a link to outside after commit.
  await mkdir(join(w.root, 'sub'), { recursive: true })
  await writeFile(join(w.root, 'sub', 'tracked.txt'), 'tracked-original')
  await journal.prepareFileEffect({ id: 'link-restore', operation: 'modify', target: 'sub/tracked.txt', expectedPostImage: imageOf('tracked-post') })
  await writeFile(join(w.root, 'sub', 'tracked.txt'), 'tracked-post')
  await journal.commitSideEffect('link-restore')
  const outsideSub = join(outsideDir, 'sub')
  await mkdir(outsideSub, { recursive: true })
  const outsideVictim = join(outsideSub, 'tracked.txt')
  await writeFile(outsideVictim, 'outside-victim')
  await rm(join(w.root, 'sub'), { recursive: true, force: true })
  await symlink(outsideDir, join(w.root, 'sub'), process.platform === 'win32' ? 'junction' : 'dir')
  const genBefore = journal.generationNumber
  // Even explicit force never bypasses symlink/junction refusal.
  const symlinkError = await expectCode(journal.restoreSideEffect('link-restore', { force: true }), 'symlink_rejected')
  assert.equal(symlinkError.details.target, 'sub/tracked.txt')
  assert.equal(await readFile(outsideVictim, 'utf8'), 'outside-victim', 'the outside victim through the junction must stay untouched even with force')
  assert.equal(journal.getReceipt('link-restore').status, 'committed')
  assert.equal(journal.generationNumber, genBefore)
  // Remove the link itself (never following it), recreate the real directory, then forced restore lands in the real tree.
  await rm(join(w.root, 'sub'), { recursive: false, force: true })
  await mkdir(join(w.root, 'sub'), { recursive: true })
  const restored = await journal.restoreSideEffect('link-restore', { force: true })
  assert.equal(restored.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'sub', 'tracked.txt'), 'utf8'), 'tracked-original')
  assert.equal(await readFile(outsideVictim, 'utf8'), 'outside-victim')
  assert.equal(await readFile(outsideFile, 'utf8'), 'outside-secret')
  assert.equal(await exists(join(outsideDir, 'tracked.txt')), false)

  // Restore refuses a directory that replaced a tracked file target.
  await writeFile(join(w.root, 'becomes-dir.txt'), 'file-original')
  await journal.prepareFileEffect({ id: 'dir-restore', operation: 'modify', target: 'becomes-dir.txt' })
  await writeFile(join(w.root, 'becomes-dir.txt'), 'file-post')
  await journal.commitSideEffect('dir-restore')
  await unlink(join(w.root, 'becomes-dir.txt'))
  await mkdir(join(w.root, 'becomes-dir.txt'))
  await expectCode(journal.restoreSideEffect('dir-restore', { force: true }), 'target_is_directory')
  assert.equal((await stat(join(w.root, 'becomes-dir.txt'))).isDirectory(), true)
  assert.equal(journal.getReceipt('dir-restore').status, 'committed')

  await journal.close()
})

test('corrupted or missing pre-image blobs block restore without touching the target', async (t) => {
  const w = await world(t)
  const original = 'BLOB-ORIGINAL-CONTENT'
  await writeFile(join(w.root, 'blob.txt'), original)
  const journal = await openJournal(w)
  await journal.prepareFileEffect({ id: 'blob', operation: 'modify', target: 'blob.txt', expectedPostImage: imageOf('BLOB-POST') })
  await writeFile(join(w.root, 'blob.txt'), 'BLOB-POST')
  await journal.commitSideEffect('blob')
  const blobPath = join(w.dir, 'blobs', sha256(original))
  assert.equal(await readFile(blobPath, 'utf8'), original)
  const gen = journal.generationNumber

  // Tamper the stored blob.
  await writeFile(blobPath, 'BLOB-TAMPERED-CONTENT')
  await expectCode(journal.restoreSideEffect('blob'), 'blob_corrupt')
  assert.equal(await readFile(join(w.root, 'blob.txt'), 'utf8'), 'BLOB-POST')
  assert.equal(journal.getReceipt('blob').status, 'committed')
  assert.equal(journal.generationNumber, gen)
  await expectCode(journal.readBlob(sha256(original)), 'blob_corrupt')

  // Remove the blob entirely.
  await unlink(blobPath)
  const missing = await expectCode(journal.restoreSideEffect('blob'), 'blob_corrupt')
  assert.match(missing.message, /missing/)
  assert.equal(await readFile(join(w.root, 'blob.txt'), 'utf8'), 'BLOB-POST')
  assert.equal(journal.generationNumber, gen)

  // Put the correct bytes back: restore then succeeds and is idempotent.
  await writeFile(blobPath, original)
  const restored = await journal.restoreSideEffect('blob')
  assert.equal(restored.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'blob.txt'), 'utf8'), original)
  assert.deepEqual(await blobNames(w), [])
  await journal.close()
})

test('blob retention is bounded, content-addressed and never evicts referenced pre-images', async (t) => {
  const w = await world(t)
  await writeFile(join(w.root, 'a.txt'), 'content-a')
  await writeFile(join(w.root, 'b.txt'), 'content-b')
  await writeFile(join(w.root, 'c.txt'), 'content-c')
  await writeFile(join(w.root, 'd.txt'), 'content-b')
  await writeFile(join(w.root, 'e.txt'), 'content-e')
  const journal = await openJournal(w, { maxRetainedBlobs: 2 })
  assert.equal(journal.maxRetainedBlobs, 2)

  await journal.prepareFileEffect({ id: 'a', operation: 'modify', target: 'a.txt' })
  assert.deepEqual(await blobNames(w), [sha256('content-a')])
  const rb = await journal.prepareFileEffect({ id: 'b', operation: 'modify', target: 'b.txt' })
  assert.deepEqual(await blobNames(w), [sha256('content-a'), sha256('content-b')].sort())
  // Content addressing dedupes: a different target with identical bytes shares the blob and consumes no new slot.
  const rd = await journal.prepareFileEffect({ id: 'd', operation: 'modify', target: 'd.txt' })
  assert.equal(rd.preImage.sha256, rb.preImage.sha256)
  assert.deepEqual(await blobNames(w), [sha256('content-a'), sha256('content-b')].sort())

  // A third distinct referenced blob exceeds the bound: refused before storing a blob or writing a generation.
  const genBefore = journal.generationNumber
  const limitError = await expectCode(journal.prepareFileEffect({ id: 'c', operation: 'modify', target: 'c.txt' }), 'blob_retention_limit')
  assert.equal(limitError.details.maxRetainedBlobs, 2)
  assert.equal(limitError.details.referencedBlobs, 3)
  assert.equal(journal.generationNumber, genBefore)
  assert.equal(journal.getReceipt('c'), undefined)
  assert.deepEqual(await blobNames(w), [sha256('content-a'), sha256('content-b')].sort(), 'no third blob was written')

  // Rolling back a releases its now-unreferenced blob; the shared blob stays while b/d still reference it.
  const abortedA = await journal.abortSideEffect('a')
  assert.equal(abortedA.outcome, 'already_at_pre_image')
  assert.equal(abortedA.receipt.status, 'rolled_back')
  assert.deepEqual(await blobNames(w), [sha256('content-b')])

  // Commit d so its reference to the shared blob is durable, then roll back b: the shared blob is still referenced by d.
  await writeFile(join(w.root, 'd.txt'), 'content-d-post')
  await journal.commitSideEffect('d')
  const abortedB = await journal.abortSideEffect('b')
  assert.equal(abortedB.outcome, 'already_at_pre_image')
  assert.deepEqual(await blobNames(w), [sha256('content-b')], 'committed d still references the shared blob')

  // Now there is room for c.
  const rc = await journal.prepareFileEffect({ id: 'c', operation: 'modify', target: 'c.txt' })
  assert.equal(rc.status, 'pending')
  assert.deepEqual(await blobNames(w), [sha256('content-b'), sha256('content-c')].sort())

  // Restoring d releases the shared blob (b is already rolled back); c's blob remains referenced.
  const restoredD = await journal.restoreSideEffect('d')
  assert.equal(restoredD.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'd.txt'), 'utf8'), 'content-b')
  assert.deepEqual(await blobNames(w), [sha256('content-c')])
  await journal.abortSideEffect('c')
  assert.deepEqual(await blobNames(w), [])

  // After everything is released, e can be prepared and aborted within the same bound.
  const re = await journal.prepareFileEffect({ id: 'e', operation: 'modify', target: 'e.txt' })
  assert.equal(re.preImage.sha256, sha256('content-e'))
  assert.deepEqual(await blobNames(w), [sha256('content-e')])
  await journal.abortSideEffect('e')
  assert.deepEqual(await blobNames(w), [])

  // Explicit prune removes stray/unreferenced blob files and never referenced ones.
  await writeFile(join(w.dir, 'blobs', 'f'.repeat(64)), 'orphan')
  const removed = await journal.pruneBlobs()
  assert.deepEqual(removed, ['f'.repeat(64)])
  assert.deepEqual(await blobNames(w), [])
  await journal.close()

  // Per-file size limit.
  const w2 = await world(t)
  await writeFile(join(w2.root, 'big.txt'), '123456789')
  await writeFile(join(w2.root, 'small.txt'), '12345678')
  const small = await openJournal(w2, { maxBlobBytes: 8 })
  assert.equal(small.maxBlobBytes, 8)
  const tooBig = await expectCode(small.prepareFileEffect({ id: 'big', operation: 'modify', target: 'big.txt' }), 'pre_image_too_large')
  assert.equal(tooBig.details.size, 9)
  assert.equal(small.generationNumber, 0)
  assert.deepEqual(await blobNames(w2), [])
  assert.equal(small.getReceipt('big'), undefined)
  const ok = await small.prepareFileEffect({ id: 'small', operation: 'modify', target: 'small.txt' })
  assert.equal(ok.preImage.size, 8)
  assert.deepEqual(await blobNames(w2), [sha256('12345678')])
  await small.close()
})

test('untracked shell, network and MCP effects are explicitly classified as non-reversible with no rollback implied', () => {
  const filesystem = classifySideEffect('filesystem')
  assert.equal(filesystem.tracked, true)
  assert.equal(filesystem.reversible, true)
  assert.equal(filesystem.rollbackAvailable, true)
  assert.equal(filesystem.evidence, 'pre-image-journal')
  assert.match(filesystem.reason, /prepared BEFORE mutation/)
  assert.equal(classifySideEffect('file').surface, 'filesystem')
  assert.equal(classifySideEffect(' Filesystem ').surface, 'filesystem')

  for (const [surface, pattern] of [['shell', /Shell commands are untracked/], ['network', /external state/], ['mcp', /MCP tool effects run outside this journal/]]) {
    const classification = classifySideEffect(surface)
    assert.equal(classification.surface, surface)
    assert.equal(classification.tracked, false)
    assert.equal(classification.reversible, false, surface + ' must not be reversible')
    assert.equal(classification.rollbackAvailable, false, surface + ' must not imply rollback')
    assert.equal(classification.evidence, 'none')
    assert.match(classification.reason, pattern)
    assert.match(classification.reason, /NOT reversible|cannot|CANNOT|not observed/)
  }
  // Case and whitespace insensitive; any unknown surface fails closed as untracked and non-reversible.
  assert.equal(classifySideEffect('  ShElL ').surface, 'shell')
  for (const unknown of ['mystery-tool', 'process', 'database', '', undefined, 7]) {
    const classification = classifySideEffect(unknown)
    assert.equal(classification.tracked, false)
    assert.equal(classification.reversible, false)
    assert.equal(classification.rollbackAvailable, false)
    assert.equal(classification.evidence, 'none')
    assert.match(classification.reason, /untracked and non-reversible/)
  }
  const all = listSideEffectClassifications()
  assert.deepEqual(all.map(item => item.surface), ['filesystem', 'shell', 'network', 'mcp'])
  assert.deepEqual(all.filter(item => item.rollbackAvailable).map(item => item.surface), ['filesystem'])
  assert.deepEqual(SIDE_EFFECT_RECOVERY_BOUNDARY.trackedSurfaces, ['filesystem'])
  assert.deepEqual(SIDE_EFFECT_RECOVERY_BOUNDARY.nonReversibleSurfaces, ['shell', 'network', 'mcp'])
  assert.match(SIDE_EFFECT_RECOVERY_BOUNDARY.statement, /untracked and non-reversible/)
  assert.equal(Object.isFrozen(SIDE_EFFECT_RECOVERY_BOUNDARY), true)
})

test('a stale handle refuses to write through an advanced journal: no overwrite, no target mutation, reopen sees the tip', async (t) => {
  const w = await world(t)
  await writeFile(join(w.root, 'x.txt'), 'X-original')
  await writeFile(join(w.root, 'y.txt'), 'Y-original')
  await writeFile(join(w.root, 'z.txt'), 'Z-original')
  const first = await openJournal(w)
  const second = await openJournal(w)
  assert.equal(first.generationNumber, 0)
  assert.equal(second.generationNumber, 0)

  // second advances to generation 1; first is now stale.
  await second.prepareFileEffect({ id: 'y', operation: 'modify', target: 'y.txt', expectedPostImage: imageOf('Y-post') })
  assert.equal(second.generationNumber, 1)
  const gen1Raw = readFileSync(join(w.dir, 'generations', '00000000000000000001.json'))
  const blobsAfterY = await blobNames(w)
  assert.deepEqual(blobsAfterY, [sha256('Y-original')])
  await expectCode(first.prepareFileEffect({ id: 'x', operation: 'modify', target: 'x.txt' }), 'journal_stale')
  assert.equal(first.generationNumber, 0, 'a refused stale write does not advance the handle')
  assert.equal(first.getReceipt('y'), undefined)
  assert.equal(await exists(join(w.dir, 'blobs', sha256('X-original'))), false, 'stale prepare does not even snapshot a blob')
  assert.deepEqual(await blobNames(w), blobsAfterY)
  assert.deepEqual(await genNames(w), ['00000000000000000001.json'])
  assert.deepEqual(readFileSync(join(w.dir, 'generations', '00000000000000000001.json')), gen1Raw, 'successor generation bytes are untouched')

  // second commits y (generation 2) and then x (generations 3 and 4).
  await writeFile(join(w.root, 'y.txt'), 'Y-post')
  await second.commitSideEffect('y')
  assert.equal(second.generationNumber, 2)
  await second.prepareFileEffect({ id: 'x', operation: 'modify', target: 'x.txt', expectedPostImage: imageOf('X-post') })
  await writeFile(join(w.root, 'x.txt'), 'X-post')
  const committedX = await second.commitSideEffect('x')
  assert.equal(second.generationNumber, 4)
  // first only knows generation 0 and has no receipts of its own: all its mutations are refused or unknown.
  await expectCode(first.prepareFileEffect({ operation: 'create', target: 'new-by-stale.txt' }), 'journal_stale')
  await expectCode(first.commitSideEffect('y'), 'receipt_not_found')
  await expectCode(first.markSideEffectUnknown('x'), 'receipt_not_found')
  assert.equal(await exists(join(w.root, 'new-by-stale.txt')), false)

  // third opens at generation 4 (fresh then) and sees both committed receipts.
  const third = await openJournal(w)
  assert.equal(third.generationNumber, 4)
  assert.equal(third.getReceipt('y').status, 'committed')
  assert.equal(third.getReceipt('x').status, 'committed')
  // second advances the journal to generation 5; third is now stale and holds an outdated receipt view.
  await second.prepareFileEffect({ id: 'z', operation: 'modify', target: 'z.txt' })
  assert.equal(second.generationNumber, 5)
  const gen5Path = join(w.dir, 'generations', '00000000000000000005.json')
  const gen5Raw = readFileSync(gen5Path)
  const genFilesBefore = await genNames(w)
  const blobsBeforeStaleRestore = await blobNames(w)
  // Stale restore must refuse BEFORE touching the target, even though third's receipt says committed and the baseline matches.
  await expectCode(third.restoreSideEffect('y'), 'journal_stale')
  // abort() refuses a committed receipt outright before it can reach any write.
  await expectCode(third.abortSideEffect('y'), 'receipt_committed')
  await expectCode(third.restoreSideEffect('x', { force: true }), 'journal_stale')
  await expectCode(third.commitSideEffect('z'), 'receipt_not_found')
  assert.equal(await readFile(join(w.root, 'y.txt'), 'utf8'), 'Y-post', 'stale restore left the target untouched')
  assert.equal(await readFile(join(w.root, 'x.txt'), 'utf8'), 'X-post')
  assert.equal(third.getReceipt('y').status, 'committed')
  assert.equal(third.generationNumber, 4)
  assert.deepEqual(await genNames(w), genFilesBefore)
  assert.deepEqual(readFileSync(gen5Path), gen5Raw)
  assert.deepEqual(await blobNames(w), blobsBeforeStaleRestore, 'stale refusals release nothing')
  let inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'valid')
  assert.equal(inspected.generation, 5)
  assert.equal(inspected.receipts.find(r => r.id === 'y').status, 'committed')
  assert.equal(inspected.receipts.find(r => r.id === 'x').status, 'committed')
  assert.deepEqual(inspected.pendingReceiptIds, ['z'])

  // A handle opened at the tip works normally, and a stale handle catches up only by reopening.
  const fourth = await openJournal(w)
  assert.equal(fourth.generationNumber, 5)
  const restoredY = await fourth.restoreSideEffect('y')
  assert.equal(restoredY.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'y.txt'), 'utf8'), 'Y-original')
  const restoredX = await fourth.restoreSideEffect('x')
  assert.equal(restoredX.outcome, 'restored')
  assert.equal(await readFile(join(w.root, 'x.txt'), 'utf8'), 'X-original')
  const abortedZ = await fourth.abortSideEffect('z')
  assert.equal(abortedZ.outcome, 'already_at_pre_image')
  assert.equal(fourth.generationNumber, 8)
  assert.deepEqual(await blobNames(w), [], 'all pre-images released after rollback')
  inspected = await inspectSideEffectJournal(w.dir)
  assert.equal(inspected.status, 'valid')
  assert.equal(inspected.generation, 8)
  assert.deepEqual(inspected.pendingReceiptIds, [])
  assert.equal(inspected.receipts.length, 3)
  assert.equal(inspected.receipts.every(r => r.status === 'rolled_back'), true)
  assert.equal(committedX.status, 'committed')
  for (const handle of [first, second, third, fourth]) await handle.close()
})
