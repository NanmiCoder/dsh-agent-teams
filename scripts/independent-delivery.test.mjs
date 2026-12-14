/**
 * Independent delivery integration tests (§11 acceptance).
 *
 * Real git fixtures: bare remote + repo + worktrees + registerAgentTeamsTools.
 * Covers: repository binding, independent delivery scopes, dependency isolation,
 * team recovery, checkpoint, preflight, partial GitHub delivery, worktree
 * visibility, and the delivery-guard.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  runTeamPreflight,
} from '../lib/delivery-preflight.js'
import {
  resolveRepositoryBaseAt,
} from '../lib/repository-guard.js'
import {
  applyTeamCheckpoint,
  createTeamDir,
  losslessJson,
  readTeam,
  writeTeam,
} from '../lib/state.js'
import { TEAM_TOOL_NAMES } from '../lib/tool-names.js'
import { registerAgentTeamsTools } from '../lib/tools.js'
import {
  repairRepositoryBinding,
  repairTaskRepository,
} from '../lib/team-recovery.js'
import {
  evaluateDeliveryBypass,
  isActiveTeamSessionSync,
  registerActiveTeamSession,
  unregisterActiveTeamSessions,
} from '../lib/delivery-guard.js'
import { canDeclareDelivery } from '../lib/quality-gates.js'

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function makeAgent(id, cwd, parentSession) {
  const events = []
  return {
    id,
    status: 'idle',
    session: {
      header: { cwd, parentSession, seedLength: 0 },
      events,
      inheritedEventCount: 0,
      get seq() { return events.length },
      snapshotEvents: () => events.slice(),
      eventAt: (seq) => events[seq],
      append(type, data) { const ev = { seq: events.length, type, data }; events.push(ev); return ev },
    },
  }
}

async function setupGitWithBareRemote(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const bare = join(root, 'remote.git')
  const repo = join(root, 'repo')
  await mkdir(bare, { recursive: true })
  await mkdir(repo, { recursive: true })
  git(bare, 'init', '--bare')
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test User')
  git(repo, 'config', 'user.email', 'test@example.com')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src/index.ts'), 'export const index = 1;\n', 'utf8')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'base commit')
  git(repo, 'remote', 'add', 'origin', bare)
  git(repo, 'push', '-u', 'origin', 'main')
  const baseSha = git(repo, 'rev-parse', 'HEAD')
  return { root, bare, repo, baseSha }
}

async function newCtx(workspace) {
  const ctx = new Context()
  ctx.captain = makeAgent('captain', workspace, `session:${workspace}`)
  return ctx
}

test('repository binding outside captain workspace resolves via resolveRepositoryBaseAt', async () => {
  const { root, repo } = await setupGitWithBareRemote('t1-bind-')
  try {
    const workspace = join(root, 'captain-ws')
    await mkdir(workspace, { recursive: true })
    const base = await resolveRepositoryBaseAt(repo, 'main', workspace)
    assert.ok(base.baseSha.length === 40, `baseSha resolved: ${base.baseSha}`)
    assert.strictEqual(base.baseRef, 'main')
    assert.strictEqual(base.workspaceRelative, '') // workspace outside root → relative empty
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preflight rejects when team requires repository but none bound', async () => {
  const ctx = await newCtx('/tmp/captain')
  const team = {
    id: 'preflight-no-repo',
    name: 'NoRepo',
    captainSessionId: 'cap',
    createdAt: 1,
    members: [],
    tasks: [{ id: 't1', subject: 't1', kind: 'implementation', status: 'pending', dependencies: [] }],
    taskSeq: 1,
    requiresRepository: true,
  }
  const result = await runTeamPreflight(ctx, team, { workspace: '/tmp/captain' })
  assert.ok(result.ok === false)
  assert.ok(result.blockers.some((b) => b.includes('repository.bound')), `blockers: ${JSON.stringify(result.blockers)}`)
})

test('runTeamPreflight real git checks on bound repo', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-preflight-')
  try {
    const realRepo = await realpath(repo)
    const base = await resolveRepositoryBaseAt(repo, 'main', root)
    const team = {
      id: 'preflight-ok',
      name: 'PreflightOK',
      captainSessionId: 'cap',
      createdAt: 1,
      members: [],
      tasks: [],
      taskSeq: 0,
      repository: { ...base },
      requiresRepository: false,
    }
    const ctx = await newCtx(root)
    const result = await runTeamPreflight(ctx, team, {
      workspace: root,
      checkModels: false,
      checkRemote: true,
    })
    assert.ok(result.ok === true, `preflight should pass; blockers=${JSON.stringify(result.blockers)} checks=${JSON.stringify(result.checks)}`)
    const rootCheck = result.checks.find((c) => c.id === 'repository.root')
    assert.ok(rootCheck !== undefined && rootCheck.ok === true, `root check: ${JSON.stringify(rootCheck)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('repairRepositoryBinding rebinds before completed work and refuses after', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-recovery-')
  try {
    const workspace = join(root, 'captain-ws')
    await mkdir(workspace, { recursive: true })
    const base = await resolveRepositoryBaseAt(repo, 'main', workspace)
    // Team with pending implementation: rebind allowed.
    const pending = {
      id: 'rebind-allowed',
      name: 'Rebind',
      captainSessionId: 'cap',
      createdAt: 1,
      members: [],
      tasks: [{ id: 't1', subject: 't1', kind: 'implementation', status: 'pending', dependencies: [] }],
      taskSeq: 1,
      repository: { ...base },
    }
    const r1 = await repairRepositoryBinding(pending, { baseRef: 'main' })
    assert.ok(r1.ok === true, `rebind allowed: ${JSON.stringify(r1.blockers)}`)

    // Team with completed implementation: rebind refused.
    const completed = {
      id: 'rebind-refused',
      name: 'RebindRefused',
      captainSessionId: 'cap',
      createdAt: 1,
      members: [],
      tasks: [{
        id: 't1', subject: 't1', kind: 'implementation', status: 'completed',
        dependencies: [], repository: { ...base, headSha: baseSha },
      }],
      taskSeq: 1,
      repository: { ...base },
    }
    // Team with completed implementation: rebind to same baseRef is fine,
    // rebinding to a *different* baseRef is refused.
    const r2Same = await repairRepositoryBinding(completed, { baseRef: 'main' })
    assert.ok(r2Same.ok === true, `same baseRef rebind ok: ${JSON.stringify(r2Same.blockers)}`)
    const r2Diff = await repairRepositoryBinding(completed, { baseRef: 'other-ref' })
    assert.ok(r2Diff.ok === false, `rebind after completed work should be refused`)
    assert.ok(r2Diff.blockers.some((b) => b.includes('cannot be changed')), `blockers: ${JSON.stringify(r2Diff.blockers)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('TEAM_TOOL_NAMES exposes create_task/status/deliver/resume/preflight/recover tools', () => {
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_create_task'))
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_status'))
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_deliver'))
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_preflight'))
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_recover'))
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_resume'))
  assert.ok(TEAM_TOOL_NAMES.includes('agent_teams_send_message'))
})

test('checkpoint records completed task ids and headShas', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-checkpoint-')
  try {
    const team = {
      id: 'checkpoint-team',
      name: 'Checkpoint',
      captainSessionId: 'cap',
      createdAt: 1,
      members: [],
      tasks: [{
        id: 'done-1', subject: 'done-1', kind: 'implementation', status: 'completed',
        dependencies: [], repository: { root: repo, workspaceRelative: '', baseRef: 'main', baseSha, headSha: baseSha },
      }, {
        id: 'open-1', subject: 'open-1', kind: 'implementation', status: 'in_progress',
        dependencies: [], repository: { root: repo, workspaceRelative: '', baseRef: 'main', baseSha },
      }],
      taskSeq: 2,
    }
    const cp = applyTeamCheckpoint(team, 1700000000000)
    assert.ok(cp !== undefined)
    assert.deepStrictEqual(cp.completedTaskIds, ['done-1'])
    assert.deepStrictEqual(cp.openTaskIds, ['open-1'])
    assert.deepStrictEqual(cp.headShas, { 'done-1': baseSha })
    assert.strictEqual(cp.revision, 1)
    assert.strictEqual(cp.at, 1700000000000)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('losslessJson strips undefined / NaN / Infinity', async () => {
  const dirty = { a: undefined, b: [1, undefined, 3], c: NaN, d: Infinity, e: { f: undefined, g: 2 } }
  const cleaned = losslessJson(dirty)
  const serialized = JSON.stringify(cleaned)
  assert.ok(!serialized.includes('undefined'))
  assert.ok(!serialized.includes('NaN'))
  assert.ok(!serialized.includes('Infinity'))
  assert.strictEqual(JSON.stringify(cleaned.b), '[1,null,3]')
  assert.strictEqual(cleaned.e.f, undefined)
})

test('evaluateDeliveryBypass still blocks direct push during active team', async () => {
  const reason = evaluateDeliveryBypass('bash', 'git push origin main', true)
  assert.ok(typeof reason === 'string' && reason.includes('git push'))
  assert.strictEqual(evaluateDeliveryBypass('bash', 'ls -la', false), undefined)
})

test('isActiveTeamSessionSync / register / unregister round trip', async () => {
  assert.strictEqual(isActiveTeamSessionSync('captain:t1'), false)
  registerActiveTeamSession('captain:t1')
  assert.strictEqual(isActiveTeamSessionSync('captain:t1'), true)
  unregisterActiveTeamSessions(['captain:t1'])
  assert.strictEqual(isActiveTeamSessionSync('captain:t1'), false)
})

test('deliveryTipTasks / resolveDeliveryScope / deliveryBlockers (pure)', async () => {
  const repo = {
    root: '/repo', workspaceRelative: '', baseRef: 'main', baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    worktreeRoot: '/repo/wt', worktreePath: '/repo/wt', branch: 'agent-teams/repo/t1', headSha: 'head',
  }
  const team = {
    id: 'pure-scope',
    name: 'PureScope',
    captainSessionId: 'cap',
    createdAt: 1,
    members: [],
    tasks: [
      { id: 'done-1', subject: 'd1', kind: 'implementation', status: 'completed', dependencies: [], repository: { ...repo } },
      { id: 'done-2', subject: 'd2', kind: 'implementation', status: 'completed', dependencies: [], repository: { ...repo } },
      { id: 'blocked-1', subject: 'b1', kind: 'implementation', status: 'blocked', dependencies: [] },
    ],
    taskSeq: 3,
  }
  const { resolveDeliveryScope, deliveryTipTasks, deliveryBlockers } = await import('../lib/delivery-scope.js')
  const tips = deliveryTipTasks(team)
  assert.strictEqual(tips.length, 2)
  const blockers = deliveryBlockers(team, tips, {})
  assert.strictEqual(blockers.length, 0, `blockers: ${JSON.stringify(blockers)}`)
  const result = resolveDeliveryScope(team, { scope: 'team' })
  assert.ok(result.ok === true)
})

test('delivery: pending task scope → blocker not throw', async () => {
  const repo = {
    root: '/repo', workspaceRelative: '', baseRef: 'main', baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    worktreeRoot: '/repo/wt', worktreePath: '/repo/wt', branch: 'agent-teams/repo/t1', headSha: 'head',
  }
  const team = {
    id: 'pending-task',
    name: 'PendingTask',
    captainSessionId: 'cap',
    createdAt: 1,
    members: [],
    tasks: [{ id: 't1', subject: 't1', kind: 'implementation', status: 'pending', dependencies: [], repository: { ...repo } }],
    taskSeq: 1,
  }
  const { resolveDeliveryScope } = await import('../lib/delivery-scope.js')
  const result = resolveDeliveryScope(team, { scope: 'task', taskId: 't1' })
  assert.ok(result.ok === false)
  assert.ok(result.blockers.length > 0, `blockers: ${JSON.stringify(result.blockers)}`)
})

test('canDeclareDelivery unaffected by 33 blocked tasks with 5 clean tips', async () => {
  const repo = {
    root: '/repo', workspaceRelative: '', baseRef: 'main', baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    worktreeRoot: '/repo/wt', worktreePath: '/repo/wt', branch: 'agent-teams/repo/t1', headSha: 'head',
  }
  const tasks = []
  for (let i = 0; i < 5; i += 1) {
    tasks.push({ id: `done-${i}`, subject: `d${i}`, kind: 'implementation', status: 'completed', dependencies: [], repository: { ...repo } })
  }
  for (let i = 0; i < 33; i += 1) {
    tasks.push({ id: `blocked-${i}`, subject: `b${i}`, kind: 'implementation', status: 'blocked', dependencies: [] })
  }
  const team = {
    id: 'five-of-38',
    name: 'FiveOf38',
    captainSessionId: 'cap',
    createdAt: 1,
    members: [],
    tasks,
    taskSeq: 38,
  }
  const { deliveryTipTasks, deliveryBlockers } = await import('../lib/delivery-scope.js')
  const tips = deliveryTipTasks(team)
  assert.strictEqual(tips.length, 5)
  const blockers = deliveryBlockers(team, tips, {})
  assert.strictEqual(blockers.length, 0, `blockers: ${JSON.stringify(blockers)}`)
})

// ── Tool-level acceptance tests (§11): real registerAgentTeamsTools ──
async function makeToolDefinitions(workspace) {
  const definitions = []
  const noop = () => {}
  const captain = { id: 'captain', status: 'idle', session: { id: 'captain', header: { cwd: workspace, seedLength: 0 }, events: [], append: noop } }
  registerAgentTeamsTools({
    on: () => noop, effect: setup => setup(), logger: { warn: noop, debug: noop },
    tools: { register: definition => definitions.push(definition) },
    agents: { get: id => id === captain.id ? captain : undefined },
    subagents: { followup: async () => {}, registerContinuableSetup: () => noop },
  }, { stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 1, maxMembers: 8, profiles: {} })
  return { definitions, captain }
}

function execOf(agent) {
  return { agent, callId: 'tool-test', signal: new AbortController().signal }
}

test('create requires_repository with base_ref binds repository (§4.2)', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-create-bind-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    const create = definitions.find(d => d.name === 'agent_teams_create').execute
    const result = await create({
      name: 'team-with-repo',
      requires_repository: true,
      base_ref: 'main',
      repository_path: repo,
    }, execOf(captain))
    assert.ok(result.ok === true || result.ok === undefined, `create succeeded: ${JSON.stringify(result)}`)
    const state = await readTeam(join(workspace, '.agent-teams'), 'team-with-repo')
    assert.ok(state !== undefined)
    assert.strictEqual(state.repository.baseRef, 'main')
    assert.strictEqual(state.repository.baseSha.slice(0, 8), baseSha.slice(0, 8))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('create rejects requires_repository without base_ref (§4.2)', async () => {
  const { root, repo } = await setupGitWithBareRemote('t1-create-no-base-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    const create = definitions.find(d => d.name === 'agent_teams_create').execute
    await assert.rejects(() => create({
      name: 'team-no-base',
      requires_repository: true,
    }, execOf(captain)), { message: /verified repository binding/ })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('create rejects repository_path without base_ref (§4.2)', async () => {
  const { root, repo } = await setupGitWithBareRemote('t1-create-path-no-base-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    const create = definitions.find(d => d.name === 'agent_teams_create').execute
    await assert.rejects(() => create({
      name: 'team-path-no-base',
      repository_path: repo,
    }, execOf(captain)), { message: /verified repository binding/ })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('create_task implementation without repository binding is rejected (§4.2)', async () => {
  const { root } = await setupGitWithBareRemote('t1-task-no-repo-')
  try {
    const workspace = join(root, 'captain-ws')
    await mkdir(workspace, { recursive: true })
    const { definitions, captain } = await makeToolDefinitions(workspace)
    const createTeam = definitions.find(d => d.name === 'agent_teams_create').execute
    const createTask = definitions.find(d => d.name === 'agent_teams_create_task').execute
    await createTeam({ name: 'no-repo-team' }, execOf(captain))
    // Mark team as requiring repository but leave it unbound.
    const { writeTeam, readTeam } = await import('../lib/state.js')
    const stateRoot = join(workspace, '.agent-teams')
    const team = await readTeam(stateRoot, 'no-repo-team')
    await writeTeam(stateRoot, { ...team, requiresRepository: true })
    await assert.rejects(() => createTask({
      team_id: 'no-repo-team',
      subject: 'impl task',
      kind: 'implementation',
      objective: 'do impl work',
      acceptance: ['build succeeds'],
      inScope: ['src/*'],
      verify: ['npm test'],
    }, execOf(captain)), { message: /repository binding \(base_ref \/ repository_path\)/ })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('create_task persists phase param (§4.2)', async () => {
  const { root, repo } = await setupGitWithBareRemote('t1-task-phase-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    const createTeam = definitions.find(d => d.name === 'agent_teams_create').execute
    const createTask = definitions.find(d => d.name === 'agent_teams_create_task').execute
    await createTeam({ name: 'phase-team', requires_repository: true, base_ref: 'main', repository_path: repo }, execOf(captain))
    const result = await createTask({
      team_id: 'phase-team',
      subject: 'impl task phase-1',
      kind: 'implementation',
      phase: 'phase-1',
      objective: 'do phase work',
      acceptance: ['build succeeds'],
      inScope: ['src/*'],
      verify: ['npm test'],
    }, execOf(captain))
    assert.ok(result.ok === true || result.ok === undefined, `create_task succeeded`)
    const state = await readTeam(join(workspace, '.agent-teams'), 'phase-team')
    const task = state.tasks.find(t => t.id === result.task_id)
    assert.strictEqual(task.phase, 'phase-1')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('status wraps losslessJson and includes phase/checkpoint/delivery_targets (§9)', async () => {
  const { root, repo } = await setupGitWithBareRemote('t1-status-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    const createTeam = definitions.find(d => d.name === 'agent_teams_create').execute
    const createTask = definitions.find(d => d.name === 'agent_teams_create_task').execute
    const status = definitions.find(d => d.name === 'agent_teams_status').execute
    await createTeam({ name: 'status-team', requires_repository: true, base_ref: 'main', repository_path: repo }, execOf(captain))
    await createTask({ team_id: 'status-team', subject: 't1', kind: 'implementation', phase: 'phase-a', objective: 'do status task', acceptance: ['build succeeds'], inScope: ['src/*'], verify: ['npm test'] }, execOf(captain))
    const result = await status({}, execOf(captain))
    const rendered = JSON.stringify(result)
    assert.ok(!rendered.includes('undefined'), 'no undefined in status output')
    assert.ok(!rendered.includes('NaN'), 'no NaN in status output')
    assert.ok(!rendered.includes('Infinity'), 'no Infinity in status output')
    assert.strictEqual(result.phase, 'running')
    assert.ok(Array.isArray(result.delivery_targets), 'delivery_targets is an array')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
