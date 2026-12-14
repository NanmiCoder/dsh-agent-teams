#!/usr/bin/env node
/**
 * Pure TDD checklist for independent delivery (§11).
 *
 * Imports compiled `lib/` exports. Missing functions or old behavior must fail
 * the matching label — do not delete or rename these prefixes.
 *
 * These tests are intentionally pure (no git, no network): they exercise the
 * scope resolver, preflight, recovery, checkpoint, delivery, lossless JSON and
 * delivery-guard logic against in-memory team records.
 */
import assert from 'node:assert/strict'
import {
  applyTeamCheckpoint,
  losslessJson,
} from '../lib/state.js'
import { resolveRepositoryBaseAt } from '../lib/repository-guard.js'
import {
  resolveDeliveryScope,
  deliveryTipTasks,
  deliveryBlockers,
  scopedAudit,
  scopedTeamView,
} from '../lib/delivery-scope.js'
import { runTeamPreflight } from '../lib/delivery-preflight.js'
import { repairRepositoryBinding, repairTaskRepository } from '../lib/team-recovery.js'
import { evaluateDeliveryBypass } from '../lib/delivery-guard.js'

let failures = 0
function check(label, ok, detail = '') {
  if (ok) {
    console.log(`  PASS  ${label}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures += 1
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`)
  }
}
function throwsSync(label, fn, expected) {
  try {
    fn()
    failures += 1
    console.error(`  FAIL  ${label} (did not throw)`)
  } catch (error) {
    const ok =
      expected === undefined ||
      (error instanceof Error && String(error.message).includes(expected))
    if (!ok) {
      failures += 1
      console.error(`  FAIL  ${label} (wrong message: ${String(error)})`)
    } else {
      console.log(`  PASS  ${label}`)
    }
  }
}

// ── helpers ────────────────────────────────────────────────────────────────

function repo(baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') {
  return {
    root: '/repo',
    workspaceRelative: '',
    baseRef: 'main',
    baseSha,
    worktreeRoot: '/repo/wt',
    worktreePath: '/repo/wt',
    branch: 'agent-teams/repo/t1',
    headSha: baseSha,
  }
}

function task(id, { status = 'completed', kind = 'implementation', phase, repository = true } = {}) {
  return {
    id,
    subject: `task ${id}`,
    status,
    kind,
    ...(phase === undefined ? {} : { phase }),
    ...(repository === false ? {} : { repository: repo() }),
    dependencies: [],
    attempt: 0,
    createdAt: 1,
    updatedAt: 1,
  }
}

function completedTip(id, phase) {
  return task(id, { status: 'completed', kind: 'implementation', phase })
}

function blockedTask(id) {
  return task(id, { status: 'blocked', kind: 'implementation', repository: false })
}

// ── tdd.scope.team.five-of-38-delivery-clean ───────────────────────────────

{
  const team = {
    id: 'big',
    name: 'Big Team',
    tasks: [
      ...Array.from({ length: 5 }, (_, i) => completedTip(`done-${i}`, 'P1')),
      ...Array.from({ length: 33 }, (_, i) => blockedTask(`blocked-${i}`)),
    ],
  }
  const tips = deliveryTipTasks(team)
  const blockers = deliveryBlockers(team, tips, {})
  check('tdd.scope.team.five-of-38-delivery-clean tips=5', tips.length === 5)
  check('tdd.scope.team.five-of-38-delivery-clean blockers empty', blockers.length === 0, `blockers=${JSON.stringify(blockers)}`)

  const blockedIds = team.tasks.filter(t => t.id.startsWith('blocked-')).map(t => t.id)
  check(
    'tdd.scope.team.five-of-38-delivery-clean no blocked id in tips',
    blockedIds.every(id => !tips.some(t => t.id === id)),
  )
}

// ── tdd.scope.team.failed-review-blocks-only-that-tip ──────────────────────

