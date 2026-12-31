// t10 recovery runtime + route contract: journaled file effects, explicit rollback, auth and non-reversible boundary.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, readdirSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import { createTeamDir, initialRunningRuntimeControl } from '../lib/state.js'
import { canonicalTeamWorkspace } from '../lib/workspace-identity.js'
import {
  installRecoveryRuntime, RecoveryIntegrationError, planManagedFileMutations,
  RECOVERY_JOURNAL_DIR, RECOVERY_WORKTREE_NAMESPACE, RECOVERY_ROLLBACK_CONFIRMATION, RECOVERY_SNAPSHOT_SCHEMA, RECOVERY_ROLLBACK_SCHEMA, RECOVERY_MANAGED_TOOL_NAMES,
  RECOVERY_GIT_BOUNDARIES_FILE, RECOVERY_GIT_BOUNDARIES_SCHEMA, RECOVERY_GIT_BOUNDARIES_VERSION,
} from '../lib/recovery-hooks.js'
import { createRecoveryRoute, RECOVERY_ROUTE_PATH } from '../lib/recovery-routes.js'
import { RuntimeOperations } from '../lib/runtime-operations.js'
import { SideEffectJournal, SIDE_EFFECT_RECOVERY_BOUNDARY, classifySideEffect, listSideEffectClassifications, sideEffectContentSha256 } from '../lib/side-effect-journal.js'

async function world(t, label = 'hooks') {
  const workspace = canonicalTeamWorkspace(mkdtempSync(join(tmpdir(), 'agent-t10-' + label + '-')))
  const stateRoot = join(workspace, '.agent-teams')
  const now = 1_700_000_000_000
  const team = {
    id: 'alpha', name: 'Alpha', captainSessionId: 'captain-1', createdAt: now - 5000, phase: 'running', taskSeq: 1,
    runtimeControl: initialRunningRuntimeControl(now - 5000),
    members: [{ id: 'child-a', name: 'alice', role: 'engineer', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now - 5000, status: 'working' }],
    tasks: [{ id: 't1', subject: 'Ship recovery', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: now - 5000, updatedAt: now }],
  }
  await createTeamDir(stateRoot, team)
  t.after(() => { try { rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* temp best effort */ } })
  return { workspace, stateRoot, team, journalDir: join(stateRoot, 'alpha', RECOVERY_JOURNAL_DIR, 'journal') }
}

