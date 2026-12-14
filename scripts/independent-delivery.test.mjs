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
import { chmod, mkdtemp, mkdir, rm, writeFile, realpath } from 'node:fs/promises'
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

const now = () => Date.now()

async function teamState(stateRoot, teamId) {
  const { readTeam } = await import('../lib/state.js')
  return await readTeam(stateRoot, teamId)
}

async function createTeamViaTools(definitions, captain, overrides = {}) {
  const create = definitions.find(d => d.name === 'agent_teams_create').execute
  return await create({ name: 'accept-team', ...overrides }, execOf(captain))
}

async function headShaOf(repo) {
  const { execFileSync } = await import('node:child_process')
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

async function gitCommitFiles(repo, files, message) {
  const { execFileSync } = await import('node:child_process')
  execFileSync('git', ['-C', repo, 'add', ...files], { encoding: 'utf8' })
  execFileSync('git', ['-C', repo, 'commit', '-m', message], { encoding: 'utf8' })
}

async function gitExclude(repo, pattern) {
  await import('node:fs/promises').then(fs => fs.appendFile(join(repo, '.git/info/exclude'), pattern + '\n', 'utf8'))
}

async function createWorktreeAndCommit(repo, worktreeRoot, branch, fileContent, baseSha) {
  const { execFileSync } = await import('node:child_process')
  const wt = join(worktreeRoot, branch.replaceAll('/', '__'))
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-b', branch, wt, baseSha], { encoding: 'utf8', stdio: 'pipe' })
  const filePath = join(wt, 'src', `${branch.replaceAll('/', '__')}.ts`)
  const dir = filePath.split('/').slice(0, -1).join('/')
  await import('node:fs/promises').then(fs => fs.mkdir(dir, { recursive: true }))
  await import('node:fs/promises').then(fs => fs.writeFile(filePath, fileContent, 'utf8'))
  execFileSync('git', ['-C', wt, 'add', '.'], { encoding: 'utf8', stdio: 'pipe' })
  execFileSync('git', ['-C', wt, 'commit', '-m', `work ${branch}`], { encoding: 'utf8', stdio: 'pipe' })
  const headSha = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  return { wt, headSha }
}

function implTask(id, phase, repoBinding, changedPaths, status = 'completed', dependencies = []) {
  return {
    id, subject: `task ${id}`, kind: 'implementation', status, phase, dependencies,
    objective: 'done', acceptance: ['ok'], inScope: ['src/'], verify: ['npm test'],
    changedPaths,
    acceptanceResults: [{ criterion: 'ok', status: 'passed' }],
    commandsRun: [{ command: 'npm test', status: 'passed', exitCode: 0, serverVerified: true }],
    createdAt: now(), updatedAt: now(),
    repository: repoBinding ?? undefined,
  }
}

function reviewTask(id, reviewedTaskId, phase, verdict) {
  return {
    id, subject: `review ${id}`, kind: 'review', status: 'completed', phase, dependencies: [reviewedTaskId],
    reviewedTaskId,
    objective: 'review', acceptance: ['scope clean'], acceptanceResults: [{ criterion: 'scope clean', status: verdict === 'pass' ? 'passed' : 'failed' }],
    verdict, createdAt: now(), updatedAt: now(),
  }
}

// ── Test 1 (§11.a): single deliver call, 5 completed tips, team scope, dry_run:false ──
test('deliver: single agent_teams_deliver pushes 5 branches, 33 blocked tasks do not block (§11.a)', async () => {
  const { root, repo, baseSha, bare } = await setupGitWithBareRemote('t1-cap-5-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    const tips = []
    for (let i = 0; i < 5; i += 1) {
      const id = `done-${i}`
      const branch = `agent-teams/repo/${id}`
      const dirName = branch.replaceAll('/', '__')
      const { wt, headSha } = await createWorktreeAndCommit(repo, join(root, 'wt'), branch, `export const d${i} = ${i};\n`, baseSha)
      const changedPaths = [`src/${dirName}.ts`]
      tips.push(implTask(id, 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha,
        worktreeRoot: wt, worktreePath: wt, branch, headSha,
        commitCount: 1, actualChangedPaths: changedPaths, auditedAt: now(),
      }, changedPaths))
      tips.push(reviewTask(`review-${i}`, id, 'phase-a', 'pass'))
    }
    for (let i = 0; i < 33; i += 1) {
      tips.push({ id: `blocked-${i}`, subject: `b${i}`, kind: 'implementation', status: 'failed', phase: 'phase-a', dependencies: [], createdAt: now(), updatedAt: now() })
    }
    await gitExclude(repo, '.agent-teams/')
    await import('../lib/state.js').then(mod => mod.writeTeam(stateRoot, { ...team, tasks: tips, taskSeq: tips.length }))

    const deliver = definitions.find(d => d.name === 'agent_teams_deliver').execute
    const result = await deliver({
      team_id: 'accept-team', scope: 'team', dry_run: false, create_pr: false,
    }, execOf(captain))
    assert.equal(result.ok, true, `deliver ok: ${JSON.stringify(result.blockers)}`)
    assert.equal(result.status, 'delivered', `deliver status: ${result.status}`)

    // Verify 5 refs on bare remote
    const refs = git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/agent-teams/repo/done-*')
    const refNames = refs.split('\n').filter(Boolean)
    assert.equal(refNames.length, 5, `bare remote refs: ${refNames.join(',')}`)
    for (const tip of tips.filter(t => t.id.startsWith('done-'))) {
      assert.ok(refNames.includes(tip.repository.branch), `branch ${tip.repository.branch} on bare remote`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 2 (Phase isolation): scope:'phase', phase:'phase-a' only pushes phase-a ──
test('deliver: phase scope only pushes phase-a tips, phase-b ignored (§11.b)', async () => {
  const { root, repo, baseSha, bare } = await setupGitWithBareRemote('t1-cap-phase-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    const dirA = 'agent-teams__repo__pa-1'
    const dirB = 'agent-teams__repo__pb-1'
    const { wt: wtA, headSha: headShaA } = await createWorktreeAndCommit(repo, join(root, 'wt'), 'agent-teams/repo/pa-1', 'export const pa = 1;\n', baseSha)
    const { wt: wtB, headSha: headShaB } = await createWorktreeAndCommit(repo, join(root, 'wt'), 'agent-teams/repo/pb-1', 'export const pb = 1;\n', baseSha)

    const tasks = [
      implTask('pa-1', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha,
        worktreeRoot: wtA, worktreePath: wtA, branch: 'agent-teams/repo/pa-1', headSha: headShaA,
        commitCount: 1, actualChangedPaths: [`src/${dirA}.ts`], auditedAt: now(),
      }, [`src/${dirA}.ts`]),
      implTask('pb-1', 'phase-b', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha,
        worktreeRoot: wtB, worktreePath: wtB, branch: 'agent-teams/repo/pb-1', headSha: headShaB,
        commitCount: 1, actualChangedPaths: [`src/${dirB}.ts`], auditedAt: now(),
      }, [`src/${dirB}.ts`]),
      reviewTask('review-pa', 'pa-1', 'phase-a', 'pass'),
    ]
    await gitExclude(repo, '.agent-teams/')
    await import('../lib/state.js').then(mod => mod.writeTeam(stateRoot, { ...team, tasks, taskSeq: 2 }))

    const deliver = definitions.find(d => d.name === 'agent_teams_deliver').execute
    const pa = await deliver({ team_id: 'accept-team', scope: 'phase', phase: 'phase-a', dry_run: false, create_pr: false }, execOf(captain))
    assert.equal(pa.ok, true, `phase-a deliver ok: ${JSON.stringify(pa.blockers)}`)
    assert.equal(pa.status, 'delivered', `phase-a status: ${pa.status}`)

    // phase-b should NOT be delivered under phase-a scope
    const pb = await deliver({ team_id: 'accept-team', scope: 'phase', phase: 'phase-a', dry_run: false, create_pr: false }, execOf(captain))
    assert.equal(pb.ok, true, `phase-a repeat deliver ok: ${JSON.stringify(pb.blockers)}`)
    const phaseBRefs = git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/agent-teams/repo/pb-1')
    assert.equal(phaseBRefs, '', 'phase-b branch must not be pushed by a phase-a delivery')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 3 (Unmet dependency): dependency failed → delivery blocked ──
test('deliver: unmet dependency blocks target implementation (§11.c-dep)', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-cap-dep-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    await import('node:fs/promises').then(fs => fs.writeFile(join(repo, 'src/dep.ts'), 'export const dep = 1;\n', 'utf8'))
    await gitCommitFiles(repo, ['src/dep.ts'], 'initial')
    const headSha = await headShaOf(repo)
    await gitExclude(repo, '.agent-teams/')

    const tasks = [
      implTask('dep-failed', 'phase-a', undefined, [], 'failed'),
      implTask('target', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha,
        worktreeRoot: repo, worktreePath: repo, branch: 'agent-teams/repo/target', headSha,
        commitCount: 1, actualChangedPaths: ['src/dep.ts'], auditedAt: now(),
      }, ['src/dep.ts'], 'completed', ['dep-failed']),
      reviewTask('review-target', 'target', 'phase-a', 'pass'),
    ]
    await import('../lib/state.js').then(mod => mod.writeTeam(stateRoot, { ...team, tasks }))

    const deliver = definitions.find(d => d.name === 'agent_teams_deliver').execute
    let res
    try {
      res = await deliver({ team_id: 'accept-team', scope: 'task', task_id: 'target', phase: 'phase-a', dry_run: false, create_pr: false, preflight: false }, execOf(captain))
    } catch (err) {
      res = { ok: false, blockers: [String(err.message || err)] }
    }
    assert.equal(res.ok, false, `dependency failure should block: ${JSON.stringify(res.blockers)}`)
    assert.ok(res.blockers.some(b => /depend|dep-failed/i.test(b)), `blockers mention dependency: ${JSON.stringify(res.blockers)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 4 (Failed review): tool call blocks ──
test('deliver: failed review blocks tool call (§11.c-review)', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-cap-review-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    await import('node:fs/promises').then(fs => fs.writeFile(join(repo, 'src/i.ts'), 'export const i = 1;\n', 'utf8'))
    await gitCommitFiles(repo, ['src/i.ts'], 'initial')
    const headSha = await headShaOf(repo)
    await gitExclude(repo, '.agent-teams/')

    const tasks = [
      implTask('impl-1', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha,
        worktreeRoot: repo, worktreePath: repo, branch: 'agent-teams/repo/impl-1', headSha,
        commitCount: 1, actualChangedPaths: ['src/i.ts'], auditedAt: now(),
      }, ['src/i.ts']),
      reviewTask('rev-fail', 'impl-1', 'phase-a', 'fail'),
    ]
    await import('../lib/state.js').then(mod => mod.writeTeam(stateRoot, { ...team, tasks }))

    const deliver = definitions.find(d => d.name === 'agent_teams_deliver').execute
    let res
    try {
      res = await deliver({ team_id: 'accept-team', scope: 'task', task_id: 'impl-1', phase: 'phase-a', dry_run: false, create_pr: false, preflight: false }, execOf(captain))
    } catch (err) {
      res = { ok: false, blockers: [String(err.message || err)] }
    }
    assert.equal(res.ok, false, `failed review should block: ${JSON.stringify(res.blockers)}`)
    assert.ok(res.blockers.some(b => /review|fail/i.test(b)), `blockers mention review: ${JSON.stringify(res.blockers)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 5 (Recovery): deleted worktree restored, HEAD preserved ──
test('recover: recreate_worktrees restores deleted worktree and preserves HEAD (§7)', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-cap-recover-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    const branch = 'agent-teams/repo/t1'
    const { wt, headSha } = await createWorktreeAndCommit(repo, join(root, 'wt'), branch, 'export const t = 1;\n', baseSha)
    const changedPaths = ['src/agent-teams__repo__t1.ts']
    await gitExclude(repo, '.agent-teams/')

    const tasks = [
      implTask('t1', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha, worktreeRoot: wt, worktreePath: wt,
        branch, headSha, commitCount: 1, actualChangedPaths: changedPaths, auditedAt: now(),
      }, changedPaths, 'in_progress'),
    ]
    await writeTeam(stateRoot, { ...team, tasks })

    await rm(wt, { recursive: true, force: true })
    const exists = (path) => import('node:fs/promises').then(fs => fs.access(path).then(() => true).catch(() => false))
    assert.equal(await exists(wt), false, 'worktree deleted')

    const recover = definitions.find(d => d.name === 'agent_teams_recover').execute
    const res = await recover({ reason: 'restore worktree', recreate_worktrees: true }, execOf(captain))
    assert.equal(res.ok, true, `recover ok: ${JSON.stringify(res.blockers)}`)
    assert.equal(await exists(wt), true, 'worktree restored')
    assert.equal(git(wt, 'rev-parse', 'HEAD'), headSha, 'worktree HEAD preserved')

    const loaded = await import('../lib/state.js').then(mod => mod.readTeam(stateRoot, 'accept-team'))
    assert.ok(loaded, 'team still present (not archived)')
    assert.equal(loaded.tasks[0].repository.branch, branch, 'branch binding preserved')
    assert.equal(loaded.tasks[0].repository.headSha, headSha, 'headSha binding preserved')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 6 (Partial PR): first call push OK + PR fail → partial; second call no repeat push ──
test('deliver: partial PR resume — push OK first, PR fail → partial; second call push not repeated (§11.e)', async () => {
  const { root, repo, baseSha, bare } = await setupGitWithBareRemote('t1-cap-partial-')
  const originalPath = process.env.PATH ?? ''
  const originalMarker = process.env.FAKE_GH_MARKER
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    await writeFile(join(repo, 'src/t.ts'), 'export const t = 1;\n', 'utf8')
    await gitCommitFiles(repo, ['src/t.ts'], 'initial')
    const headSha = await headShaOf(repo)
    await gitExclude(repo, '.agent-teams/')

    const tasks = [
      implTask('t1', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha, worktreeRoot: repo, worktreePath: repo,
        branch: 'agent-teams/repo/t1', headSha, commitCount: 1, actualChangedPaths: ['src/t.ts'], auditedAt: now(),
      }, ['src/t.ts']),
      reviewTask('rev-1', 't1', 'phase-a', 'pass'),
    ]
    await writeTeam(stateRoot, { ...team, tasks })

    // Fake gh on PATH: first `pr create` fails, second succeeds.
    const binDir = join(root, 'bin')
    await mkdir(binDir, { recursive: true })
    const marker = join(root, 'gh-marker')
    const gh = join(binDir, 'gh')
    await writeFile(gh, `#!/bin/sh
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  n=0; [ -f "$FAKE_GH_MARKER" ] && n=$(cat "$FAKE_GH_MARKER")
  n=$((n+1)); printf '%s' "$n" > "$FAKE_GH_MARKER"
  if [ "$n" -eq 1 ]; then echo "simulated PR failure" >&2; exit 1; fi
  echo "https://github.com/org/repo/pull/1"; exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then echo "[]"; exit 0; fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then echo '{"state":"OPEN"}'; exit 0; fi
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then echo '{"viewerPermission":"ADMIN"}'; exit 0; fi
exit 0
`, 'utf8')
    await chmod(gh, 0o755)
    process.env.FAKE_GH_MARKER = marker
    process.env.PATH = `${binDir}:${originalPath}`

    const deliver = definitions.find(d => d.name === 'agent_teams_deliver').execute
    const res = await deliver({ team_id: 'accept-team', scope: 'task', task_id: 't1', create_pr: true, dry_run: false, preflight: false }, execOf(captain))
    assert.equal(res.status, 'partial', `first call partial: ${JSON.stringify(res)}`)
    assert.equal(res.targets[0].pushed, true, 'push completed on first call')
    assert.equal(res.targets[0].prUrl, undefined, 'PR not created on first call')
    const remoteAfterFirst = git(bare, 'rev-parse', 'refs/heads/agent-teams/repo/t1')
    assert.equal(remoteAfterFirst, headSha)

    const afterFirst = await readTeam(stateRoot, 'accept-team')
    const partialRecord = afterFirst.deliveries?.find((r) => r.id === 'task:t1')
    assert.ok(partialRecord, 'delivery record persisted')
    assert.equal(partialRecord.status, 'partial', `record status: ${partialRecord.status}`)
    assert.ok(partialRecord.steps.some((st) => st.name === 'push' && st.status === 'completed'), 'push step completed')
    assert.ok(partialRecord.steps.some((st) => st.name === 'pull_request' && st.status === 'failed'), 'PR step failed')

    // Second call: remote is already at head, so push must not run; PR now succeeds.
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    const pushLog = join(root, 'git-push.log')
    const gitShim = join(binDir, 'git')
    await writeFile(gitShim, `#!/bin/sh\ncase "$*" in *" push "*) echo "$*" >> "${pushLog}" ;; esac\nexec "${realGit}" "$@"\n`, 'utf8')
    await chmod(gitShim, 0o755)

    const res2 = await deliver({ team_id: 'accept-team', scope: 'task', task_id: 't1', create_pr: true, dry_run: false, preflight: false }, execOf(captain))
    assert.equal(res2.status, 'delivered', `resume delivered: ${JSON.stringify(res2.blockers)}`)
    assert.equal(res2.targets[0].prUrl, 'https://github.com/org/repo/pull/1')
    let pushLogText = ''
    try { pushLogText = await import('node:fs/promises').then(fs => fs.readFile(pushLog, 'utf8')) } catch { pushLogText = '' }
    assert.equal(pushLogText, '', `push must not repeat on resume: ${pushLogText}`)
    assert.equal(git(bare, 'rev-parse', 'refs/heads/agent-teams/repo/t1'), headSha, 'remote SHA unchanged')

    const afterSecond = await readTeam(stateRoot, 'accept-team')
    const finalRecord = afterSecond.deliveries?.find((r) => r.id === 'task:t1')
    assert.equal(finalRecord?.status, 'delivered')
    assert.ok((finalRecord?.steps ?? []).some((st) => st.name === 'pull_request' && st.status === 'completed'), 'PR step completed')
  } finally {
    process.env.PATH = originalPath
    if (originalMarker === undefined) delete process.env.FAKE_GH_MARKER
    else process.env.FAKE_GH_MARKER = originalMarker
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 7 (Checkpoint restart): resume preserves completed task headSha ──
test('deliver: checkpoint restart — resume preserves completed task headSha (§6 checkpoint)', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('t1-cap-ckpt-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    await import('node:fs/promises').then(fs => fs.writeFile(join(repo, 'src/t.ts'), 'export const t = 1;\n', 'utf8'))
    await gitCommitFiles(repo, ['src/t.ts'], 'initial')
    const headSha = await headShaOf(repo)
    await gitExclude(repo, '.agent-teams/')

    const tasks = [
      implTask('t1', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha, worktreeRoot: repo, worktreePath: repo,
        branch: 'agent-teams/repo/t1', headSha, commitCount: 1, actualChangedPaths: ['src/t.ts'], auditedAt: now(),
      }, ['src/t.ts']),
      reviewTask('rev-1', 't1', 'phase-a', 'pass'),
    ]
    await import('../lib/state.js').then(mod => mod.writeTeam(stateRoot, { ...team, tasks }))

    const deliver = definitions.find(d => d.name === 'agent_teams_deliver').execute
    const r1 = await deliver({ team_id: 'accept-team', scope: 'task', task_id: 't1', phase: 'phase-a', dry_run: true, preflight: false }, execOf(captain))
    assert.equal(r1.ok, true, `first deliver ok`)

    const updated = await teamState(stateRoot, 'accept-team')
    assert.ok(Array.isArray(updated.deliveries) && updated.deliveries.length >= 1, 'delivery record persisted')
    assert.equal(updated.deliveries[0].taskIds?.[0], 't1', 'delivery record references t1')

    // Resume: completed task headSha still intact
    const resumed = definitions.find(d => d.name === 'agent_teams_resume').execute
    const r2 = await resumed({ reason: 'checkpoint restart after prior delivery' }, execOf(captain))
    assert.ok(r2.status === 'resumed' || r2.status === 'already_running', `resume status: ${r2.status}`)

    const final = await teamState(stateRoot, 'accept-team')
    const t1 = final.tasks.find(t => t.id === 't1')
    assert.ok(t1 !== undefined && t1.status === 'completed', 't1 still completed after resume')
    assert.equal(t1.repository?.headSha, headSha, `headSha preserved: ${t1.repository?.headSha} === ${headSha}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── Test 8 (scope:'team' preflight): preflight checks remote access ──
test('deliver: team scope preflight verifies remote access (§11.a-preflight)', async () => {
  const { root, repo, baseSha, bare } = await setupGitWithBareRemote('t1-cap-preflight-')
  try {
    const workspace = repo
    const { definitions, captain } = await makeToolDefinitions(workspace)
    await createTeamViaTools(definitions, captain, {
      requires_repository: true, base_ref: 'main', repository_path: repo,
    })
    const stateRoot = join(workspace, '.agent-teams')
    const team = await teamState(stateRoot, 'accept-team')

    await import('node:fs/promises').then(fs => fs.writeFile(join(repo, 'src/t.ts'), 'export const t = 1;\n', 'utf8'))
    await gitCommitFiles(repo, ['src/t.ts'], 'initial')
    const headSha = await headShaOf(repo)
    await gitExclude(repo, '.agent-teams/')

    const tasks = [
      implTask('t1', 'phase-a', {
        root: repo, workspaceRelative: '', baseRef: 'main', baseSha, worktreeRoot: repo, worktreePath: repo,
        branch: 'agent-teams/repo/t1', headSha, commitCount: 1, actualChangedPaths: ['src/t.ts'], auditedAt: now(),
      }, ['src/t.ts']),
      reviewTask('rev-1', 't1', 'phase-a', 'pass'),
    ]
    await import('../lib/state.js').then(mod => mod.writeTeam(stateRoot, { ...team, tasks }))

    const preflight = definitions.find(d => d.name === 'agent_teams_preflight').execute
    const pf = await preflight({ remote: 'origin', check_remote: true, check_models: false }, execOf(captain))
    assert.equal(pf.ok, true, `preflight ok: ${JSON.stringify(pf.blockers)}`)
    assert.ok(pf.checks.some(c => c.id.includes('remote') && c.ok === true), `remote check passed: ${JSON.stringify(pf.checks)}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