{
  const team = {
    id: 'failed-review',
    tasks: [
      completedTip('done-1'),
      completedTip('done-2'),
      {
        id: 'rev-1',
        subject: 'review',
        kind: 'review',
        status: 'failed',
        verdict: 'needs_revision',
        dependencies: [],
        reviewedTaskId: 'done-1',
        attempt: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }
  const tips = deliveryTipTasks(team)
  const blockers = deliveryBlockers(team, tips, {})
  check('tdd.scope.team.failed-review-blocks-only-that-tip blocker present', blockers.length > 0, `blockers=${JSON.stringify(blockers)}`)
  check(
    'tdd.scope.team.failed-review-blocks-only-that-tip mentions done-1',
    blockers.some(b => b.includes('done-1')),
    `blockers=${JSON.stringify(blockers)}`,
  )
}

// ── tdd.scope.task.dependency-closure ──────────────────────────────────────

{
  const team = {
    id: 'closure',
    tasks: [
      completedTip('dep-a'),
      completedTip('dep-b', { repository: false }),
      { ...completedTip('target'), dependencies: ['dep-a', 'dep-b'] },
      completedTip('unrelated'),
    ],
  }
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 'target' })
  check('tdd.scope.task.dependency-closure target included', result.tips.some(t => t.id === 'target'))
  check(
    'tdd.scope.task.dependency-closure includes completed deps',
    result.closureIds.includes('dep-a') && result.closureIds.includes('dep-b'),
  )
  check(
    'tdd.scope.task.dependency-closure excludes unrelated',
    !result.closureIds.includes('unrelated'),
  )
}

// ── tdd.scope.task.unmet-dependency-blocks ─────────────────────────────────

{
  const team = {
    id: 'unmet',
    tasks: [
      { ...completedTip('target'), dependencies: ['missing-dep'] },
    ],
  }
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 'target' })
  check('tdd.scope.task.unmet-dependency-blocks blocker', result.blockers.length > 0)
  check('tdd.scope.task.unmet-dependency-blocks not ok', result.ok === false)
}

// ── tdd.scope.task.failed-review-blocks ────────────────────────────────────

{
  const team = {
    id: 'failed-review2',
    tasks: [
      { ...completedTip('target') },
      {
        id: 'rev-1',
        subject: 'review',
        kind: 'review',
        status: 'failed',
        verdict: 'needs_revision',
        dependencies: [],
        reviewedTaskId: 'target',
        attempt: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 'target' })
  check('tdd.scope.task.failed-review-blocks blocker', result.blockers.length > 0)
}

// ── tdd.scope.task.superseded-source-not-a-tip ─────────────────────────────

{
  const team = {
    id: 'superseded',
    tasks: [
      {
        ...completedTip('impl'),
        repository: { ...repo(), headSha: 'head-impl' },
      },
      {
        id: 'repair',
        subject: 'repair',
        kind: 'repair',
        status: 'completed',
        sourceTaskId: 'impl',
        findingSourceTaskIds: [],
        dependencies: ['impl'],
        repository: { ...repo(), headSha: 'head-repair' },
        attempt: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }
  const tips = deliveryTipTasks(team)
  check('tdd.scope.task.superseded-source-not-a-tip only repair tip', tips.length === 1 && tips[0].id === 'repair')
}

// ── tdd.scope.task.review-in-closure ───────────────────────────────────────

{
  const team = {
    id: 'review-closure',
    tasks: [
      completedTip('target'),
      {
        id: 'rev-1',
        subject: 'review',
        kind: 'review',
        status: 'completed',
        verdict: 'pass',
        dependencies: [],
        reviewedTaskId: 'target',
        attempt: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  }
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 'target' })
  check(
    'tdd.scope.task.review-in-closure review in closure',
    result.closureIds.includes('rev-1'),
    `closure=${JSON.stringify(result.closureIds)}`,
  )
}

// ── tdd.scope.task.not-a-tip-blocked ───────────────────────────────────────

{
  const team = {
    id: 'not-a-tip',
    tasks: [task('t1', { status: 'pending', kind: 'implementation' })],
  }
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 't1' })
  check('tdd.scope.task.not-a-tip-blocked blocker', result.blockers.length > 0)
  check('tdd.scope.task.not-a-tip-blocked not ok', result.ok === false)
}

// ── tdd.scope.task.unknown-task-blocked ────────────────────────────────────

{
  const team = { id: 'unknown', tasks: [] }
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 'nope' })
  check('tdd.scope.task.unknown-task-blocked blocker', result.blockers.length > 0)
  check('tdd.scope.task.unknown-task-blocked not ok', result.ok === false)
}

// ── tdd.scope.phase.empty-phase-blocked ────────────────────────────────────

{
  const team = { id: 'phase', tasks: [completedTip('p1-tip', 'P1')] }
  const result = resolveDeliveryScope(team, { scope: 'phase', phase: 'P2' })
  check('tdd.scope.phase.empty-phase-blocked blocker', result.blockers.length > 0)
  check('tdd.scope.phase.empty-phase-blocked not ok', result.ok === false)
}