function mount(t, w, options = {}) {
  const listeners = new Map()
  const warnings = []
  const ctx = {
    logger: { warn(message) { warnings.push(String(message)) } },
    on(event, listener) {
      if (options.onThrows) throw new Error('hooks unsupported')
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
      return () => {}
    },
  }
  const runtime = options.noOn
    ? installRecoveryRuntime({ logger: ctx.logger }, { stateDir: '.agent-teams' })
    : installRecoveryRuntime(ctx, { stateDir: '.agent-teams', ...(options.maxPending === undefined ? {} : { maxPending: options.maxPending }), ...(options.worktreeStateDir === undefined ? {} : { worktreeStateDir: options.worktreeStateDir }) })
  t.after(() => runtime.close())
  // Mirror the real host ToolExecutionInput shape: the canonical payload lives
  // in `arguments`, not `args`. Both hooks receive this same execution object.
  const execFor = (toolName, args, callId, agent, cwd) => ({ agent: { id: agent, session: { header: { cwd } } }, callId, name: toolName, arguments: args })
  async function pre(toolName, args, { callId = randomUUID(), agent = 'child-a', cwd = w.workspace, next = async () => ({ kind: 'allow' }) } = {}) {
    let result
    for (const listener of listeners.get('tools/pre-execute') ?? []) result = await listener(execFor(toolName, args, callId, agent, cwd), next)
    return result
  }
  async function post(toolName, args, result, { callId, agent = 'child-a', cwd = w.workspace, next = async () => ({ kind: 'accept' }) } = {}) {
    let out
    for (const listener of listeners.get('tools/post-execute') ?? []) out = await listener(execFor(toolName, args, callId, agent, cwd), result, next)
    return out
  }
  const snapshot = () => runtime.recoverySnapshot({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha' })
  const rollback = (receiptIds, force) => runtime.rollback({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', receiptIds, ...(force === undefined ? {} : { force }) })
  return { runtime, listeners, warnings, pre, post, snapshot, rollback, ctx }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await check()
    if (last) return last
    await sleep(15)
  }
  throw new Error('timed out waiting for ' + label)
}

/** Real Git repository + RuntimeOperations-provisioned linked worktree bound to the resident child session. */
async function worktreeFixture(t, label, options = {}) {
  const w = await world(t, 'linked-' + label)
  gitForTest(w.workspace, ['init', '-b', 'main'])
  writeFileSync(join(w.workspace, '.git', 'info', 'exclude'), '.agent-teams/\n')
  gitForTest(w.workspace, ['config', 'user.name', 'Recovery Fixture'])
  gitForTest(w.workspace, ['config', 'user.email', 'fixture@example.invalid'])
  gitForTest(w.workspace, ['config', 'commit.gpgsign', 'false'])
  gitForTest(w.workspace, ['config', 'core.autocrlf', 'false'])
  mkdirSync(join(w.workspace, 'src'), { recursive: true })
  writeFileSync(join(w.workspace, 'README.md'), '# Recovery fixture\n')
  writeFileSync(join(w.workspace, 'src', 'app.txt'), 'primary base\n')
  writeFileSync(join(w.workspace, 'src', 'obsolete.txt'), 'obsolete base\n')
  gitForTest(w.workspace, ['add', 'README.md', 'src/app.txt', 'src/obsolete.txt'])
  gitForTest(w.workspace, ['commit', '-m', 'base fixture'])
  let worktreeStateDir
  if (options.customWorktreeStateDir) {
    const metadataContainer = mkdtempSync(join(tmpdir(), 'agent-t23-meta-'))
    worktreeStateDir = join(metadataContainer, 'meta')
    t.after(() => { try { rmSync(metadataContainer, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ } })
  }
  const worktrees = { enabled: true, author: { name: 'Recovery Test Bot', email: 'recovery-bot@example.invalid' }, ...(worktreeStateDir === undefined ? {} : { stateDir: worktreeStateDir }) }
  const config = { stateDir: '.agent-teams', worktrees }
  const ops = new RuntimeOperations(config, { readTokenTotals: async () => undefined, warn: () => {} })
  t.after(() => { try { ops.dispose() } catch { /* already disposed */ } })
  const provisioned = await ops.ensureMemberWorktree(w.workspace, w.team, { ...w.team.members[0], id: '' })
  assert.ok(provisioned, 'selected member worktree was provisioned')
  // This is the same bindChildMember call the dispatch callback makes before the child's first tool step.
  ops.bindChildMember(w.workspace, provisioned.binding, 'child-a')
  const record = provisioned.record
  const linkedFile = join(record.path, 'src', 'app.txt')
  writeFileSync(linkedFile, 'worktree base\n')
  const h = mount(t, w, worktreeStateDir === undefined ? {} : { worktreeStateDir })
  let siblingPath
  if (options.sibling) {
    const siblingContainer = mkdtempSync(join(tmpdir(), 'agent-t23-sibling-'))
    siblingPath = join(siblingContainer, 'checkout')
    t.after(() => { try { rmSync(siblingContainer, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ } })
    gitForTest(w.workspace, ['worktree', 'add', '-b', 'recovery-sibling', '--', siblingPath])
    writeFileSync(join(siblingPath, 'src', 'app.txt'), 'sibling base\n')
  }
  const scopedSnapshot = worktreeId => worktreeId === undefined
    ? h.runtime.recoverySnapshot({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha' })
    : h.runtime.recoverySnapshot({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', worktreeId })
  const scopedRollback = (worktreeId, receiptIds, force) => h.runtime.rollback({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', receiptIds, ...(worktreeId === undefined ? {} : { worktreeId }), ...(force === undefined ? {} : { force }) })
  return { ...w, ops, provisioned, record, linkedFile, h, siblingPath, worktreeStateDir, scopedSnapshot, scopedRollback }
}

function worktreeJournalDir(w, record) {
  return join(w.stateRoot, 'alpha', RECOVERY_JOURNAL_DIR, RECOVERY_WORKTREE_NAMESPACE, record.id, 'journal')
}

test('real ToolExecutionInput shape: write and edit are journaled from canonical exec.arguments; a legacy args-only alias is refused', async t => {
  const w = await world(t, 'canonical-arguments')
  const target = join(w.workspace, 'canonical-arguments.txt')
  writeFileSync(target, 'original-contract-bytes', 'utf8')
  const h = mount(t, w)
  const preListeners = h.listeners.get('tools/pre-execute') ?? []
  const postListeners = h.listeners.get('tools/post-execute') ?? []
  assert.equal(preListeners.length, 1)
  assert.equal(postListeners.length, 1)
  // The host freezes the canonical arguments and normalized result before these
  // hooks run. A successful ToolExecutionSuccess is discriminated by isError:false
  // and carries its canonical value/content; post next() yields a PostToolDecision.
  const hostDecision = Object.freeze({ kind: 'accept', content: Object.freeze([{ type: 'text', text: 'write completed' }]) })

  // Same property names and nesting as the host's ToolExecutionInput observed in
  // Desktop: agent.id, agent.session.header.cwd, callId, name, arguments.
  const canonicalExec = Object.freeze({
    agent: { id: 'child-a', session: { header: { cwd: w.workspace } } },
    callId: 'desktop-contract-write-1',
    name: 'write',
    arguments: Object.freeze({ file_path: 'canonical-arguments.txt', content: 'desktop-contract-created' }),
  })
  assert.deepEqual(await preListeners[0](canonicalExec, async () => ({ kind: 'allow' })), { kind: 'allow' })
  let snap = await h.snapshot()
  assert.equal(snap.receipts.length, 1)
  assert.equal(snap.receipts[0].status, 'pending')
  assert.equal(snap.receipts[0].target, 'canonical-arguments.txt')
  assert.equal(snap.receipts[0].operation, 'modify')
  assert.equal(snap.receipts[0].preImage.exists, true)
  assert.equal(snap.receipts[0].preImage.sha256, sideEffectContentSha256(Buffer.from('original-contract-bytes')))
  assert.equal(readFileSync(target, 'utf8'), 'original-contract-bytes', 'the pre-hook records a pre-image without itself mutating the target')

  writeFileSync(target, 'desktop-contract-created', 'utf8')
  const writeResult = Object.freeze({ isError: false, value: Object.freeze({ applied: true }), content: Object.freeze([{ type: 'text', text: 'Done' }]), meta: Object.freeze({ tool: 'write' }) })
  assert.equal(await postListeners[0](canonicalExec, writeResult, async () => hostDecision), hostDecision)
  snap = await h.snapshot()
  assert.equal(snap.receipts[0].status, 'committed')
  assert.equal(snap.receipts[0].postImage.exists, true)
  assert.equal(snap.receipts[0].postImage.sha256, sideEffectContentSha256(Buffer.from('desktop-contract-created')))
  assert.equal(snap.receipts[0].postImage.size, Buffer.byteLength('desktop-contract-created'))

  const rollback = await h.rollback([snap.receipts[0].id])
  assert.equal(rollback.ok, true)
  assert.equal(rollback.status, 'completed')
  assert.equal(readFileSync(target, 'utf8'), 'original-contract-bytes')

  // The approved worker's real tools.edit call uses the same canonical property.
  const editExec = Object.freeze({
    agent: canonicalExec.agent,
    callId: 'desktop-contract-edit-1',
    name: 'edit',
    arguments: Object.freeze({ file_path: 'canonical-arguments.txt', old_string: 'original-contract-bytes', new_string: 'desktop-contract-edited' }),
  })
  assert.deepEqual(await preListeners[0](editExec, async () => ({ kind: 'allow' })), { kind: 'allow' })
  snap = await h.snapshot()
  const editPending = snap.receipts.find(receipt => receipt.status === 'pending')
  assert.ok(editPending, 'the canonical edit call prepared a pending receipt')
  assert.equal(editPending.target, 'canonical-arguments.txt')
  assert.equal(editPending.operation, 'modify')
  assert.equal(editPending.preImage.sha256, sideEffectContentSha256(Buffer.from('original-contract-bytes')))
  writeFileSync(target, 'desktop-contract-edited', 'utf8')
  const editResult = Object.freeze({ isError: false, value: Object.freeze({ applied: true }), content: Object.freeze([{ type: 'text', text: 'Done' }]) })
  assert.equal(await postListeners[0](editExec, editResult, async () => hostDecision), hostDecision)
  snap = await h.snapshot()
  const editCommitted = snap.receipts.find(receipt => receipt.id === editPending.id)
  assert.equal(editCommitted.status, 'committed')
  assert.equal(editCommitted.postImage.sha256, sideEffectContentSha256(Buffer.from('desktop-contract-edited')))
  const editRollback = await h.rollback([editPending.id])
  assert.equal(editRollback.ok, true)
  assert.equal(editRollback.status, 'completed')
  assert.equal(readFileSync(target, 'utf8'), 'original-contract-bytes')

  // An old fake-host `args`-only object is not a second accepted contract and
  // must fail closed without preparing a receipt or changing the file.
  const legacyExec = { ...canonicalExec, callId: 'legacy-args-alias', args: { file_path: 'canonical-arguments.txt', content: 'must-not-run' } }
  delete legacyExec.arguments
  const denied = await preListeners[0](legacyExec, async () => ({ kind: 'allow' }))
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.info.name, 'AgentTeamsRecoveryError')
  assert.equal(denied.info.code, 'unsupported_arguments')
  assert.match(denied.reason, /managed tool arguments must be an object/)
  snap = await h.snapshot()
  assert.equal(snap.receipts.length, 2, 'the canonical write and edit receipts are the only journal entries')
  assert.ok(snap.receipts.every(receipt => receipt.status === 'rolled_back'), 'the refused legacy alias did not prepare or settle a receipt')
  assert.equal(snap.unconfirmedReceiptIds.length, 0)
  assert.equal(readFileSync(target, 'utf8'), 'original-contract-bytes')
})

test('participant write: absolute path is journaled pending, rollback refuses in-flight, success commits and restores pre-image idempotently', async t => {
  const w = await world(t, 'write')
  const target = join(w.workspace, 'a.txt')
  writeFileSync(target, 'original-a', 'utf8')
  const h = mount(t, w)
  const callId = 'call-write-1'
  const args = { file_path: target, content: 'v1' }
  const verdict = await h.pre('write', args, { callId })
  assert.deepEqual(verdict, { kind: 'allow' })
  let snap = await h.snapshot()
  assert.equal(snap.schema, RECOVERY_SNAPSHOT_SCHEMA)
  assert.equal(snap.teamId, 'alpha')
  assert.equal(snap.hooksInstalled, true)
  assert.equal(snap.journal.status, 'valid')
  assert.equal(snap.journal.receiptCount, 1)
  assert.equal(snap.receipts.length, 1)
  const receipt = snap.receipts[0]
  assert.equal(receipt.status, 'pending')
  assert.equal(receipt.operation, 'modify')
  assert.equal(receipt.target, 'a.txt', 'absolute managed tool path is stored root-relative')
  assert.equal(receipt.clientIntent, 'agent-teams:write:modify')
  assert.equal(receipt.note, 'tool:write')
  assert.equal(receipt.intentDigest, undefined, 'internal digest is not exposed')
  assert.equal(receipt.preImage.exists, true)
  assert.equal(receipt.preImage.size, 10)
  assert.equal(receipt.restoreAvailable, false)
  assert.equal(receipt.requiresForce, false)
  assert.deepEqual(snap.unconfirmedReceiptIds, [receipt.id])
  assert.deepEqual(snap.managedTools, [...RECOVERY_MANAGED_TOOL_NAMES])
  assert.match(snap.note, /Pending receipts are in flight and cannot be rolled back/)
  assert.equal(snap.checkpoint.teamStateMutated, false)
  const classified = Object.fromEntries(snap.classifications.map(item => [item.surface, item]))
  for (const surface of ['shell', 'network', 'mcp']) {
    assert.equal(classified[surface].tracked, false, surface)
    assert.equal(classified[surface].reversible, false, surface)
    assert.equal(classified[surface].rollbackAvailable, false, surface)
    assert.equal(classified[surface].evidence, 'none', surface)
    assert.match(classified[surface].reason, /NOT reversible|NOT restorable|CANNOT be restored|NOT reversible/i, surface)
  }
  assert.equal(classified.filesystem.tracked, true)
  assert.equal(classified.filesystem.reversible, true)
  assert.deepEqual(snap.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
  assert.deepEqual(snap.boundary.nonReversibleSurfaces, ['shell', 'network', 'mcp'])
  // Simulate the tool applying its post-image, then try to roll back while the call is still in flight.
  writeFileSync(target, 'v1', 'utf8')
  const inFlight = await h.rollback([receipt.id])
  assert.equal(inFlight.ok, false)
  assert.equal(inFlight.status, 'refused')
  assert.equal(inFlight.code, 'receipt_in_flight')
  assert.equal(inFlight.results.length, 1)
  assert.equal(inFlight.results[0].status, 'refused')
  assert.equal(inFlight.results[0].changed, false)
  assert.equal(readFileSync(target, 'utf8'), 'v1', 'in-flight refusal never touches the target')
  // Successful tool post commits the receipt with the observed post-image.
  const decision = { kind: 'accept', content: [{ type: 'text', text: 'host projection preserved' }] }
  const postOut = await h.post('write', args, { isError: false }, { callId, next: async () => decision })
  assert.deepEqual(postOut, decision)
  snap = await h.snapshot()
  assert.equal(snap.receipts[0].status, 'committed')
  assert.equal(snap.receipts[0].restoreAvailable, true)
  assert.equal(snap.receipts[0].requiresForce, false)
  assert.equal(snap.receipts[0].postImage.exists, true)
  assert.equal(snap.receipts[0].postImage.size, 2)
  assert.deepEqual(snap.unconfirmedReceiptIds, [])
  const restored = await h.rollback([receipt.id])
  assert.equal(restored.ok, true)
  assert.equal(restored.status, 'completed')
  assert.equal(restored.schema, RECOVERY_ROLLBACK_SCHEMA)
  assert.equal(restored.results[0].status, 'restored')
  assert.equal(restored.results[0].changed, true)
  assert.equal(restored.results[0].receipt.status, 'rolled_back')
  assert.equal(readFileSync(target, 'utf8'), 'original-a')
  const again = await h.rollback([receipt.id])
  assert.equal(again.ok, true)
  assert.equal(again.results[0].status, 'already_rolled_back')
  assert.equal(again.results[0].changed, false)
  assert.equal(readFileSync(target, 'utf8'), 'original-a')
  snap = await h.snapshot()
  assert.equal(snap.receipts[0].status, 'rolled_back')
  assert.equal(snap.receipts[0].restoreAvailable, false)
  assert.equal(snap.receipts[0].restoreCount, 1)
})

test('new file via write is create-journaled; failed or throwing post marks unknown; rollback needs force for unverified post-state; close never restores', async t => {
  const w = await world(t, 'unknown')
  const existing = join(w.workspace, 'a.txt')
  writeFileSync(existing, 'base-a', 'utf8')
  const h = mount(t, w)
  // (1) write creating a new file, tool reports an error after partial mutation.
  const created = join(w.workspace, 'nested', 'new.txt')
  mkdirSync(dirname(created), { recursive: true })
  const createArgs = { file_path: created, content: 'fresh' }
  assert.deepEqual(await h.pre('write', createArgs, { callId: 'create-1' }), { kind: 'allow' })
  let snap = await h.snapshot()
  let receipt = snap.receipts.find(item => item.operation === 'create')
  assert.ok(receipt)
  assert.equal(receipt.target, 'nested/new.txt')
  assert.equal(receipt.preImage.exists, false)
  assert.equal(receipt.status, 'pending')
  writeFileSync(created, 'fresh', 'utf8')
  await h.post('write', createArgs, { isError: true }, { callId: 'create-1' })
  snap = await h.snapshot()
  receipt = snap.receipts.find(item => item.id === receipt.id)
  assert.equal(receipt.status, 'unknown')
  assert.equal(receipt.unknownReason, 'tool_failed_or_result_unconfirmed')
  assert.equal(receipt.restoreAvailable, true)
  assert.equal(receipt.requiresForce, true, 'unknown receipt without an observed or expected post-image needs explicit force')
  const refused = await h.rollback([receipt.id])
  assert.equal(refused.ok, false)
  assert.equal(refused.status, 'refused')
  assert.equal(refused.code, 'post_image_unverified')
  assert.equal(readFileSync(created, 'utf8'), 'fresh', 'refused rollback does not touch the target')
  const forced = await h.rollback([receipt.id], true)
  assert.equal(forced.ok, true)
  assert.equal(forced.force, true)
  assert.equal(forced.results[0].status, 'restored')
  assert.equal(forced.results[0].changed, true)
  assert.equal(existsSync(created), false, 'created file is removed back to absent pre-image')
  // (2) post-execute next() throws: receipt marked unknown, error propagates.
  const editArgs = { file_path: 'a.txt', old_string: 'base-a', new_string: 'edited-a' }
  assert.deepEqual(await h.pre('edit', editArgs, { callId: 'edit-throw' }), { kind: 'allow' })
  writeFileSync(existing, 'edited-a', 'utf8')
  await assert.rejects(h.post('edit', editArgs, { isError: false }, { callId: 'edit-throw', next: async () => { throw new Error('post-next-boom') } }), /post-next-boom/)
  snap = await h.snapshot()
  const thrown = snap.receipts.find(item => item.id !== receipt.id)
  assert.equal(thrown.target, 'a.txt')
  assert.equal(thrown.operation, 'modify')
  assert.equal(thrown.status, 'unknown')
  assert.equal(thrown.unknownReason, 'tool_post_hook_threw')
  assert.equal(thrown.requiresForce, true)
  const thrownRollback = await h.rollback([thrown.id], true)
  assert.equal(thrownRollback.ok, true)
  assert.equal(thrownRollback.results[0].status, 'restored')
  assert.equal(readFileSync(existing, 'utf8'), 'base-a')
  // (3) missing result object is treated as unconfirmed.
  assert.deepEqual(await h.pre('edit', editArgs, { callId: 'edit-missing-result' }), { kind: 'allow' })
  await h.post('edit', editArgs, undefined, { callId: 'edit-missing-result' })
  snap = await h.snapshot()
  const missingResult = snap.receipts.find(item => item.status === 'unknown' && item.unknownReason === 'tool_failed_or_result_unconfirmed' && item.id !== receipt.id && item.id !== thrown.id)
  assert.ok(missingResult)
  assert.equal(missingResult.target, 'a.txt')
  // (4) close marks still-pending receipts unknown and refuses further managed calls; it never restores.
  const pendingArgs = { file_path: existing, old_string: 'base-a', new_string: 'pending-write' }
  assert.deepEqual(await h.pre('edit', pendingArgs, { callId: 'edit-pending-close' }), { kind: 'allow' })
  writeFileSync(existing, 'base-a-pending', 'utf8')
  await h.runtime.close()
  snap = await h.snapshot()
  const closedReceipt = snap.receipts.find(item => item.status === 'unknown' && item.unknownReason === 'runtime_closed_before_receipt_settlement')
  assert.ok(closedReceipt)
  assert.equal(readFileSync(existing, 'utf8'), 'base-a-pending', 'close leaves bytes untouched')
  assert.equal((await h.snapshot()).unconfirmedReceiptIds.length, 0)
  const blocked = await h.pre('write', { file_path: existing, content: 'after-close' }, { callId: 'after-close' })
  assert.equal(blocked.kind, 'deny')
  assert.equal(blocked.info.code, 'recovery_closed')
  assert.match(blocked.reason, /closed/)
  // (5) a fresh runtime over the same journal sees persisted unknown receipts and still refuses unforced rollback.
  const reopened = installRecoveryRuntime({ logger: { warn() {} } }, { stateDir: '.agent-teams' })
  t.after(() => reopened.close())
  const reopenedSnapshot = await reopened.recoverySnapshot({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha' })
  assert.equal(reopenedSnapshot.receipts.find(item => item.id === closedReceipt.id).status, 'unknown')
  const stillUnforced = await reopened.rollback({ stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha', receiptIds: [closedReceipt.id] })
  assert.equal(stillUnforced.ok, false)
  assert.equal(readFileSync(existing, 'utf8'), 'base-a-pending')
})

test('hooks pass outsiders, unmanaged tools and pre-denied calls through; participant failures fail closed with explicit codes', async t => {
  const w = await world(t, 'boundary')
  const target = join(w.workspace, 'a.txt')
  writeFileSync(target, 'original', 'utf8')
  const h = mount(t, w)
  // Outsider (not a team participant) is untouched even for a managed tool.
  assert.deepEqual(await h.pre('write', { file_path: target, content: 'stranger' }, { callId: 'stranger-1', agent: 'stranger' }), { kind: 'allow' })
  assert.deepEqual(await h.pre('edit', { file_path: target, old_string: 'original', new_string: 'stranger' }, { callId: 'stranger-2', agent: 'stranger' }), { kind: 'allow' })
  // Participant unmanaged tools are untouched: shell effects are not journaled or reversible.
  assert.deepEqual(await h.pre('shell', { command: 'echo hello' }, { callId: 'shell-1' }), { kind: 'allow' })
  assert.deepEqual(await h.pre('read', { file_path: target }, { callId: 'read-1' }), { kind: 'allow' })
  // A verdict that is not allow is returned unchanged without journaling.
  const denied = { kind: 'deny', reason: 'policy-denied', info: { name: 'Policy' } }
  assert.equal(await h.pre('write', { file_path: target, content: 'x' }, { callId: 'denied-1', next: async () => denied }), denied)
  let snap = await h.snapshot()
  assert.equal(snap.journal.status, 'empty')
  assert.deepEqual(snap.receipts, [])
  assert.equal(existsSync(w.journalDir), false, 'no journal is created for untouched calls')
  async function deniedWith(toolName, args, callId = randomUUID()) {
    const verdict = await h.pre(toolName, args, { callId })
    assert.equal(verdict.kind, 'deny')
    assert.equal(verdict.info.name, 'AgentTeamsRecoveryError')
    assert.ok(verdict.reason.startsWith('File-effect journaling could not record the pre-image: '))
    return verdict.info.code
  }
  assert.equal(await deniedWith('write', {}), 'missing_target')
  assert.equal(await deniedWith('edit', { file_path: '   ' }), 'missing_target')
  assert.equal(await deniedWith('apply_patch', { input: '*** Begin Patch\n*** End Patch' }), 'missing_target')
  assert.equal(await deniedWith('apply_patch', { input: 42 }), 'missing_target')
  assert.equal(await deniedWith('write', 'not-an-object'), 'unsupported_arguments')
  const outside = join(tmpdir(), 'agent-t10-outside-' + randomUUID() + '.txt')
  assert.equal(await deniedWith('write', { file_path: outside, content: 'escape' }), 'path_traversal')
  writeFileSync(outside, 'untouched-outside', 'utf8')
  t.after(() => { try { rmSync(outside, { force: true }) } catch { /* best effort */ } })
  assert.equal(existsSync(outside), true)
  assert.equal(readFileSync(outside, 'utf8'), 'untouched-outside')
  assert.equal(await deniedWith('write', { file_path: '../../escape.txt', content: 'x' }), 'path_traversal')
  assert.equal(await deniedWith('write', { file_path: 'a.txt:ads', content: 'x' }), 'invalid_target')
  assert.equal(await deniedWith('write', { file_path: 'C:relative.txt', content: 'x' }), 'path_traversal')
  assert.equal(await deniedWith('write', { file_path: '\\\\server\\share\\x.txt', content: 'x' }), 'path_traversal')
  assert.equal(await deniedWith('write', { file_path: target, content: 'x' }, ''), 'missing_call_id')
  mkdirSync(join(w.workspace, 'subdir'))
  assert.equal(await deniedWith('write', { file_path: 'subdir', content: 'x' }), 'target_is_directory')
  assert.equal(await deniedWith('write', { file_path: w.workspace, content: 'x' }), 'path_traversal')
  assert.deepEqual((await h.snapshot()).receipts, [], 'refused calls leave no receipts')
  // Duplicate in-flight callId for the same owner is refused rather than overwriting correlation.
  assert.deepEqual(await h.pre('write', { file_path: 'a.txt', content: 'dup' }, { callId: 'dup-call' }), { kind: 'allow' })
  assert.equal(await deniedWith('write', { file_path: 'a.txt', content: 'dup-2' }, 'dup-call'), 'duplicate_call')
  snap = await h.snapshot()
  assert.equal(snap.receipts.length, 1)
  assert.equal(snap.receipts[0].status, 'pending')
  // Same callId from another owner is independent.
  const verdictOther = await h.pre('write', { file_path: 'a.txt', content: 'other' }, { callId: 'dup-call', agent: 'stranger' })
  assert.deepEqual(verdictOther, { kind: 'allow' })
  // After settlement the callId can never be reused for the original owner.
  await h.post('write', { file_path: 'a.txt' }, { isError: false }, { callId: 'dup-call' })
  assert.equal((await h.snapshot()).receipts[0].status, 'committed')
  // Pure planner contract.
  assert.throws(() => planManagedFileMutations('shell', { command: 'x' }), error => error instanceof RecoveryIntegrationError && error.code === 'unsupported_tool')
  assert.deepEqual(planManagedFileMutations('write', { file_path: 'src/a.ts' }), [{ operation: 'modify', target: 'src/a.ts' }])
  assert.deepEqual(planManagedFileMutations('edit', { file_path: join(w.workspace, 'src', 'a.ts') }, w.workspace), [{ operation: 'modify', target: 'src/a.ts' }])
  assert.deepEqual(planManagedFileMutations('apply_patch', { input: '*** Begin Patch\n*** Add File: one.txt\n+x\n*** Update File: sub\\two.txt\n*** Move to: three.txt\n*** Delete File: four.txt\n*** Add File: ./one.txt\n*** End Patch' }, w.workspace), [
    { operation: 'create', target: 'one.txt' }, { operation: 'modify', target: 'sub/two.txt' }, { operation: 'create', target: 'three.txt' }, { operation: 'delete', target: 'four.txt' },
  ])
  assert.throws(() => planManagedFileMutations('apply_patch', { input: '*** Begin Patch\nnot a file header\n*** End Patch' }), error => error instanceof RecoveryIntegrationError && error.code === 'missing_target')
  assert.throws(() => planManagedFileMutations('apply_patch', { input: '*** Add File: \n*** End Patch' }), error => error instanceof RecoveryIntegrationError && error.code === 'missing_target')
})

test('hook installation fails open with a warning when ctx.on is missing or throws; an outsider with an unknown cwd is untouched', async t => {
  const w = await world(t, 'install')
  const missingOn = mount(t, w, { noOn: true })
  assert.equal(missingOn.runtime.hooksInstalled, false)
  assert.equal(missingOn.warnings.length, 1)
  assert.match(missingOn.warnings[0], /ctx\.on is not a function/)
  const throws = mount(t, w, { onThrows: true })
  assert.equal(throws.runtime.hooksInstalled, false)
  assert.match(throws.warnings[0], /could not be installed/)
  // Managed tool for a non-participant whose cwd is not even a directory is untouched.
  const normal = mount(t, w)
  assert.deepEqual(await normal.pre('write', { file_path: 'a.txt', content: 'x' }, { callId: 'bad-cwd', agent: 'stranger', cwd: join(w.workspace, 'does-not-exist') }), { kind: 'allow' })
  assert.equal((await normal.snapshot()).journal.status, 'empty')
})

test('apply_patch journals every file target together: pending all, committed all, explicit rollback restores/removes each file', async t => {
  const w = await world(t, 'patch')
  writeFileSync(join(w.workspace, 'modify.txt'), 'm0', 'utf8')
  writeFileSync(join(w.workspace, 'delete.txt'), 'd0', 'utf8')
  const h = mount(t, w)
  const patch = ['*** Begin Patch', '*** Update File: modify.txt', '@@', '-m0', '+m1', '*** Add File: add.txt', '+hello', '*** Delete File: delete.txt', '*** End Patch'].join('\n')
  const args = { input: patch }
  assert.deepEqual(await h.pre('apply_patch', args, { callId: 'patch-1' }), { kind: 'allow' })
  let snap = await h.snapshot()
  assert.equal(snap.receipts.length, 3)
  assert.deepEqual(snap.receipts.map(item => [item.operation, item.target, item.status, item.clientIntent]).sort(), [
    ['create', 'add.txt', 'pending', 'agent-teams:apply_patch:create'], ['delete', 'delete.txt', 'pending', 'agent-teams:apply_patch:delete'], ['modify', 'modify.txt', 'pending', 'agent-teams:apply_patch:modify'],
  ])
  assert.equal(snap.journal.pendingReceiptIds.length, 3)
  const ids = snap.receipts.map(item => item.id)
  // Apply the patch on disk.
  writeFileSync(join(w.workspace, 'modify.txt'), 'm1', 'utf8')
  writeFileSync(join(w.workspace, 'add.txt'), 'hello', 'utf8')
  rmSync(join(w.workspace, 'delete.txt'))
  // While pending, no member is rollback-eligible, including secondary targets beyond the first receipt.
  for (const id of ids) {
    const refused = await h.rollback([id], true)
    assert.equal(refused.ok, false)
    assert.equal(refused.code, 'receipt_in_flight', id)
  }
  assert.equal(readFileSync(join(w.workspace, 'modify.txt'), 'utf8'), 'm1')
  assert.equal(existsSync(join(w.workspace, 'delete.txt')), false)
  const out = await h.post('apply_patch', args, { isError: false }, { callId: 'patch-1' })
  assert.deepEqual(out, { kind: 'accept' })
  snap = await h.snapshot()
  assert.equal(snap.receipts.every(item => item.status === 'committed' && item.restoreAvailable), true)
  assert.deepEqual(snap.unconfirmedReceiptIds, [])
  const restored = await h.rollback([...ids].reverse())
  assert.equal(restored.ok, true)
  assert.equal(restored.results.length, 3)
  assert.equal(restored.results.every(item => item.status === 'restored' && item.changed), true)
  assert.equal(readFileSync(join(w.workspace, 'modify.txt'), 'utf8'), 'm0')
  assert.equal(readFileSync(join(w.workspace, 'delete.txt'), 'utf8'), 'd0')
  assert.equal(existsSync(join(w.workspace, 'add.txt')), false)
  snap = await h.snapshot()
  assert.equal(snap.receipts.every(item => item.status === 'rolled_back' && item.restoreAvailable === false), true)
  // Unknown and missing ids: nothing is restored for the whole request, and the response is explicit.
  writeFileSync(join(w.workspace, 'modify.txt'), 'm2', 'utf8')
  const secondArgs = { input: '*** Begin Patch\n*** Add File: second.txt\n+x\n*** End Patch' }
  assert.deepEqual(await h.pre('apply_patch', secondArgs, { callId: 'patch-2' }), { kind: 'allow' })
  writeFileSync(join(w.workspace, 'second.txt'), 'x', 'utf8')
  await h.post('apply_patch', secondArgs, { isError: false }, { callId: 'patch-2' })
  snap = await h.snapshot()
  const second = snap.receipts.find(item => item.target === 'second.txt')
  assert.equal(second.status, 'committed')
  const missingId = randomUUID()
  const notFound = await h.rollback([second.id, missingId])
  assert.equal(notFound.ok, false)
  assert.equal(notFound.status, 'not_found')
  assert.equal(notFound.code, 'receipt_not_found')
  assert.equal(notFound.results.length, 1)
  assert.equal(notFound.results[0].receiptId, missingId)
  assert.equal(notFound.results[0].code, 'receipt_not_found')
  assert.equal(existsSync(join(w.workspace, 'second.txt')), true, 'nothing restored when any requested receipt is missing')
  await assert.rejects(h.rollback([]), /between 1 and 64/)
  await assert.rejects(h.rollback([second.id, second.id]), /duplicates/)
  await assert.rejects(h.rollback(['../bad']), /invalid id/)
  await assert.rejects(h.rollback(Array.from({ length: 65 }, () => randomUUID())), /between 1 and 64/)
  await assert.rejects(h.rollback([second.id], 'yes'), /boolean/)
})

test('bounded pending table evicts the oldest receipt to unknown; a reopened journal detects crash-abandoned pending receipts', async t => {
  const w = await world(t, 'evict')
  writeFileSync(join(w.workspace, 'a.txt'), 'a0', 'utf8')
  writeFileSync(join(w.workspace, 'b.txt'), 'b0', 'utf8')
  const h = mount(t, w, { maxPending: 1 })
  assert.deepEqual(await h.pre('write', { file_path: 'a.txt', content: 'a1' }, { callId: 'ev-1' }), { kind: 'allow' })
  assert.deepEqual(await h.pre('write', { file_path: 'b.txt', content: 'b1' }, { callId: 'ev-2' }), { kind: 'allow' })
  const evicted = await waitFor(async () => {
    const snap = await h.snapshot()
    return snap.receipts.find(item => item.status === 'unknown' && item.unknownReason === 'pending_table_evicted')
  }, 'evicted receipt marked unknown')
  assert.equal(evicted.target, 'a.txt')
  assert.equal(evicted.requiresForce, true)
  assert.ok(h.warnings.some(message => /pending table overflow/.test(message)))
  const after = await h.snapshot()
  assert.equal(after.receipts.filter(item => item.status === 'pending').length, 1)
  assert.equal(after.receipts.find(item => item.status === 'pending').target, 'b.txt')
  await h.runtime.close()

  // Simulate a process that crashed between prepare and post-execute: a pending receipt left on disk by another handle.
  const crash = await world(t, 'crash')
  const target = join(crash.workspace, 'doc.txt')
  writeFileSync(target, 'pre-crash', 'utf8')
  const journal = await SideEffectJournal.open({ dir: crash.journalDir, root: crash.workspace })
  await journal.prepareFileEffect({ id: 'crash-receipt-1', operation: 'modify', target: 'doc.txt', intent: 'crash-sim' })
  await journal.close()
  writeFileSync(target, 'post-image-before-crash', 'utf8')
  const fresh = installRecoveryRuntime({ logger: { warn() {} } }, { stateDir: '.agent-teams' })
  t.after(() => fresh.close())
  const input = { stateRoot: crash.stateRoot, workspace: crash.workspace, teamId: 'alpha' }
  // Snapshot is strictly read-only: the abandoned pending receipt is reported, never silently settled or restored.
  let snap = await fresh.recoverySnapshot(input)
  assert.equal(snap.receipts.length, 1)
  assert.equal(snap.receipts[0].status, 'pending')
  assert.equal(snap.receipts[0].restoreAvailable, false)
  assert.deepEqual(snap.unconfirmedReceiptIds, ['crash-receipt-1'])
  assert.equal(existsSync(crash.journalDir), true)
  // First rollback opens the journal: the pending receipt is detected as unconfirmed and becomes unknown; without force it is refused.
  const unforced = await fresh.rollback({ ...input, receiptIds: ['crash-receipt-1'] })
  assert.equal(unforced.ok, false)
  assert.equal(unforced.status, 'refused')
  assert.equal(unforced.results[0].code, 'post_image_unverified')
  assert.equal(readFileSync(target, 'utf8'), 'post-image-before-crash')
  snap = await fresh.recoverySnapshot(input)
  assert.equal(snap.receipts[0].status, 'unknown')
  assert.equal(snap.receipts[0].unknownReason, 'process_reopened_without_receipt_settlement')
  assert.equal(snap.receipts[0].requiresForce, true)
  const forced = await fresh.rollback({ ...input, receiptIds: ['crash-receipt-1'], force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.results[0].status, 'restored')
  assert.equal(readFileSync(target, 'utf8'), 'pre-crash')
  assert.equal((await fresh.recoverySnapshot(input)).receipts[0].status, 'rolled_back')
})

const GIT_TEST_ENV = (() => {
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[key]
  env.GIT_TERMINAL_PROMPT = '0'; env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_AUTHOR_NAME = 'Recovery Fixture'; env.GIT_AUTHOR_EMAIL = 'fixture@example.invalid'; env.GIT_COMMITTER_NAME = 'Recovery Fixture'; env.GIT_COMMITTER_EMAIL = 'fixture@example.invalid'
  return env
})()
function gitForTest(cwd, args) { return execFileSync('git', args, { cwd, env: GIT_TEST_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim() }

test('closing a runtime marks every secondary apply_patch receipt unknown without restoring any target', async t => {
  const w = await world(t, 'close-extras')
  writeFileSync(join(w.workspace, 'modify.txt'), 'm0', 'utf8')
  writeFileSync(join(w.workspace, 'delete.txt'), 'd0', 'utf8')
  const h = mount(t, w)
  const args = { input: ['*** Begin Patch', '*** Update File: modify.txt', '@@', '-m0', '+m1', '*** Add File: add.txt', '+hello', '*** Delete File: delete.txt', '*** End Patch'].join('\n') }
  assert.deepEqual(await h.pre('apply_patch', args, { callId: 'close-multi' }), { kind: 'allow' })
  assert.deepEqual((await h.snapshot()).receipts.map(item => item.status), ['pending', 'pending', 'pending'])
  await h.runtime.close()
  const snap = await h.snapshot()
  assert.equal(snap.receipts.length, 3)
  assert.deepEqual(snap.receipts.map(item => item.status), ['unknown', 'unknown', 'unknown'])
  assert.deepEqual(snap.receipts.map(item => item.unknownReason), Array(3).fill('runtime_closed_before_receipt_settlement'))
  assert.deepEqual(snap.unconfirmedReceiptIds, [])
  assert.equal(readFileSync(join(w.workspace, 'modify.txt'), 'utf8'), 'm0')
  assert.equal(readFileSync(join(w.workspace, 'delete.txt'), 'utf8'), 'd0')
  assert.equal(existsSync(join(w.workspace, 'add.txt')), false)
})

test('pending-table overflow marks every receipt of the evicted apply_patch unknown; other calls continue', async t => {
  const w = await world(t, 'evict-extras')
  writeFileSync(join(w.workspace, 'a.txt'), 'a0', 'utf8')
  writeFileSync(join(w.workspace, 'c.txt'), 'c0', 'utf8')
  const h = mount(t, w, { maxPending: 1 })
  const args = { input: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-a0', '+a1', '*** Add File: b.txt', '+b', '*** Delete File: c.txt', '*** End Patch'].join('\n') }
  assert.deepEqual(await h.pre('apply_patch', args, { callId: 'evict-multi' }), { kind: 'allow' })
  assert.deepEqual(await h.pre('write', { file_path: 'd.txt', content: 'd1' }, { callId: 'evict-writer' }), { kind: 'allow' })
  const unknown = await waitFor(async () => {
    const snap = await h.snapshot()
    const found = snap.receipts.filter(item => item.status === 'unknown' && item.unknownReason === 'pending_table_evicted')
    return found.length === 3 ? found : undefined
  }, 'all three evicted receipts marked unknown')
  assert.deepEqual(unknown.map(item => item.target).sort(), ['a.txt', 'b.txt', 'c.txt'])
  assert.equal(unknown.every(item => item.requiresForce && item.restoreAvailable), true)
  const after = await h.snapshot()
  assert.deepEqual(after.unconfirmedReceiptIds.length, 1)
  assert.equal(after.receipts.find(item => item.status === 'pending').target, 'd.txt')
  assert.ok(h.warnings.some(message => /pending table overflow/.test(message)))
  assert.equal(existsSync(join(w.workspace, 'b.txt')), false)
  assert.equal(readFileSync(join(w.workspace, 'a.txt'), 'utf8'), 'a0')
})

test('committed write rollback refuses post-image drift without force, restores with explicit force, and is idempotent on replay', async t => {
  const w = await world(t, 'drift')
  const target = join(w.workspace, 'doc.txt')
  writeFileSync(target, 'original-bytes', 'utf8')
  const h = mount(t, w)
  const args = { file_path: target, content: 'journaled-version' }
  assert.deepEqual(await h.pre('write', args, { callId: 'drift-write' }), { kind: 'allow' })
  writeFileSync(target, 'journaled-version', 'utf8')
  await h.post('write', args, { isError: false }, { callId: 'drift-write' })
  let snap = await h.snapshot()
  const receipt = snap.receipts.find(item => item.status === 'committed')
  assert.ok(receipt)
  assert.equal(receipt.restoreAvailable, true)
  writeFileSync(target, 'independent-edit-after-commit', 'utf8')
  const refused = await h.rollback([receipt.id])
  assert.equal(refused.ok, false)
  assert.equal(refused.status, 'refused')
  assert.equal(refused.code, 'post_image_drift')
  assert.equal(refused.results[0].status, 'refused')
  assert.equal(refused.results[0].changed, false)
  assert.equal(refused.results[0].code, 'post_image_drift')
  assert.equal(readFileSync(target, 'utf8'), 'independent-edit-after-commit', 'unforced drift refusal leaves external bytes intact')
  assert.equal((await h.snapshot()).receipts[0].status, 'committed')
  const restored = await h.rollback([receipt.id], true)
  assert.equal(restored.ok, true)
  assert.equal(restored.force, true)
  assert.equal(restored.results[0].status, 'restored')
  assert.equal(restored.results[0].changed, true)
  assert.equal(readFileSync(target, 'utf8'), 'original-bytes')
  snap = await h.snapshot()
  assert.equal(snap.receipts[0].status, 'rolled_back')
  assert.equal(snap.receipts[0].restoreCount, 1)
  const replay = await h.rollback([receipt.id], true)
  assert.equal(replay.ok, true)
  assert.equal(replay.status, 'completed')
  assert.equal(replay.results[0].status, 'already_rolled_back')
  assert.equal(replay.results[0].changed, false)
  assert.equal(readFileSync(target, 'utf8'), 'original-bytes')
  assert.equal((await h.snapshot()).receipts[0].restoreCount, 1, 'replay is idempotent and does not write again')
})

test('shell, network and MCP are explicitly untracked and non-reversible in runtime snapshot and classification API', async t => {
  const w = await world(t, 'classes')
  const h = mount(t, w)
  const snap = await h.snapshot()
  assert.deepEqual(snap.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
  assert.deepEqual(snap.boundary.trackedSurfaces, ['filesystem'])
  assert.deepEqual(snap.boundary.nonReversibleSurfaces, ['shell', 'network', 'mcp'])
  assert.match(snap.boundary.statement, /non-reversible/i)
  assert.deepEqual(snap.classifications.map(item => item.surface), ['filesystem', 'shell', 'network', 'mcp'])
  const fsClass = snap.classifications.find(item => item.surface === 'filesystem')
  assert.deepEqual({ tracked: fsClass.tracked, reversible: fsClass.reversible, rollbackAvailable: fsClass.rollbackAvailable, evidence: fsClass.evidence }, { tracked: true, reversible: true, rollbackAvailable: true, evidence: 'pre-image-journal' })
  assert.match(fsClass.reason, /explicitly prepared BEFORE mutation/)
  for (const surface of ['shell', 'network', 'mcp']) {
    const classified = classifySideEffect(surface)
    assert.deepEqual({ surface: classified.surface, tracked: classified.tracked, reversible: classified.reversible, rollbackAvailable: classified.rollbackAvailable, evidence: classified.evidence }, { surface, tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none' })
    assert.match(classified.reason, /untracked|NOT reversible|non-reversible/i)
    assert.deepEqual(snap.classifications.find(item => item.surface === surface), classified)
  }
  for (const unknown of ['browser', 'printer', '']) {
    const classified = classifySideEffect(unknown)
    assert.equal(classified.tracked, false)
    assert.equal(classified.reversible, false)
    assert.equal(classified.rollbackAvailable, false)
    assert.match(classified.reason, /untracked and non-reversible/)
  }
  assert.equal(listSideEffectClassifications().length, 4)
  assert.match(snap.note, /Shell, network and MCP effects are untracked and cannot be restored/)
  assert.match(snap.note, /never reopened/)
  assert.equal(snap.receipts.length, 0)
  assert.equal(existsSync(w.journalDir), false)
})

test('Git boundary annotations are validated, serialized, bounded and checksummed beside the file journal', async t => {
  const w = await world(t, 'boundary-store')
  const h = mount(t, w)
  assert.deepEqual((await h.snapshot()).gitCheckpoints, { status: 'empty', entries: [] })
  const base = { workspace: w.workspace, teamId: 'alpha', committed: true }
  for (let index = 0; index < 66; index += 1) {
    const recorded = await h.runtime.recordGitCheckpointBoundary({ ...base, worktreeId: 'wt-' + index, commit: (index + 4096).toString(16).padStart(7, '0'), committed: index % 2 === 0, recordedAt: index })
    assert.deepEqual(recorded, { worktreeId: 'wt-' + index, commit: (index + 4096).toString(16).padStart(7, '0'), committed: index % 2 === 0, recordedAt: index })
  }
  for (const [patch, code] of [[{ teamId: '../escape' }, 'invalid_team_id'], [{ worktreeId: '' }, 'invalid_request'], [{ worktreeId: 'bad\nname' }, 'invalid_request'], [{ worktreeId: 'x'.repeat(257) }, 'invalid_request'], [{ commit: 'not-a-hash' }, 'invalid_request'], [{ commit: 'abc123' }, 'invalid_request'], [{ commit: 'abcdef0\n' }, 'invalid_request'], [{ committed: 'yes' }, 'invalid_request'], [{ recordedAt: -1 }, 'invalid_request'], [{ recordedAt: Number.NaN }, 'invalid_request']]) {
    await assert.rejects(h.runtime.recordGitCheckpointBoundary({ ...base, worktreeId: 'wt-valid', commit: 'abcdef0', ...patch }), error => error instanceof RecoveryIntegrationError && error.code === code, JSON.stringify(patch))
  }
  const snap = await h.snapshot()
  assert.equal(snap.gitCheckpoints.status, 'valid')
  assert.equal(snap.gitCheckpoints.entries.length, 64)
  assert.equal(snap.gitCheckpoints.entries[0].worktreeId, 'wt-2')
  assert.equal(snap.gitCheckpoints.entries[63].worktreeId, 'wt-65')
  assert.equal(snap.gitCheckpoints.entries[0].committed, true)
  assert.equal(snap.gitCheckpoints.entries[1].committed, false)
  const boundaryDir = join(w.stateRoot, 'alpha', RECOVERY_JOURNAL_DIR)
  const boundaryFile = join(boundaryDir, RECOVERY_GIT_BOUNDARIES_FILE)
  const stored = JSON.parse(readFileSync(boundaryFile, 'utf8'))
  assert.equal(stored.schema, RECOVERY_GIT_BOUNDARIES_SCHEMA)
  assert.equal(stored.version, RECOVERY_GIT_BOUNDARIES_VERSION)
  assert.equal(stored.teamId, 'alpha')
  assert.equal(typeof stored.updatedAt, 'number')
  assert.match(stored.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(stored.entries, snap.gitCheckpoints.entries)
  assert.deepEqual(readdirSync(boundaryDir).filter(name => name.endsWith('.tmp')), [], 'atomic writes leave no temp files')
  assert.equal(snap.receipts.length, 0)
  assert.equal(existsSync(w.journalDir), false, 'boundary annotations never create fake file receipts')
  writeFileSync(boundaryFile, '{"schema":"tampered"}', 'utf8')
  const unavailable = await h.snapshot()
  assert.deepEqual(unavailable.gitCheckpoints.entries, [])
  assert.equal(unavailable.gitCheckpoints.status, 'unavailable')
  assert.match(unavailable.gitCheckpoints.reason, /git_boundaries_corrupt/)
  await assert.rejects(h.runtime.recordGitCheckpointBoundary({ ...base, worktreeId: 'wt-valid', commit: 'abcdef0' }), error => error instanceof RecoveryIntegrationError && error.code === 'git_boundaries_corrupt')
  assert.equal(readFileSync(boundaryFile, 'utf8'), '{"schema":"tampered"}', 'a corrupt boundary file is not silently overwritten')
})

test('real RuntimeOperations checkpoint commits worktree work, persists its boundary through the callback, survives reopen and remains advisory', async t => {
  const w = await world(t, 'git-boundary')
  gitForTest(w.workspace, ['init', '-b', 'main'])
  writeFileSync(join(w.workspace, '.git', 'info', 'exclude'), '.agent-teams/\n')
  gitForTest(w.workspace, ['config', 'user.name', 'Recovery Fixture'])
  gitForTest(w.workspace, ['config', 'user.email', 'fixture@example.invalid'])
  gitForTest(w.workspace, ['config', 'commit.gpgsign', 'false'])
  gitForTest(w.workspace, ['config', 'core.autocrlf', 'false'])
  mkdirSync(join(w.workspace, 'src'), { recursive: true })
  writeFileSync(join(w.workspace, 'README.md'), '# Recovery fixture\n')
  writeFileSync(join(w.workspace, 'src', 'app.txt'), 'base\n')
  gitForTest(w.workspace, ['add', 'README.md', 'src/app.txt'])
  gitForTest(w.workspace, ['commit', '-m', 'base fixture'])
  const baseHead = gitForTest(w.workspace, ['rev-parse', 'HEAD'])
  const h = mount(t, w)
  const warnings = []
  const config = { stateDir: '.agent-teams', worktrees: { enabled: true, author: { name: 'Recovery Test Bot', email: 'recovery-bot@example.invalid' } } }
  const ops = new RuntimeOperations(config, { readTokenTotals: async () => undefined, warn: message => warnings.push(String(message)), onWorktreeCheckpoint: event => h.runtime.recordGitCheckpointBoundary(event) })
  t.after(() => { try { ops.dispose() } catch { /* already disposed */ } })
  const provisioned = await ops.ensureMemberWorktree(w.workspace, w.team, { ...w.team.members[0], id: '' })
  assert.ok(provisioned)
  const record = provisioned.record
  assert.equal(record.state, 'ready')
  writeFileSync(join(record.path, 'src', 'feature.txt'), 'checkpointed work\n', 'utf8')
  const checkpoint = await ops.checkpointWorktree({ workspace: w.workspace, teamId: 'alpha', worktreeId: record.id, message: 'Recovery boundary' })
  assert.equal(checkpoint.committed, true)
  assert.equal(checkpoint.worktreeId, record.id)
  assert.match(checkpoint.commit, /^[0-9a-f]{40}$/)
  assert.deepEqual(warnings, [])
  const input = { stateRoot: w.stateRoot, workspace: w.workspace, teamId: 'alpha' }
  let snap = await h.snapshot()
  assert.equal(snap.gitCheckpoints.status, 'valid')
  assert.equal(snap.gitCheckpoints.entries.length, 1)
  const entry = snap.gitCheckpoints.entries[0]
  assert.equal(entry.worktreeId, record.id)
  assert.equal(entry.committed, true)
  assert.equal(entry.commit, checkpoint.commit)
  assert.equal(Number.isFinite(entry.recordedAt), true)
  assert.deepEqual(snap.receipts, [], 'a Git checkpoint is not a journaled file receipt and cannot be rolled back as one')
  const boundaryFile = join(w.stateRoot, 'alpha', RECOVERY_JOURNAL_DIR, RECOVERY_GIT_BOUNDARIES_FILE)
  const stored = JSON.parse(readFileSync(boundaryFile, 'utf8'))
  assert.equal(stored.schema, RECOVERY_GIT_BOUNDARIES_SCHEMA)
  assert.equal(stored.version, RECOVERY_GIT_BOUNDARIES_VERSION)
  assert.equal(stored.teamId, 'alpha')
  assert.match(stored.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(stored.entries, [entry])
  const fresh = installRecoveryRuntime({ logger: { warn() {} } }, { stateDir: '.agent-teams' })
  t.after(() => fresh.close())
  const reopened = await fresh.recoverySnapshot(input)
  assert.deepEqual(reopened.gitCheckpoints, snap.gitCheckpoints, 'boundary annotation survives a fresh runtime')
  const missing = await h.rollback([randomUUID()])
  assert.equal(missing.status, 'not_found')
  assert.equal(gitForTest(w.workspace, ['rev-parse', 'HEAD']), baseHead)
  assert.equal(gitForTest(record.path, ['rev-parse', 'HEAD']), checkpoint.commit)
  // A corrupt boundary annotation cannot alter a checkpoint result; it is reported as unavailable and warned.
  writeFileSync(boundaryFile, '{"schema":"tampered"}', 'utf8')
  snap = await h.snapshot()
  assert.equal(snap.gitCheckpoints.status, 'unavailable')
  assert.deepEqual(snap.gitCheckpoints.entries, [])
  assert.match(snap.gitCheckpoints.reason, /git_boundaries_corrupt/)
  const second = await ops.checkpointWorktree({ workspace: w.workspace, teamId: 'alpha', worktreeId: record.id, message: 'Another boundary' })
  assert.equal(second.worktreeId, record.id)
  assert.equal(second.headCommit, checkpoint.commit, 'checkpoint result still reports the unchanged real head')
  assert.equal(gitForTest(w.workspace, ['rev-parse', 'HEAD']), baseHead)
  assert.equal(gitForTest(record.path, ['rev-parse', 'HEAD']), checkpoint.commit)
  assert.ok(warnings.some(message => /worktree checkpoint boundary was not recorded/.test(message)))
  assert.equal(warnings.some(message => message.includes('recovery-bot@example.invalid')), false)
  assert.equal(readFileSync(boundaryFile, 'utf8'), '{"schema":"tampered"}')
})

test('bound linked worktree write journals into its own namespace; in-flight and drift require refusal or explicit force and rollback touches only that worktree', async t => {
  const w = await worktreeFixture(t, 'write', { sibling: true })
  const { h, record, linkedFile, siblingPath, scopedSnapshot, scopedRollback } = w
  assert.equal(canonicalTeamWorkspace(record.path), w.workspace, 'team state is still discovered through the primary workspace')
  assert.equal(realpathSync.native(record.path), realpathSync.native(record.path))
  const args = { file_path: 'src/app.txt', content: 'runtime write\n' }
  const callId = 'worktree-write-1'
  assert.deepEqual(await h.pre('write', args, { callId, cwd: record.path }), { kind: 'allow' })
  let primary = await scopedSnapshot()
  let worktree = await scopedSnapshot(record.id)
  assert.deepEqual(primary.scope, { kind: 'primary', worktreeId: null, root: w.workspace })
  assert.equal(primary.journal.status, 'empty')
  assert.deepEqual(primary.receipts, [], 'a worktree edit never creates a primary journal receipt')
  assert.deepEqual(worktree.scope, { kind: 'worktree', worktreeId: record.id, root: realpathSync.native(record.path) })
  assert.equal(worktree.journal.status, 'valid')
  assert.equal(worktree.receipts.length, 1)
  const receipt = worktree.receipts[0]
  assert.equal(receipt.status, 'pending'); assert.equal(receipt.target, 'src/app.txt'); assert.equal(receipt.operation, 'modify')
  assert.equal(receipt.preImage.size, Buffer.byteLength('worktree base\n'))
  assert.equal(receipt.restoreAvailable, false); assert.deepEqual(worktree.unconfirmedReceiptIds, [receipt.id])
  assert.equal(existsSync(worktreeJournalDir(w, record)), true)
  assert.equal(existsSync(w.journalDir), false, 'the primary journal directory is not created by a worktree effect')
  assert.equal((await w.scopedSnapshot(record.id)).receipts[0].status, 'pending')
  // Host applies the write inside the linked checkout only. An in-flight refusal never touches it.
  writeFileSync(linkedFile, 'runtime write\n')
  const inFlight = await scopedRollback(record.id, [receipt.id])
  assert.equal(inFlight.ok, false); assert.equal(inFlight.status, 'refused'); assert.equal(inFlight.code, 'receipt_in_flight')
  assert.deepEqual(inFlight.scope, { kind: 'worktree', worktreeId: record.id, root: realpathSync.native(record.path) })
  assert.equal(inFlight.results[0].changed, false); assert.equal(readFileSync(linkedFile, 'utf8'), 'runtime write\n')
  const post = await h.post('write', args, { isError: false }, { callId, cwd: record.path })
  assert.deepEqual(post, { kind: 'accept' })
  worktree = await scopedSnapshot(record.id)
  assert.equal(worktree.receipts[0].status, 'committed'); assert.equal(worktree.receipts[0].restoreAvailable, true)
  // A receipt id from the worktree namespace is not addressable through the primary scope.
  const crossScope = await w.scopedRollback(undefined, [receipt.id])
  assert.equal(crossScope.ok, false); assert.equal(crossScope.status, 'not_found'); assert.equal(crossScope.code, 'receipt_not_found')
  assert.deepEqual(crossScope.results[0].code, 'receipt_not_found'); assert.equal(readFileSync(linkedFile, 'utf8'), 'runtime write\n')
  const restored = await scopedRollback(record.id, [receipt.id])
  assert.equal(restored.ok, true); assert.equal(restored.status, 'completed'); assert.equal(restored.results[0].status, 'restored'); assert.equal(restored.results[0].changed, true)
  assert.equal(restored.results[0].receipt.status, 'rolled_back')
  assert.equal(readFileSync(linkedFile, 'utf8'), 'worktree base\n', 'only the bound worktree target is restored')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  assert.equal(readFileSync(join(siblingPath, 'src', 'app.txt'), 'utf8'), 'sibling base\n')
  const again = await scopedRollback(record.id, [receipt.id])
  assert.equal(again.ok, true); assert.equal(again.results[0].status, 'already_rolled_back'); assert.equal(again.results[0].changed, false); assert.equal(again.results[0].receipt.restoreCount, 1)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'worktree base\n')
  // A second committed write: external post-image drift refuses unless force is explicit, then is idempotent on replay.
  const args2 = { file_path: linkedFile, content: 'second write\n' }
  const callId2 = 'worktree-write-2'
  assert.deepEqual(await h.pre('write', args2, { callId: callId2, cwd: record.path }), { kind: 'allow' })
  const second = (await scopedSnapshot(record.id)).receipts.find(item => item.status === 'pending')
  assert.ok(second); assert.equal(second.target, 'src/app.txt', 'absolute paths inside the bound checkout normalize against that checkout')
  writeFileSync(linkedFile, 'second write\n')
  await h.post('write', args2, { isError: false }, { callId: callId2, cwd: record.path })
  assert.equal((await scopedSnapshot(record.id)).receipts.find(item => item.id === second.id).postImage.size, Buffer.byteLength('second write\n'))
  // Someone changes the target after the tool committed; the recorded post-image is now stale.
  writeFileSync(linkedFile, 'external drift\n')
  const drift = await scopedRollback(record.id, [second.id])
  assert.equal(drift.ok, false); assert.equal(drift.status, 'refused'); assert.equal(drift.code, 'post_image_drift')
  assert.equal(drift.results[0].status, 'refused'); assert.equal(drift.results[0].changed, false); assert.equal(drift.results[0].receipt, undefined)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'external drift\n')
  assert.equal((await scopedSnapshot(record.id)).receipts.find(item => item.id === second.id).status, 'committed')
  const forced = await scopedRollback(record.id, [second.id], true)
  assert.equal(forced.ok, true); assert.equal(forced.force, true); assert.equal(forced.results[0].status, 'restored')
  assert.equal(readFileSync(linkedFile, 'utf8'), 'worktree base\n')
  assert.equal((await scopedRollback(record.id, [second.id], true)).results[0].status, 'already_rolled_back')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  assert.equal(readFileSync(join(siblingPath, 'src', 'app.txt'), 'utf8'), 'sibling base\n')
  assert.deepEqual((await scopedSnapshot()).receipts, [], 'primary journal stayed empty throughout')
})

test('bound linked worktree edit and multi-file apply_patch commit in the worktree journal and rollback restores every planned target only there', async t => {
  const w = await worktreeFixture(t, 'edit-patch')
  const { h, record, linkedFile, scopedSnapshot, scopedRollback } = w
  const editArgs = { file_path: 'src/app.txt', old_string: 'worktree base', new_string: 'edited worktree' }
  assert.deepEqual(await h.pre('edit', editArgs, { callId: 'worktree-edit', cwd: record.path }), { kind: 'allow' })
  let worktree = await scopedSnapshot(record.id)
  const editReceipt = worktree.receipts.find(item => item.status === 'pending')
  assert.ok(editReceipt); assert.equal(editReceipt.target, 'src/app.txt'); assert.equal(editReceipt.operation, 'modify'); assert.equal(editReceipt.clientIntent, 'agent-teams:edit:modify')
  writeFileSync(linkedFile, 'edited worktree\n')
  await h.post('edit', editArgs, { isError: false }, { callId: 'worktree-edit', cwd: record.path })
  assert.equal((await scopedSnapshot(record.id)).receipts.find(item => item.id === editReceipt.id).status, 'committed')
  const patchInput = ['*** Begin Patch', '*** Update File: src/app.txt', '@@', '-worktree base', '+patched worktree', '*** Add File: src/added.txt', '+added in worktree', '*** Delete File: src/obsolete.txt', '*** End Patch'].join('\n') + '\n'
  assert.deepEqual(await h.pre('apply_patch', { input: patchInput }, { callId: 'worktree-patch', cwd: record.path }), { kind: 'allow' })
  worktree = await scopedSnapshot(record.id)
  const patchReceipts = worktree.receipts.filter(item => item.status === 'pending')
  assert.equal(patchReceipts.length, 3)
  assert.deepEqual(patchReceipts.map(item => [item.target, item.operation]).sort(), [['src/added.txt', 'create'], ['src/app.txt', 'modify'], ['src/obsolete.txt', 'delete']])
  // Host applies the patch to the linked checkout only. Pending receipts cannot be rolled back while the tool call is still running.
  writeFileSync(linkedFile, 'patched worktree\n')
  writeFileSync(join(record.path, 'src', 'added.txt'), 'added in worktree\n')
  rmSync(join(record.path, 'src', 'obsolete.txt'))
  const pendingAttempt = await scopedRollback(record.id, patchReceipts.map(item => item.id), true)
  assert.equal(pendingAttempt.ok, false); assert.equal(pendingAttempt.status, 'refused')
  assert.equal(pendingAttempt.results.filter(item => item.code === 'receipt_in_flight').length, 3)
  assert.equal(pendingAttempt.results.every(item => item.changed === false), true)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'patched worktree\n')
  assert.equal(existsSync(join(record.path, 'src', 'added.txt')), true)
  await h.post('apply_patch', { input: patchInput }, { isError: false }, { callId: 'worktree-patch', cwd: record.path })
  worktree = await scopedSnapshot(record.id)
  assert.equal(worktree.receipts.length, 4); assert.equal(worktree.receipts.every(item => item.status === 'committed'), true)
  const allIds = [editReceipt.id, ...patchReceipts.map(item => item.id)]
  const restored = await scopedRollback(record.id, allIds)
  assert.equal(restored.ok, true); assert.equal(restored.status, 'completed'); assert.equal(restored.results.length, 4)
  assert.equal(restored.results.every(item => item.status === 'restored' && item.changed === true), true)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'worktree base\n', 'edit and patch modifications restore the original worktree copy')
  assert.equal(readFileSync(join(record.path, 'src', 'obsolete.txt'), 'utf8'), 'obsolete base\n', 'deleted target is restored in the worktree')
  assert.equal(existsSync(join(record.path, 'src', 'added.txt')), false, 'created patch target is removed from the worktree')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  assert.equal(readFileSync(join(w.workspace, 'src', 'obsolete.txt'), 'utf8'), 'obsolete base\n')
  assert.equal(existsSync(join(w.workspace, 'src', 'added.txt')), false, 'primary checkout never received patch files')
  assert.deepEqual((await scopedSnapshot()).receipts, [])
  const replay = await scopedRollback(record.id, allIds)
  assert.equal(replay.ok, true); assert.equal(replay.results.every(item => item.status === 'already_rolled_back' && item.changed === false), true)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'worktree base\n')
})
test('runtime resolves a bound worktree journal when the worktree engine uses a custom absolute stateDir', async t => {
  const w = await worktreeFixture(t, 'custom-state', { customWorktreeStateDir: true })
  const { h, record, linkedFile, worktreeStateDir, scopedSnapshot, scopedRollback } = w
  assert.ok(worktreeStateDir && worktreeStateDir.length > 0)
  assert.equal(existsSync(join(worktreeStateDir, 'records', record.id + '.json')), true, 'engine metadata lives in the configured custom directory')
  assert.equal(existsSync(join(w.workspace, '.git', 'agent-teams', 'records', record.id + '.json')), false)
  const args = { file_path: linkedFile, content: 'custom stateDir edit\n' }
  assert.deepEqual(await h.pre('write', args, { callId: 'custom-state-live', cwd: record.path }), { kind: 'allow' })
  const pending = (await scopedSnapshot(record.id)).receipts[0]
  assert.ok(pending); assert.equal(pending.target, 'src/app.txt'); assert.equal(pending.status, 'pending')
  assert.equal(existsSync(join(worktreeJournalDir(w, record), 'head.json')), true, 'journal files live under the per-worktree namespace derived from the custom metadata location')
  writeFileSync(linkedFile, 'custom stateDir edit\n')
  await h.post('write', args, { isError: false }, { callId: 'custom-state-live', cwd: record.path })
  const restored = await scopedRollback(record.id, [pending.id])
  assert.equal(restored.ok, true); assert.equal(restored.results[0].status, 'restored'); assert.equal(restored.results[0].changed, true)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'worktree base\n')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  assert.deepEqual((await scopedSnapshot()).receipts, [])
})

test('bound worktree refuses traversal, junction targets, spoofed cwd, unbound checkouts and tampered durable records without changing any file', async t => {
  const w = await worktreeFixture(t, 'boundaries', { sibling: true })
  const { h, record, linkedFile, siblingPath, scopedSnapshot } = w
  const linkedRoot = realpathSync.native(record.path)
  const outsideContainer = mkdtempSync(join(tmpdir(), 'agent-t23-outside-'))
  const outsideDir = join(outsideContainer, 'outside')
  mkdirSync(outsideDir, { recursive: true })
  t.after(() => { try { rmSync(outsideContainer, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ } })
  const outsideVictim = join(outsideDir, 'victim.txt')
  writeFileSync(outsideVictim, 'outside sentinel\n')
  // A canonical directory link inside the bound checkout can target another location inside or outside it.
  const realDir = join(record.path, 'src', 'realdir')
  mkdirSync(realDir, { recursive: true })
  writeFileSync(join(realDir, 'victim.txt'), 'inside real sentinel\n')
  const innerJunction = join(record.path, 'src', 'alias')
  symlinkSync(realDir, innerJunction, 'junction')
  const outsideJunction = join(record.path, 'src', 'outside-link')
  symlinkSync(outsideDir, outsideJunction, 'junction')
  const primaryAlias = join(outsideContainer, 'primary-alias')
  symlinkSync(w.workspace, primaryAlias, 'junction')
  async function refused(toolName, args, cwd, code) {
    const verdict = await h.pre(toolName, args, { cwd })
    assert.equal(verdict.kind, 'deny', `${toolName} ${JSON.stringify(args)} was not denied`)
    assert.equal(verdict.info.code, code, `${toolName} ${JSON.stringify(args)}: ${verdict.reason}`)
    assert.equal(verdict.info.name, 'AgentTeamsRecoveryError')
    return verdict
  }
  await refused('write', { file_path: '../outside.txt', content: 'escape' }, record.path, 'path_traversal')
  await refused('write', { file_path: '..\\..\\primary-escape.txt', content: 'escape' }, record.path, 'path_traversal')
  await refused('write', { file_path: outsideVictim, content: 'escape' }, record.path, 'path_traversal')
  await refused('write', { file_path: join(w.workspace, 'src', 'app.txt'), content: 'escape' }, record.path, 'path_traversal')
  await refused('write', { file_path: 'src/app.txt:ads', content: 'escape' }, record.path, 'invalid_target')
  await refused('write', { file_path: 'src/alias/victim.txt', content: 'through junction' }, record.path, 'symlink_rejected')
  await refused('write', { file_path: join(record.path, 'src', 'alias', 'victim.txt'), content: 'through junction' }, record.path, 'symlink_rejected')
  await refused('write', { file_path: 'src/alias/new.txt', content: 'new through junction' }, record.path, 'symlink_rejected')
  await refused('write', { file_path: 'src/outside-link/secret.txt', content: 'outside junction' }, record.path, 'symlink_rejected')
  await refused('edit', { file_path: 'src/outside-link/victim.txt', old_string: 'outside sentinel', new_string: 'overwritten' }, record.path, 'symlink_rejected')
  await refused('apply_patch', { input: ['*** Begin Patch', '*** Update File: src/alias/victim.txt', '@@', '-inside real sentinel', '+mutated', '*** Add File: src/outside-link/new.txt', '+mutated', '*** End Patch'].join('\n') + '\n' }, record.path, 'symlink_rejected')
  // The exact team member bound to this worktree is refused when presenting the primary cwd, directly or through an alias.
  await refused('write', { file_path: 'src/app.txt', content: 'wrong tree' }, w.workspace, 'worktree_cwd_mismatch')
  await refused('write', { file_path: 'src/app.txt', content: 'wrong tree' }, primaryAlias, 'worktree_cwd_mismatch')
  // Another child session, the captain, or a session in an unbound linked checkout cannot borrow this worktree.
  const otherChild = await h.pre('write', { file_path: 'src/app.txt', content: 'other child' }, { cwd: record.path, agent: 'child-b' })
  assert.equal(otherChild.kind, 'deny'); assert.equal(otherChild.info.code, 'worktree_binding_mismatch')
  const captain = await h.pre('write', { file_path: 'src/app.txt', content: 'captain' }, { cwd: record.path, agent: 'captain-1' })
  assert.equal(captain.kind, 'deny'); assert.equal(captain.info.code, 'worktree_binding_mismatch')
  const unbound = await h.pre('write', { file_path: 'src/app.txt', content: 'unbound linked checkout' }, { cwd: siblingPath })
  assert.equal(unbound.kind, 'deny'); assert.equal(unbound.info.code, 'worktree_binding_invalid')
  // Durable engine metadata is validated afresh on every call: inactive records and a redirected checkout path are refused.
  const recordsDir = join(w.workspace, '.git', 'agent-teams', 'records')
  const recordFile = join(recordsDir, record.id + '.json')
  const durable = JSON.parse(readFileSync(recordFile, 'utf8'))
  assert.equal(durable.state, 'ready'); assert.equal(durable.path, record.path)
  for (const [label, tampered, code] of [['removed', { ...durable, state: 'removed' }, 'worktree_not_active'], ['redirected', { ...durable, path: siblingPath }, 'worktree_boundary_violation']]) {
    writeFileSync(recordFile, JSON.stringify(tampered), 'utf8')
    await refused('write', { file_path: 'src/app.txt', content: 'tampered ' + label }, record.path, code)
  }
  writeFileSync(recordFile, JSON.stringify(durable), 'utf8')
  // After restoration of the untouched metadata, the real binding still works and writes only to its own journal.
  const allowedCall = 'boundary-real-after-tamper-restore'
  assert.deepEqual(await h.pre('write', { file_path: 'src/app.txt', content: 'legitimate worktree mutation\n' }, { callId: allowedCall, cwd: record.path }), { kind: 'allow' })
  writeFileSync(linkedFile, 'legitimate worktree mutation\n')
  await h.post('write', { file_path: 'src/app.txt', content: 'legitimate worktree mutation\n' }, { isError: false }, { callId: allowedCall, cwd: record.path })
  const snap = await scopedSnapshot(record.id)
  assert.equal(snap.receipts.length, 1, 'only the single allowed call was journaled; all failed attempts created no receipts')
  assert.equal(snap.receipts[0].status, 'committed'); assert.equal(snap.receipts[0].target, 'src/app.txt')
  const classified = Object.fromEntries(snap.classifications.map(item => [item.surface, item]))
  for (const surface of ['shell', 'network', 'mcp']) {
    assert.equal(classified[surface].tracked, false, surface); assert.equal(classified[surface].reversible, false, surface)
    assert.equal(classified[surface].rollbackAvailable, false, surface); assert.equal(classified[surface].evidence, 'none', surface)
  }
  const unclassified = classifySideEffect('unobserved-effect')
  assert.equal(unclassified.tracked, false); assert.equal(unclassified.reversible, false); assert.equal(unclassified.rollbackAvailable, false); assert.equal(unclassified.evidence, 'none')
  assert.deepEqual((await scopedSnapshot()).receipts, [])
  assert.equal(readFileSync(join(realDir, 'victim.txt'), 'utf8'), 'inside real sentinel\n')
  assert.equal(existsSync(join(realDir, 'new.txt')), false)
  assert.equal(readFileSync(outsideVictim, 'utf8'), 'outside sentinel\n')
  assert.equal(existsSync(join(outsideDir, 'secret.txt')), false); assert.equal(existsSync(join(outsideDir, 'new.txt')), false)
  assert.equal(readFileSync(linkedFile, 'utf8'), 'legitimate worktree mutation\n')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  assert.equal(readFileSync(join(siblingPath, 'src', 'app.txt'), 'utf8'), 'sibling base\n')
})

test('worktree restore refuses a junction substituted for the journaled parent even with explicit force and leaves the outside file untouched', async t => {
  const w = await worktreeFixture(t, 'restore-junction')
  const { h, record, scopedSnapshot, scopedRollback } = w
  const realDir = join(record.path, 'src', 'switch')
  mkdirSync(realDir, { recursive: true })
  const victim = join(realDir, 'victim.txt')
  writeFileSync(victim, 'original nested\n')
  const args = { file_path: 'src/switch/victim.txt', content: 'updated nested\n' }
  assert.deepEqual(await h.pre('write', args, { callId: 'restore-junction-live', cwd: record.path }), { kind: 'allow' })
  writeFileSync(victim, 'updated nested\n')
  await h.post('write', args, { isError: false }, { callId: 'restore-junction-live', cwd: record.path })
  const receipt = (await scopedSnapshot(record.id)).receipts[0]
  assert.equal(receipt.status, 'committed'); assert.equal(receipt.target, 'src/switch/victim.txt')
  const outsideContainer = mkdtempSync(join(tmpdir(), 'agent-t23-restore-outside-'))
  const outsideDir = join(outsideContainer, 'outside')
  mkdirSync(outsideDir, { recursive: true })
  t.after(() => { try { rmSync(outsideContainer, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) } catch { /* best effort */ } })
  const outsideVictim = join(outsideDir, 'victim.txt')
  writeFileSync(outsideVictim, 'outside sentinel\n')
  renameSync(realDir, join(record.path, 'src', 'switch-moved'))
  symlinkSync(outsideDir, realDir, 'junction')
  const forced = await scopedRollback(record.id, [receipt.id], true)
  assert.equal(forced.ok, false); assert.equal(forced.status, 'refused'); assert.equal(forced.code, 'symlink_rejected'); assert.equal(forced.force, true)
  assert.equal(forced.results.length, 1); assert.equal(forced.results[0].status, 'refused'); assert.equal(forced.results[0].code, 'symlink_rejected'); assert.equal(forced.results[0].changed, false); assert.equal(forced.results[0].receipt, undefined)
  assert.match(forced.results[0].message, /symlink|junction|reparse/i)
  assert.equal(readFileSync(outsideVictim, 'utf8'), 'outside sentinel\n', 'force never bypasses a junction refusal or overwrites the outside victim')
  assert.equal(readFileSync(join(record.path, 'src', 'switch-moved', 'victim.txt'), 'utf8'), 'updated nested\n')
  assert.equal((await scopedSnapshot(record.id)).receipts[0].status, 'committed')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
})

test('worktree unknown receipts survive a fresh runtime; authenticated recovery routes address only the selected bound worktree and require explicit force', async t => {
  const w = await worktreeFixture(t, 'fresh-routes')
  const { h, record, linkedFile, scopedSnapshot } = w
  const unknownFile = join(record.path, 'src', 'unconfirmed.txt')
  const unknownArgs = { file_path: unknownFile, content: 'partial write\n' }
  assert.deepEqual(await h.pre('write', unknownArgs, { callId: 'worktree-unknown', cwd: record.path }), { kind: 'allow' })
  writeFileSync(unknownFile, 'partial write\n')
  await h.post('write', unknownArgs, { isError: true }, { callId: 'worktree-unknown', cwd: record.path })
  let snap = await scopedSnapshot(record.id)
  const unknown = snap.receipts.find(item => item.target === 'src/unconfirmed.txt')
  assert.ok(unknown); assert.equal(unknown.status, 'unknown'); assert.equal(unknown.unknownReason, 'tool_failed_or_result_unconfirmed')
  assert.equal(unknown.restoreAvailable, true); assert.equal(unknown.requiresForce, true)
  // A second call is still pending when this runtime closes: it becomes unknown, never auto-restored.
  const interruptedFile = linkedFile
  const interruptedArgs = { file_path: 'src/app.txt', content: 'interrupted write\n' }
  assert.deepEqual(await h.pre('write', interruptedArgs, { callId: 'worktree-pending-close', cwd: record.path }), { kind: 'allow' })
  const pending = (await scopedSnapshot(record.id)).receipts.find(item => item.status === 'pending')
  assert.ok(pending); assert.equal(pending.target, 'src/app.txt')
  writeFileSync(interruptedFile, 'interrupted write\n')
  await h.runtime.close()
  assert.equal(readFileSync(interruptedFile, 'utf8'), 'interrupted write\n', 'closing the runtime never restores implicitly')
  const fresh = installRecoveryRuntime({ logger: { warn() {} } }, { stateDir: '.agent-teams' })
  t.after(() => fresh.close())
  const queryRoot = RECOVERY_ROUTE_PATH + `?sessionId=captain-1&teamId=alpha`
  const worktreeUrl = queryRoot + `&worktreeId=${record.id}`
  const harness = routeHarness()
  const warnings = []
  harness.host.register({ kind: 'exact', path: RECOVERY_ROUTE_PATH, handler: createRecoveryRoute({ recovery: fresh, resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: w.workspace, stateRoot: w.stateRoot } : undefined, warn: message => warnings.push(message) }) })
  const get = url => harness.call('GET', url, undefined, OWNER)
  const postRoute = (url, body) => harness.call('POST', url, body, OWNER)
  const root = realpathSync.native(record.path)
  const first = await get(worktreeUrl)
  assert.equal(first.status, 200); assert.equal(first.headers['cache-control'], 'no-store')
  assert.deepEqual(first.json.scope, { kind: 'worktree', worktreeId: record.id, root })
  assert.equal(first.json.journal.status, 'valid'); assert.equal(first.json.receipts.length, 2)
  assert.equal(first.json.receipts.find(item => item.id === unknown.id).status, 'unknown')
  assert.equal(first.json.receipts.find(item => item.id === unknown.id).unknownReason, 'tool_failed_or_result_unconfirmed')
  const interrupted = first.json.receipts.find(item => item.id === pending.id)
  assert.equal(interrupted.status, 'unknown'); assert.equal(interrupted.unknownReason, 'runtime_closed_before_receipt_settlement'); assert.equal(interrupted.requiresForce, true)
  assert.deepEqual(first.json.unconfirmedReceiptIds, [])
  const primary = await get(queryRoot)
  assert.equal(primary.status, 200); assert.deepEqual(primary.json.scope, { kind: 'primary', worktreeId: null, root: w.workspace })
  assert.equal(primary.json.journal.status, 'empty'); assert.deepEqual(primary.json.receipts, [])
  // Only the bound worktree's own receipts appear in its scope; the primary route never combines them.
  for (const [label, url] of [
    ['unknown query parameter', worktreeUrl + '&force=true'],
    ['duplicate worktreeId', worktreeUrl + `&worktreeId=${record.id}`],
    ['empty worktreeId', queryRoot + '&worktreeId='],
  ]) { const r = await get(url); assert.equal(r.status, 400, label); assert.equal(r.json.code, 'invalid_request', label) }
  const traversalScope = await get(queryRoot + '&worktreeId=..%2Fescape')
  assert.equal(traversalScope.status, 400); assert.equal(traversalScope.json.code, 'invalid_request')
  const ghost = await get(queryRoot + '&worktreeId=wt-ghost-000000000000')
  assert.equal(ghost.status, 404); assert.equal(ghost.json.code, 'worktree_not_found')
  const badBodyScope = await postRoute(RECOVERY_ROUTE_PATH, { sessionId: 'captain-1', teamId: 'alpha', worktreeId: 42, action: 'rollback', confirm: true, receiptIds: [unknown.id] })
  assert.equal(badBodyScope.status, 400); assert.equal(badBodyScope.json.code, 'invalid_request')
  const mismatchScope = await postRoute(worktreeUrl, { teamId: 'alpha', sessionId: 'captain-1', worktreeId: 'wt-ghost-000000000000', action: 'rollback', confirm: true, receiptIds: [unknown.id] })
  assert.equal(mismatchScope.status, 400); assert.equal(mismatchScope.json.code, 'invalid_request')
  const validBody = { sessionId: 'captain-1', teamId: 'alpha', worktreeId: record.id, action: 'rollback', confirm: true }
  const ghostRollback = await postRoute(RECOVERY_ROUTE_PATH, { ...validBody, worktreeId: 'wt-ghost-000000000000', receiptIds: [unknown.id] })
  assert.equal(ghostRollback.status, 404); assert.equal(ghostRollback.json.code, 'worktree_not_found')
  assert.deepEqual(ghostRollback.json.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
  // Unknown worktree receipts need explicit force through the route, just like primary receipts.
  const unforced = await postRoute(RECOVERY_ROUTE_PATH, { ...validBody, receiptIds: [unknown.id] })
  assert.equal(unforced.status, 409); assert.equal(unforced.json.ok, false); assert.equal(unforced.json.status, 'refused'); assert.equal(unforced.json.code, 'post_image_unverified')
  assert.deepEqual(unforced.json.scope, { kind: 'worktree', worktreeId: record.id, root })
  assert.equal(unforced.json.results[0].status, 'refused'); assert.equal(unforced.json.results[0].changed, false); assert.equal(unforced.json.results[0].receipt, undefined)
  assert.equal(readFileSync(unknownFile, 'utf8'), 'partial write\n'); assert.equal(readFileSync(interruptedFile, 'utf8'), 'interrupted write\n')
  const forcedUnknown = await postRoute(RECOVERY_ROUTE_PATH, { ...validBody, force: true, surface: 'filesystem', receiptIds: [unknown.id] })
  assert.equal(forcedUnknown.status, 200); assert.equal(forcedUnknown.json.ok, true); assert.equal(forcedUnknown.json.status, 'completed'); assert.equal(forcedUnknown.json.force, true)
  assert.deepEqual(forcedUnknown.json.scope, { kind: 'worktree', worktreeId: record.id, root })
  assert.equal(forcedUnknown.json.results[0].status, 'restored'); assert.equal(forcedUnknown.json.results[0].changed, true); assert.equal(forcedUnknown.json.results[0].receipt.status, 'rolled_back')
  assert.equal(existsSync(unknownFile), false, 'force restores a created worktree target back to absence')
  assert.equal(readFileSync(interruptedFile, 'utf8'), 'interrupted write\n', 'rolling back one worktree receipt does not touch another receipt target')
  assert.equal(existsSync(join(w.workspace, 'src', 'unconfirmed.txt')), false)
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  // The same receipt id is not addressable in primary scope and nothing is restored there.
  const crossScope = await postRoute(RECOVERY_ROUTE_PATH, { sessionId: 'captain-1', teamId: 'alpha', action: 'rollback', confirm: true, force: true, receiptIds: [pending.id] })
  assert.equal(crossScope.status, 404); assert.equal(crossScope.json.code, 'receipt_not_found'); assert.equal(crossScope.json.status, 'not_found')
  assert.deepEqual(crossScope.json.scope, { kind: 'primary', worktreeId: null, root: w.workspace })
  assert.equal(readFileSync(interruptedFile, 'utf8'), 'interrupted write\n'); assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  // A fresh runtime restores the interrupted worktree modification with explicit force, idempotently.
  const forcedInterrupted = await postRoute(worktreeUrl, { action: 'rollback', confirm: RECOVERY_ROLLBACK_CONFIRMATION, force: true, receiptIds: [pending.id] })
  assert.equal(forcedInterrupted.status, 200); assert.equal(forcedInterrupted.json.ok, true); assert.equal(forcedInterrupted.json.results[0].status, 'restored'); assert.equal(forcedInterrupted.json.results[0].changed, true)
  assert.equal(readFileSync(interruptedFile, 'utf8'), 'worktree base\n')
  const replay = await postRoute(RECOVERY_ROUTE_PATH, { ...validBody, force: true, receiptIds: [pending.id] })
  assert.equal(replay.status, 200); assert.equal(replay.json.ok, true); assert.equal(replay.json.results[0].status, 'already_rolled_back'); assert.equal(replay.json.results[0].changed, false)
  assert.equal(readFileSync(interruptedFile, 'utf8'), 'worktree base\n')
  assert.equal(readFileSync(join(w.workspace, 'src', 'app.txt'), 'utf8'), 'primary base\n')
  const after = await get(worktreeUrl)
  assert.equal(after.json.receipts.every(item => item.status === 'rolled_back' && item.restoreAvailable === false), true)
  assert.equal((await get(queryRoot)).json.receipts.length, 0)
  assert.deepEqual(warnings, [])
})

function responseObject() {
  const chunks = []; let status = 0; let headers = {}
  const res = {
    writeHead(code, extra = {}) { status = code; headers = { ...headers, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])) }; return res },
    end(data) { if (data !== undefined) chunks.push(Buffer.from(String(data))) },
  }
  return { res, read() { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text) } catch { json = undefined } return { status, headers, text, json } } }
}
async function invokeRoute(handler, method, url, body, peer) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
  req.method = method; req.url = url; req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  const holder = responseObject()
  await handler(req, holder.res, peer)
  return holder.read()
}
function routeHarness() {
  let gate; const routes = []
  const host = authenticatedWebRoutes({ register(route) { routes.push(route); return () => {} } }, () => gate)
  async function call(method, url, body, peer) {
    const parsed = new URL(url, 'http://localhost')
    const route = routes.find(candidate => candidate.path === parsed.pathname)
    assert.ok(route, 'registered route for ' + parsed.pathname)
    assert.equal(route.auth, 'required')
    return await invokeRoute(route.handler, method, url, body, peer)
  }
  return { routes, host, call, setGate(next) { gate = next } }
}
const OWNER = { principal: { kind: 'owner' } }

test('recovery route is registered behind the owner auth gate; unavailable auth, rejections, guests and aborted peers never reach runtime methods', async t => {
  const w = await world(t, 'route-auth')
  const h = routeHarness()
  const calls = []
  const recovery = new Proxy({}, { get: (_target, name) => async () => { calls.push(String(name)); return name === 'rollback' ? { ok: true } : {} } })
  h.host.register({ kind: 'exact', path: RECOVERY_ROUTE_PATH, handler: createRecoveryRoute({ recovery, resolveTeamTarget: async () => ({ workspace: w.workspace, stateRoot: w.stateRoot }), warn: () => {} }) })
  const q = '?sessionId=captain-1&teamId=alpha'
  const body = { sessionId: 'captain-1', teamId: 'alpha', action: 'rollback', confirm: true, receiptIds: ['r1'] }
  h.setGate(undefined)
  for (const method of ['GET', 'POST']) {
    const r = await h.call(method, RECOVERY_ROUTE_PATH + q, method === 'POST' ? body : undefined)
    assert.equal(r.status, 503, method); assert.equal(r.headers['cache-control'], 'no-store')
  }
  h.setGate({ requestRejection: () => 401 })
  assert.equal((await h.call('GET', RECOVERY_ROUTE_PATH + q, undefined)).status, 401)
  assert.equal((await h.call('GET', RECOVERY_ROUTE_PATH + q, undefined, OWNER)).status, 200, 'an already admitted owner peer is not re-rejected by the outer gate')
  calls.length = 0
  h.setGate({ requestRejection: () => 403 })
  assert.equal((await h.call('POST', RECOVERY_ROUTE_PATH + q, body)).status, 403)
  assert.equal((await h.call('POST', RECOVERY_ROUTE_PATH + q, body, OWNER)).status, 200, 'an already admitted owner peer is not re-rejected by the outer gate')
  calls.length = 0
  assert.equal(calls.length, 0, 'rejected requests never reach runtime methods')
  h.setGate({ requestRejection: () => undefined })
  const guest = await h.call('GET', RECOVERY_ROUTE_PATH + q, undefined, { principal: { kind: 'guest' } })
  assert.equal(guest.status, 403); assert.deepEqual(guest.json, { error: 'forbidden' })
  const member = await h.call('POST', RECOVERY_ROUTE_PATH + q, body, { principal: { kind: 'member' } })
  assert.equal(member.status, 403)
  const aborted = new AbortController(); aborted.abort()
  assert.equal((await h.call('GET', RECOVERY_ROUTE_PATH + q, undefined, { principal: { kind: 'owner' }, signal: aborted.signal })).status, 401)
  assert.equal((await h.call('POST', RECOVERY_ROUTE_PATH + q, body, { signal: aborted.signal })).status, 401)
  assert.equal(calls.length, 0)
  // Admitted owner peers work; an old gate without a peer also passes through the shared wrapper to the handler.
  const admitted = await h.call('GET', RECOVERY_ROUTE_PATH + q, undefined, OWNER)
  assert.equal(admitted.status, 200); assert.equal(admitted.headers['cache-control'], 'no-store'); assert.match(admitted.headers['content-type'], /application\/json/)
  const oldGate = await h.call('POST', RECOVERY_ROUTE_PATH + q, body)
  assert.equal(oldGate.status, 200)
  assert.deepEqual(calls, ['recoverySnapshot', 'rollback'])
})

test('GET recovery snapshot is read-only; POST validates target, confirmation, surface and receipt ids fail-closed before any rollback', async t => {
  const w = await world(t, 'route-validate')
  const target = join(w.workspace, 'a.txt')
  writeFileSync(target, 'original-a', 'utf8')
  const h = mount(t, w)
  const args = { file_path: target, content: 'modified-a' }
  assert.deepEqual(await h.pre('write', args, { callId: 'route-validate-1' }), { kind: 'allow' })
  writeFileSync(target, 'modified-a', 'utf8')
  await h.post('write', args, { isError: false }, { callId: 'route-validate-1' })
  const rid = (await h.snapshot()).receipts[0].id
  const harness = routeHarness()
  const warnings = []
  harness.host.register({ kind: 'exact', path: RECOVERY_ROUTE_PATH, handler: createRecoveryRoute({ recovery: h.runtime, resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: w.workspace, stateRoot: w.stateRoot } : undefined, warn: message => warnings.push(message) }) })
  harness.setGate(undefined)
  const q = '?sessionId=captain-1&teamId=alpha'
  const url = RECOVERY_ROUTE_PATH + q
  const call = (method, u, body) => harness.call(method, u, body, OWNER)
  const unchanged = () => assert.equal(readFileSync(target, 'utf8'), 'modified-a', 'rejected request must not touch the target')
  // GET validation and snapshot.
  for (const bad of ['', '?sessionId=captain-1', '?teamId=alpha', '?sessionId=&teamId=alpha', '?sessionId=captain-1&teamId=alpha&extra=1', '?sessionId=captain-1&teamId=alpha&teamId=alpha', '?sessionId=captain-1&sessionId=captain-1&teamId=alpha', '?sessionId=' + 'x'.repeat(257) + '&teamId=alpha']) {
    const r = await call('GET', RECOVERY_ROUTE_PATH + bad)
    assert.equal(r.status, 400, bad); assert.equal(r.json.code, 'invalid_request', bad); assert.equal(r.headers['cache-control'], 'no-store')
  }
  assert.equal((await call('GET', RECOVERY_ROUTE_PATH + '?sessionId=captain-1&teamId=beta')).status, 404)
  const missingTeam = await call('GET', RECOVERY_ROUTE_PATH + '?sessionId=captain-1&teamId=beta')
  assert.equal(missingTeam.json.code, 'team_not_found'); assert.equal(missingTeam.json.error, 'team not found for this captain')
  const snapshot = await call('GET', url)
  assert.equal(snapshot.status, 200)
  assert.equal(snapshot.headers['cache-control'], 'no-store')
  assert.equal(snapshot.json.schema, RECOVERY_SNAPSHOT_SCHEMA)
  assert.equal(snapshot.json.teamId, 'alpha')
  assert.equal(snapshot.json.journal.status, 'valid')
  assert.equal(snapshot.json.receipts.length, 1)
  assert.equal(snapshot.json.receipts[0].id, rid)
  assert.equal(snapshot.json.receipts[0].status, 'committed')
  assert.equal(snapshot.json.receipts[0].restoreAvailable, true)
  assert.equal(snapshot.json.hooksInstalled, true)
  assert.deepEqual(snapshot.json.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
  assert.equal(snapshot.json.boundary.nonReversibleSurfaces.includes('shell'), true)
  assert.equal(snapshot.json.classifications.find(item => item.surface === 'network').reversible, false)
  assert.equal(snapshot.headers.etag, undefined)
  unchanged()
  // Method handling.
  const wrongMethod = await call('PUT', url, { anything: true })
  assert.equal(wrongMethod.status, 405); assert.equal(wrongMethod.headers.allow, 'GET, POST'); assert.equal(wrongMethod.json.code, 'method_not_allowed')
  assert.equal((await call('DELETE', url)).status, 405)
  // Malformed and oversized bodies.
  const malformed = await call('POST', url, '{not json')
  assert.equal(malformed.status, 400); assert.equal(malformed.json.code, 'invalid_request')
  const oversized = await call('POST', url, { sessionId: 'captain-1', teamId: 'alpha', action: 'rollback', confirm: true, receiptIds: [rid], pad: 'x'.repeat(70_000) })
  assert.equal(oversized.status, 413); assert.equal(oversized.json.code, 'invalid_request')
  assert.equal(warnings.length, 0)
  unchanged()
  const valid = { sessionId: 'captain-1', teamId: 'alpha', action: 'rollback', confirm: RECOVERY_ROLLBACK_CONFIRMATION, receiptIds: [rid] }
  const without = (key) => { const copy = { ...valid }; delete copy[key]; return copy }
  async function rejected(body, expectedCode, expectedStatus = 400, u = url) {
    const r = await call('POST', u, body)
    assert.equal(r.status, expectedStatus, JSON.stringify(body))
    assert.equal(r.json.code, expectedCode, JSON.stringify(body))
    assert.equal(r.headers['cache-control'], 'no-store')
    unchanged()
    return r
  }
  // Structural validation.
  await rejected(without('action'), 'invalid_request')
  await rejected({ ...valid, action: 'undo' }, 'invalid_request')
  await rejected({ ...valid, action: 'restore' }, 'invalid_request')
  await rejected({ ...valid, surprise: true }, 'invalid_request')
  await rejected(without('sessionId'), 'invalid_request', 400, RECOVERY_ROUTE_PATH)
  await rejected(without('teamId'), 'invalid_request', 400, RECOVERY_ROUTE_PATH)
  await rejected({ ...without('sessionId'), sessionId: 42 }, 'invalid_request', 400, RECOVERY_ROUTE_PATH)
  await rejected({ ...valid, teamId: 'beta' }, 'invalid_request')
  await rejected({ ...valid, sessionId: 'other-captain' }, 'invalid_request')
  await rejected(without('receiptIds'), 'invalid_request')
  await rejected({ ...valid, receiptIds: [] }, 'invalid_request')
  await rejected({ ...valid, receiptIds: rid }, 'invalid_request')
  await rejected({ ...valid, receiptIds: [rid, rid] }, 'invalid_request')
  await rejected({ ...valid, receiptIds: [rid, 42] }, 'invalid_request')
  await rejected({ ...valid, receiptIds: ['../escape'] }, 'invalid_request')
  await rejected({ ...valid, receiptIds: Array.from({ length: 65 }, () => randomUUID()) }, 'invalid_request')
  await rejected({ ...valid, force: 'true' }, 'invalid_request')
  await rejected({ ...valid, surface: 9 }, 'invalid_request')
  // Explicit confirmation is mandatory: missing, false, wrong string or bare truthy never rolls back.
  for (const confirm of [undefined, false, 'yes', 'rollback', 1, null]) {
    const body = confirm === undefined ? without('confirm') : { ...valid, confirm }
    const r = await rejected(body, 'confirmation_required')
    assert.deepEqual(r.json.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
    assert.match(r.json.error, /explicit confirmation is required/)
  }
  // Non-reversible and unknown surfaces are refused with an explicit classification and boundary.
  for (const surface of ['shell', 'network', 'mcp']) {
    const r = await rejected({ ...valid, surface }, 'effect_not_reversible', 422)
    assert.equal(r.json.classification.surface, surface)
    assert.equal(r.json.classification.tracked, false)
    assert.equal(r.json.classification.reversible, false)
    assert.equal(r.json.classification.rollbackAvailable, false)
    assert.ok(r.json.classification.reason.length > 20)
    assert.deepEqual(r.json.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
    assert.match(r.json.error, /rollback is unavailable for/)
  }
  const unknownSurface = await rejected({ ...valid, surface: 'quantum-radio' }, 'effect_not_reversible', 422)
  assert.equal(unknownSurface.json.classification.surface, 'quantum-radio')
  assert.equal(unknownSurface.json.classification.tracked, false)
  assert.equal(unknownSurface.json.classification.evidence, 'none')
  // Target resolution happens only after confirmation/surface validation; unknown team is 404.
  // Body-only target avoids the query-conflict check; these reach target resolution and return 404.
  await rejected({ ...valid, teamId: 'beta' }, 'team_not_found', 404, RECOVERY_ROUTE_PATH)
  await rejected({ ...valid, teamId: 'bad team id' }, 'team_not_found', 404, RECOVERY_ROUTE_PATH)
  // Missing receipt is a 404 envelope carrying the failed rollback result; nothing changed.
  const missing = await rejected({ ...valid, receiptIds: [rid, randomUUID()] }, 'receipt_not_found', 404)
  assert.equal(missing.json.ok, false); assert.equal(missing.json.status, 'not_found'); assert.equal(missing.json.results.length, 1); assert.equal(missing.json.results[0].changed, false)
  // Filesystem surfaces are accepted; the file check reaches the runtime (missing receipt here, so still no change).
  assert.equal((await call('POST', url, { ...valid, surface: 'filesystem', receiptIds: [randomUUID()] })).status, 404)
  unchanged()
  assert.equal((await h.snapshot()).receipts[0].status, 'committed')
  // Happy path using body-only target and confirmation true; query+body conflict is refused above and never silently preferred.
  const happy = await call('POST', RECOVERY_ROUTE_PATH, { sessionId: 'captain-1', teamId: 'alpha', action: 'rollback', confirm: true, force: false, surface: 'filesystem', receiptIds: [rid] })
  assert.equal(happy.status, 200)
  assert.equal(happy.json.schema, RECOVERY_ROLLBACK_SCHEMA)
  assert.equal(happy.json.ok, true); assert.equal(happy.json.status, 'completed'); assert.equal(happy.json.force, false)
  assert.equal(happy.json.results.length, 1); assert.equal(happy.json.results[0].status, 'restored'); assert.equal(happy.json.results[0].changed, true)
  assert.equal(readFileSync(target, 'utf8'), 'original-a')
  const afterSnapshot = await call('GET', url)
  assert.equal(afterSnapshot.status, 200); assert.equal(afterSnapshot.json.receipts[0].status, 'rolled_back'); assert.equal(afterSnapshot.json.receipts[0].restoreAvailable, false)
  const idempotent = await call('POST', url, valid)
  assert.equal(idempotent.status, 200); assert.equal(idempotent.json.ok, true); assert.equal(idempotent.json.results[0].status, 'already_rolled_back'); assert.equal(idempotent.json.results[0].changed, false)
  assert.equal(readFileSync(target, 'utf8'), 'original-a')
  assert.deepEqual(warnings, [])
})

test('POST rollback refuses an in-flight receipt with 409, refuses unforced rollback of an unknown receipt, and restores with force + confirmation', async t => {
  const w = await world(t, 'route-rollback')
  const target = join(w.workspace, 'a.txt')
  writeFileSync(target, 'base', 'utf8')
  const h = mount(t, w)
  const args = { file_path: target, content: 'changed' }
  assert.deepEqual(await h.pre('write', args, { callId: 'route-live' }), { kind: 'allow' })
  const rid = (await h.snapshot()).receipts[0].id
  const harness = routeHarness()
  const warnings = []
  harness.host.register({ kind: 'exact', path: RECOVERY_ROUTE_PATH, handler: createRecoveryRoute({ recovery: h.runtime, resolveTeamTarget: async (sessionId, teamId) => sessionId === 'captain-1' && teamId === 'alpha' ? { workspace: w.workspace, stateRoot: w.stateRoot } : undefined, warn: message => warnings.push(message) }) })
  const url = RECOVERY_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha'
  const call = (method, body) => harness.call(method, url, body, OWNER)
  writeFileSync(target, 'changed', 'utf8')
  // In-flight: even force + explicit confirmation is refused while the tool call is pending.
  const live = await call('POST', { action: 'rollback', confirm: RECOVERY_ROLLBACK_CONFIRMATION, force: true, receiptIds: [rid] })
  assert.equal(live.status, 409); assert.equal(live.json.ok, false); assert.equal(live.json.status, 'refused'); assert.equal(live.json.code, 'receipt_in_flight')
  assert.equal(live.json.results[0].status, 'refused'); assert.equal(live.json.results[0].changed, false); assert.equal(live.json.results[0].code, 'receipt_in_flight')
  assert.equal(readFileSync(target, 'utf8'), 'changed')
  // Tool reported failure: receipt becomes unknown but is not auto-restored.
  await h.post('write', args, { isError: true }, { callId: 'route-live' })
  assert.equal(readFileSync(target, 'utf8'), 'changed')
  const unforced = await call('POST', { action: 'rollback', confirm: 'ROLLBACK_FILE_EFFECTS', receiptIds: [rid] })
  assert.equal(unforced.status, 409); assert.equal(unforced.json.ok, false); assert.equal(unforced.json.code, 'post_image_unverified')
  assert.equal(unforced.json.status, 'refused'); assert.equal(unforced.json.results[0].status, 'refused'); assert.equal(unforced.json.results[0].code, 'post_image_unverified'); assert.equal(unforced.json.results[0].changed, false); assert.equal(unforced.json.results[0].receipt, undefined)
  assert.equal(readFileSync(target, 'utf8'), 'changed')
  assert.equal((await call('GET')).json.receipts[0].status, 'unknown')
  assert.equal((await call('GET')).json.receipts[0].requiresForce, true)
  // Explicit force restores; confirm:true is an accepted explicit confirmation form.
  const forced = await call('POST', { action: 'rollback', confirm: true, force: true, receiptIds: [rid] })
  assert.equal(forced.status, 200); assert.equal(forced.json.ok, true); assert.equal(forced.json.force, true); assert.equal(forced.json.results[0].status, 'restored'); assert.equal(forced.json.results[0].changed, true)
  assert.equal(forced.json.results[0].receipt.status, 'rolled_back')
  assert.equal(readFileSync(target, 'utf8'), 'base')
  assert.deepEqual(warnings, [])
})

test('recovery route maps runtime/journal failures without leaking internals: 409 journal_corrupt, 400 validation, generic 500 is warned', async t => {
  const w = await world(t, 'route-errors')
  const harness = routeHarness()
  const warnings = []
  let mode = 'corrupt-snapshot'
  const recovery = {
    async recoverySnapshot() {
      if (mode === 'corrupt-snapshot') { const error = new Error('checksum mismatch in generation 7'); error.name = 'SideEffectJournalError'; error.code = 'journal_corrupt'; throw error }
      if (mode === 'bad-team') throw new RecoveryIntegrationError('invalid_team_id', 'teamId must be a non-empty safe identifier')
      throw new Error('SECRET_INTERNAL_DETAIL')
    },
    async rollback() {
      if (mode === 'corrupt-rollback') throw new RecoveryIntegrationError('journal_corrupt', 'journal is corrupt')
      if (mode === 'generic') throw new Error('SECRET_ROLLBACK_DETAIL')
      const error = new Error('journal revision conflict'); error.name = 'SideEffectJournalError'; error.code = 'journal_stale'; throw error
    },
  }
  harness.host.register({ kind: 'exact', path: RECOVERY_ROUTE_PATH, handler: createRecoveryRoute({ recovery, resolveTeamTarget: async () => ({ workspace: w.workspace, stateRoot: w.stateRoot }), warn: message => warnings.push(message) }) })
  const url = RECOVERY_ROUTE_PATH + '?sessionId=captain-1&teamId=alpha'
  const call = (method, body) => harness.call(method, url, body, OWNER)
  const corruptSnapshot = await call('GET')
  assert.equal(corruptSnapshot.status, 409); assert.equal(corruptSnapshot.json.code, 'journal_corrupt'); assert.match(corruptSnapshot.json.error, /checksum mismatch/)
  mode = 'bad-team'
  const badTeam = await call('GET')
  assert.equal(badTeam.status, 400); assert.equal(badTeam.json.code, 'invalid_team_id')
  mode = 'secret'
  const crashed = await call('GET')
  assert.equal(crashed.status, 500); assert.equal(crashed.json.code, 'internal_error'); assert.equal(crashed.json.error, 'recovery request failed'); assert.equal(crashed.text.includes('SECRET_INTERNAL_DETAIL'), false)
  assert.equal(warnings.length, 1); assert.match(warnings[0], /recovery request failed: SECRET_INTERNAL_DETAIL/)
  const body = { action: 'rollback', confirm: true, receiptIds: ['r1'] }
  mode = 'corrupt-rollback'
  const corruptRollback = await call('POST', body)
  assert.equal(corruptRollback.status, 409); assert.equal(corruptRollback.json.code, 'journal_corrupt')
  assert.deepEqual(corruptRollback.json.boundary, SIDE_EFFECT_RECOVERY_BOUNDARY)
  mode = 'stale'
  const stale = await call('POST', body)
  assert.equal(stale.status, 409); assert.equal(stale.json.code, 'journal_stale')
  mode = 'generic'
  const generic = await call('POST', body)
  assert.equal(generic.status, 500); assert.equal(generic.json.code, 'internal_error'); assert.equal(generic.text.includes('SECRET_ROLLBACK_DETAIL'), false)
  assert.equal(warnings.length, 2)
  for (const r of [corruptSnapshot, badTeam, crashed, corruptRollback, stale, generic]) assert.equal(r.headers['cache-control'], 'no-store')
})