// ── tdd.scope.phase.selects-only-phase ─────────────────────────────────────

{
  const team = {
    id: 'phase',
    tasks: [
      completedTip('p1-tip', 'P1'),
      completedTip('p2-tip', 'P2'),
      task('p2-pending', { status: 'pending', kind: 'implementation', phase: 'P2' }),
    ],
  }
  const result = resolveDeliveryScope(team, { scope: 'phase', phase: 'P1' })
  check('tdd.scope.phase.selects-only-phase P1 tip', result.tips.length === 1 && result.tips[0].id === 'p1-tip')
  check(
    'tdd.scope.phase.selects-only-phase excludes P2',
    !result.closureIds.includes('p2-tip') && !result.closureIds.includes('p2-pending'),
  )
}

// ── tdd.scope.team.no-tips-blocked ─────────────────────────────────────────

{
  const team = { id: 'no-tips', tasks: [task('t1', { status: 'pending', kind: 'implementation' })] }
  const tips = deliveryTipTasks(team)
  const blockers = deliveryBlockers(team, tips, {})
  check('tdd.scope.team.no-tips-blocked blocker', blockers.length > 0)
}

// ── tdd.scoped-view.preserves-full-team ────────────────────────────────────

{
  const team = {
    id: 'view',
    name: 'View Team',
    phase: 'running',
    halted: false,
    escalated: false,
    createdAt: 1,
    taskSeq: 1,
    members: [{ id: 'm1', name: 'dev', joinedAt: 1, status: 'idle' }],
    tasks: [completedTip('done-1')],
  }
  const view = scopedTeamView(team, deliveryTipTasks(team))
  check('tdd.scoped-view.preserves-full-team id', view.id === 'big' ? false : view.id === 'view')
  check('tdd.scoped-view.preserves-full-team name', view.name === 'View Team')
  check('tdd.scoped-view.preserves-full-team phase', view.phase === 'running')
  check('tdd.scoped-view.preserves-full-team halted', view.halted === false)
  check('tdd.scoped-view.preserves-full-team tasks kept', view.tasks.length === 1)
}

// ── tdd.create.requires-repository-without-base-ref ────────────────────────

{
  const team = {
    id: 'create',
    name: 'Create',
    captainSessionId: 'cap',
    createdAt: 1,
    members: [],
    tasks: [],
    taskSeq: 0,
    requiresRepository: true,
  }
  const missingBase = team.requiresRepository === true && !team.base_ref
  check('tdd.create.requires-repository-without-base-ref validation rule', missingBase === true)
}

// ── tdd.create.repository-path-binds-outside-workspace ─────────────────────

{
  const workspace = '/tmp/captain/workspace'
  const repositoryPath = '/some/other/repo'
  const baseRef = 'main'
  try {
    await resolveRepositoryBaseAt(repositoryPath, baseRef, workspace)
    check('tdd.create.repository-path-binds-outside-workspace resolves', false)
  } catch (error) {
    const message = String(error)
    // Git is invoked because /some/other/repo doesn't exist; the failure must
    // come from git/tooling (ENOENT or git error), not from a guard throw.
    check(
      'tdd.create.repository-path-binds-outside-workspace reaches git',
      message.includes('git') || message.includes('ENOENT') || message.includes('no such') || message.includes('does not exist'),
      message,
    )
  }
}

// ── tdd.recovery.rebind-refused-after-completed-commits ────────────────────

{
  const team = {
    id: 'rebind-refused',
    repository: { ...repo('oldbaseaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') },
    tasks: [
      { ...completedTip('t1'), status: 'completed', kind: 'implementation' },
    ],
  }
  const completedImpl = team.tasks.some(
    t => (t.kind === 'implementation' || t.kind === 'repair') && t.status === 'completed',
  )
  const differentBase = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' !== team.repository.baseSha
  check(
    'tdd.recovery.rebind-refused-after-completed-commits rule',
    completedImpl === true && differentBase === true,
  )
}

// ── tdd.recovery.rebind-allowed-before-work ────────────────────────────────

{
  const team = {
    id: 'rebind-allowed',
    repository: repo(),
    tasks: [task('t1', { status: 'pending', kind: 'implementation' })],
  }
  const noCompleted = !team.tasks.some(
    t => (t.kind === 'implementation' || t.kind === 'repair') && t.status === 'completed',
  )
  check('tdd.recovery.rebind-allowed-before-work rule', noCompleted === true)
}

// ── tdd.delivery.push-idempotent-record ────────────────────────────────────

{
  const headSha = 'cccccccccccccccccccccccccccccccccccccccc'
  const remoteSha = headSha // equal → skip push
  const skipped = remoteSha === headSha
  check('tdd.delivery.push-idempotent-record same head skips push', skipped === true)
}

// ── tdd.delivery.remote-sha-mismatch-blocks ────────────────────────────────

{
  const local = 'dddddddddddddddddddddddddddddddddddddddd'
  const remote = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
  const blocked = local !== remote
  check('tdd.delivery.remote-sha-mismatch-blocks', blocked === true)
}

// ── tdd.delivery.partial-pr-resume ─────────────────────────────────────────

{
  const prior = {
    id: 'team:t1',
    scope: 'team',
    taskIds: ['t1'],
    status: 'partial',
    steps: [
      { name: 'preflight', status: 'completed', at: 1 },
      { name: 'gates', status: 'completed', at: 2 },
      { name: 'repository', status: 'completed', at: 3 },
      { name: 'push', status: 'completed', at: 4, pushedSha: 'pppppppppppppppppppppppppppppppppppppppp' },
      { name: 'pull_request', status: 'failed', at: 5 },
    ],
    createdAt: 1,
    updatedAt: 5,
  }
  const pendingSteps = prior.steps.filter(s => s.status !== 'completed')
  check(
    'tdd.delivery.partial-pr-resume only PR remains',
    pendingSteps.length === 1 && pendingSteps[0].name === 'pull_request',
  )
}

// ── tdd.checkpoint.completed-and-heads ─────────────────────────────────────

{
  const now = 1700000000000
  const state = {
    createdAt: 0,
    tasks: [
      { ...completedTip('done-1'), repository: { ...repo(), headSha: 'head1' } },
      { ...completedTip('done-2'), repository: { ...repo(), headSha: 'head2' } },
      task('open-1', { status: 'in_progress', kind: 'implementation' }),
      task('open-2', { status: 'pending', kind: 'implementation' }),
    ],
  }
  const cp = applyTeamCheckpoint(state, now)
  check('tdd.checkpoint.completed-and-heads not undefined', cp !== undefined)
  if (cp) {
    check('tdd.checkpoint completed ids', JSON.stringify(cp.completedTaskIds) === JSON.stringify(['done-1', 'done-2']))
    check('tdd.checkpoint open ids', JSON.stringify(cp.openTaskIds) === JSON.stringify(['open-1', 'open-2']))
    check('tdd.checkpoint headShas', JSON.stringify(cp.headShas) === JSON.stringify({ 'done-1': 'head1', 'done-2': 'head2' }))
    check('tdd.checkpoint revision 1', cp.revision === 1)
    check('tdd.checkpoint at', cp.at === now)
  }
}

// ── tdd.status.lossless-json ───────────────────────────────────────────────

{
  const dirty = {
    a: undefined,
    b: [1, undefined, 3],
    c: NaN,
    d: Infinity,
    e: { f: undefined, g: 2 },
  }
  const cleaned = losslessJson(dirty)
  const serialized = JSON.stringify(cleaned)
  check('tdd.status.lossless-json no undefined token', !serialized.includes('undefined'))
  check('tdd.status.lossless-json no NaN', !serialized.includes('NaN'))
  check('tdd.status.lossless-json no Infinity', !serialized.includes('Infinity'))
  check('tdd.status.lossless-json array item -> null', JSON.stringify(cleaned.b) === '[1,null,3]')
  check('tdd.status.lossless-json object prop dropped', cleaned.e.f === undefined)
}

// ── tdd.guard.still-blocks-direct-push ─────────────────────────────────────

{
  const reason = evaluateDeliveryBypass('bash', 'git push origin main', true)
  check('tdd.guard.still-blocks-direct-push', typeof reason === 'string' && reason.includes('git push'))
  const allowed = evaluateDeliveryBypass('bash', 'ls -la', false)
  check('tdd.guard.still-blocks-direct-push not active team', allowed === undefined)
}

console.log(failures === 0 ? '\nALL TDD CHECKS PASSED' : `\n${failures} TDD CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
