/**
 * Controlled regression suite modeling byCeylinsu/MTS-Frontend PR #145.
 * Covers all 8 mandatory P0/P1 acceptance scenarios without touching live DSH or MTS-Frontend.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'

import { evaluateDeliveryBypass, isActiveTeamSessionSync, registerActiveTeamSession, unregisterActiveTeamSessions } from '../lib/delivery-guard.js'
import { canDeclareDelivery, evaluateQualityCompletion, planQualityFollowUp, reviewAssigneeError } from '../lib/quality-gates.js'
import { deliverTeamWorktree, verifyDeliveryRepository } from '../lib/repository-guard.js'
import { createTeamDir, readMailbox, readTeam, writeTeam } from '../lib/state.js'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { runTaskVerifyCommands, sanitizeVerifyEnv } from '../lib/verify-runner.js'
import { TEAM_TOOL_NAMES, CAPTAIN_TOOL_NAMES } from '../lib/tool-names.js'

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
  git(repo, 'init', '-b', 'integration/mtsf')
  git(repo, 'config', 'user.name', 'Test User')
  git(repo, 'config', 'user.email', 'test@example.com')
  await mkdir(join(repo, 'backend/src/routes'), { recursive: true })
  await writeFile(join(repo, 'backend/src/routes/birfaturaFinance.ts'), 'export const unlink = () => "base";\n', 'utf8')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'base commit')
  git(repo, 'remote', 'add', 'origin', bare)
  git(repo, 'push', '-u', 'origin', 'integration/mtsf')
  const baseSha = git(repo, 'rev-parse', 'HEAD')
  return { root, bare, repo, baseSha }
}

test('Scenario 1: Wrong base & 36 out-of-scope files -> BLOCKED', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('pr145-s1-')
  try {
    const wt = join(root, 'wt')
    git(repo, 'worktree', 'add', '-b', 'task/139-finance-protection', wt, baseSha)
    await writeFile(join(wt, 'backend/src/routes/birfaturaFinance.ts'), 'export const unlink = () => "updated";\n', 'utf8')
    for (let i = 1; i <= 36; i += 1) {
      const p = join(wt, `frontend/extra-${i}.ts`)
      await mkdir(join(wt, 'frontend'), { recursive: true })
      await writeFile(p, `export const f${i} = ${i};\n`, 'utf8')
    }
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'out of scope bloat')
    const headSha = git(wt, 'rev-parse', 'HEAD')

    const team = {
      id: 'pr145-s1',
      name: 'PR145 S1',
      captainSessionId: 'cap-1',
      createdAt: Date.now(),
      taskSeq: 2,
      repository: { root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha },
      members: [
        { id: 'm-dev', name: 'backend', role: 'dev', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' },
        { id: 'm-rev', name: 'reviewer', role: 'rev', joinedAt: 1, status: 'idle', toolPolicy: 'reviewer' },
      ],
      tasks: [
        {
          id: 't1',
          subject: 'Finance protection',
          kind: 'implementation',
          status: 'completed',
          assignee: 'backend',
          authors: ['backend'],
          dependencies: [],
          attempt: 1,
          createdAt: 1,
          updatedAt: 2,
          objective: 'Update birfaturaFinance.ts only',
          inScope: ['backend/src/routes/birfaturaFinance.ts'],
          outOfScope: ['frontend/**'],
          acceptance: ['unlink updated'],
          verify: ['node -e "process.exit(0)"'],
          changedPaths: ['backend/src/routes/birfaturaFinance.ts'],
          acceptanceResults: [{ criterion: 'unlink updated', status: 'passed' }],
          commandsRun: [{ command: 'node -e "process.exit(0)"', status: 'passed', exitCode: 0, serverVerified: true }],
          repository: {
            root: repo,
            workspaceRelative: '',
            baseRef: 'origin/integration/mtsf',
            baseSha,
            worktreeRoot: wt,
            worktreePath: wt,
            branch: 'task/139-finance-protection',
            headSha,
            commitCount: 1,
            actualChangedPaths: ['backend/src/routes/birfaturaFinance.ts'],
            auditedAt: Date.now(),
          },
        },
        {
          id: 't2',
          subject: 'Independent review',
          kind: 'review',
          status: 'completed',
          assignee: 'reviewer',
          dependencies: ['t1'],
          reviewedTaskId: 't1',
          reviewedAttempt: 1,
          reviewedHeadSha: headSha,
          verdict: 'pass',
          objective: 'Review t1',
          acceptance: ['scope clean'],
          acceptanceResults: [{ criterion: 'scope clean', status: 'passed' }],
          createdAt: 2,
          updatedAt: 3,
        },
      ],
    }

    const res = await deliverTeamWorktree(team, { artifacts: [], expandedScope: [] }, { dryRun: true })
    assert.equal(res.ok, false)
    assert.equal(res.status, 'blocked')
    assert.ok(res.blockers.some(b => /out of scope|omit actual Git changes/i.test(b)), JSON.stringify(res.blockers))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Scenario 2: Mandatory MariaDB test NOT_RUN -> BLOCKED (and no unnecessary repair loop)', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('pr145-s2-')
  try {
    const sanitized = sanitizeVerifyEnv({
      PATH: process.env.PATH,
      DATABASE_URL: 'mysql://prod-secret',
      PROD_DATABASE_URL: 'mysql://prod-secret',
      GITHUB_TOKEN: 'ghp_secret',
      MTSF_TEST_DATABASE_URL: 'mysql://isolated-test',
    })
    assert.equal(sanitized.DATABASE_URL, undefined)
    assert.equal(sanitized.PROD_DATABASE_URL, undefined)
    assert.equal(sanitized.GITHUB_TOKEN, undefined)
    assert.equal(sanitized.MTSF_TEST_DATABASE_URL, 'mysql://isolated-test')

    const [runRes] = await runTaskVerifyCommands(
      repo,
      ['node -e "console.log(\'MTSF_TEST_DATABASE_URL is not set; NOT_RUN\')"'],
      { headSha: baseSha, cleanWorktree: true },
    )
    assert.equal(runRes.serverVerified, true)
    assert.equal(runRes.status, 'not_run')
    assert.match(runRes.outputSha256 ?? '', /^[0-9a-f]{64}$/)

    const verifyTask = {
      id: 't2',
      subject: 'MariaDB acceptance',
      kind: 'verification',
      status: 'in_progress',
      assignee: 'test',
      dependencies: ['t1'],
      objective: 'Run MariaDB acceptance',
      acceptance: ['MariaDB tests pass'],
      verify: ['MTSF_TEST_DATABASE_URL=... vitest'],
      createdAt: 1,
      updatedAt: 2,
    }
    const completion = evaluateQualityCompletion(verifyTask, {
      status: 'completed',
      acceptanceResults: [{ criterion: 'MariaDB tests pass', status: 'passed' }],
      commandsRun: [runRes],
    })
    assert.equal(completion.ok, false)

    // ENV_BLOCKED failure must escalate directly instead of starting a repair loop
    const failedVerify = {
      ...verifyTask,
      status: 'failed',
      output: 'MariaDB test environment not available. MTSF_TEST_DATABASE_URL is not set.',
      commandsRun: [runRes],
    }
    const implTask = {
      id: 't1',
      subject: 'Impl',
      kind: 'implementation',
      status: 'completed',
      assignee: 'backend',
      dependencies: [],
      inScope: ['backend/src/routes/birfaturaFinance.ts'],
      verify: ['npx tsc --noEmit'],
      acceptance: ['done'],
      createdAt: 1,
      updatedAt: 1,
    }
    const followUp = planQualityFollowUp({
      id: 't', name: 't', captainSessionId: 'c', createdAt: 1, taskSeq: 2,
      members: [
        { id: 'm1', name: 'backend', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' },
        { id: 'm2', name: 'test', joinedAt: 1, status: 'idle', toolPolicy: 'reviewer' },
      ],
      tasks: [implTask, failedVerify],
    }, failedVerify)
    assert.equal(followUp.escalated, true)
    assert.equal(followUp.created.length, 0)

    // Non-env verification failure MUST preserve failed verification's own verify commands
    const codeFailVerify = {
      ...verifyTask,
      status: 'failed',
      output: 'AssertionError in MariaDB lock test',
      commandsRun: [{ command: 'MTSF_TEST_DATABASE_URL=... vitest', status: 'failed', exitCode: 1 }],
    }
    const codeFollowUp = planQualityFollowUp({
      id: 't', name: 't', captainSessionId: 'c', createdAt: 1, taskSeq: 2,
      members: [
        { id: 'm1', name: 'backend', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' },
        { id: 'm2', name: 'test', joinedAt: 1, status: 'idle', toolPolicy: 'reviewer' },
      ],
      tasks: [implTask, codeFailVerify],
    }, codeFailVerify)
    assert.equal(codeFollowUp.created.length, 2)
    assert.deepEqual(codeFollowUp.created[1].verify, ['MTSF_TEST_DATABASE_URL=... vitest'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function createToolTestHost(repo, extraCtx = {}) {
  const host = new Context()
  const prompt = host.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await prompt.await()
  const tools = host.plugin(ToolRuntime, { mode: 'native' })
  await tools.await()
  const agents = []
  const definitions = []
  const noop = () => {}
  let ownedCtx
  const regCtx = {
    on: () => noop,
    effect: setup => setup(),
    logger: { warn: msg => console.warn('[test-warn]', msg), debug: noop },
    tools: { register: def => definitions.push(def) },
    agents: { get: id => agents.find(a => a.id === id) },
    subagents: {
      followup: async () => 'msg-1',
      registerContinuableSetup: () => noop,
      getProvider: () => ({ capabilities: { persona: true, toolFilter: true }, prepareContinuable() {} }),
    },
    ...extraCtx,
  }
  return {
    host,
    agents,
    definitions,
    regCtx,
    async mount() {
      const plugin = host.plugin({
        inject: ['tools'],
        apply(ctx) {
          ownedCtx = ctx
          for (const def of definitions) ctx.tools.register(def)
          ctx.provide('agents', { list: () => agents })
        },
      })
      await plugin.await()
      return {
        tools: ownedCtx.tools,
        async dispose() {
          await plugin.dispose()
          await tools.dispose()
          await prompt.dispose()
        },
      }
    },
  }
}

test('Scenario 3: Fake PASS evidence & self-reported pass when server verify fails -> RED', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('pr145-s3-')
  try {
    const deceptive = evaluateQualityCompletion({
      id: 't4',
      subject: 'verification-round-2',
      kind: 'verification',
      status: 'in_progress',
      dependencies: [],
      objective: 'Verify DB',
      acceptance: ['Rollback test PASS'],
      verify: ['npx tsc --noEmit'],
      createdAt: 1,
      updatedAt: 1,
    }, {
      status: 'completed',
      acceptanceResults: [{ criterion: 'Rollback test PASS', status: 'passed', evidence: 'Not applicable in memory-mode; MariaDB NOT_RUN' }],
      commandsRun: [{ command: 'npx tsc --noEmit', status: 'passed', exitCode: 0 }],
    })
    assert.equal(deceptive.ok, false)
    assert.match(deceptive.error ?? '', /deceptive PASS/i)

    // End-to-end tool test: agent submits commandsRun passed while server command actually exits 1
    const harness = await createToolTestHost(repo)
    registerAgentTeamsTools(harness.regCtx, {
      stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 0, maxMembers: 4, profiles: {}, toolPolicies: {},
    })
    const runtime = await harness.mount()

    const cap = makeAgent('cap-s3', repo)
    const dev = makeAgent('dev-s3', repo, cap.id)
    harness.agents.push(cap, dev)
    const wt = join(root, 'wt-s3')
    git(repo, 'worktree', 'add', '-b', 'agent-teams/s3/t1', wt, baseSha)
    await writeFile(join(wt, 'backend/src/routes/birfaturaFinance.ts'), 'export const unlink = () => "v2";\n', 'utf8')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'impl')

    const stateRoot = join(repo, '.agent-teams')
    await createTeamDir(stateRoot, {
      id: 's3',
      name: 'S3',
      captainSessionId: cap.id,
      createdAt: 1,
      phase: 'running',
      taskSeq: 1,
      repository: { root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha },
      members: [{ id: dev.id, name: 'dev', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' }],
      tasks: [{
        id: 't1',
        subject: 'Impl',
        kind: 'implementation',
        status: 'in_progress',
        assignee: 'dev',
        authors: ['dev'],
        dependencies: [],
        attempt: 1,
        attemptId: 'att-1',
        objective: 'Fix unlink',
        inScope: ['backend/src/routes/birfaturaFinance.ts'],
        acceptance: ['passes'],
        verify: ['node -e "process.exit(1)"'],
        repository: { root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha, worktreeRoot: wt, worktreePath: wt, branch: 'agent-teams/s3/t1' },
        createdAt: 1,
        updatedAt: 1,
      }],
    })

    const fakePassAttempt = await runtime.tools.execute({
      name: 'agent_teams_update_task',
      arguments: {
        task_id: 't1',
        attempt_id: 'att-1',
        status: 'completed',
        changedPaths: ['backend/src/routes/birfaturaFinance.ts'],
        acceptanceResults: [{ criterion: 'passes', status: 'passed' }],
        commandsRun: [{ command: 'node -e "process.exit(1)"', status: 'passed', exitCode: 0 }],
      },
      callId: 'fake-pass',
      agent: dev,
      signal: new AbortController().signal,
    })
    assert.equal(fakePassAttempt.isError, true)
    assert.match(JSON.stringify(fakePassAttempt), /verify failure must fail the task/)
    await runtime.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Scenario 4: Repair author self-review & read-only reviewer assigned repair -> RED', () => {
  const t1 = {
    id: 't1', subject: 'Impl', kind: 'implementation', status: 'completed',
    assignee: 'captain', authors: ['backend', 'captain'], dependencies: [],
    objective: 'Fix', inScope: ['a.ts'], verify: ['npm test'], acceptance: ['ok'],
    createdAt: 1, updatedAt: 1,
  }
  const t2 = {
    id: 't2', subject: 'Review', kind: 'review', status: 'failed', verdict: 'needs_revision',
    assignee: 'reviewer', reviewedTaskId: 't1', dependencies: ['t1'],
    objective: 'Review', acceptance: ['ok'],
    findings: [{ id: 'F1', severity: 'high', file: 'a.ts', problem: 'bug', requiredFix: 'fix a.ts' }],
    createdAt: 1, updatedAt: 2,
  }
  const team = {
    id: 's4', name: 'S4', captainSessionId: 'cap', createdAt: 1, taskSeq: 2,
    reviewPolicy: { codeMaxRounds: 3, maxRepairAttempts: 2, requiredReviewers: ['reviewer'] },
    members: [
      { id: 'm-rev', name: 'reviewer', joinedAt: 1, status: 'idle', toolPolicy: 'reviewer', toolFilter: { deny: ['write', 'edit'] } },
      { id: 'm-dev', name: 'backend', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' },
    ],
    tasks: [t1, t2],
  }
  // Read-only reviewer (members[0]) must NEVER be assigned repair-round-2
  const planned = planQualityFollowUp(team, t2)
  assert.equal(planned.created[0].kind, 'repair')
  assert.equal(planned.created[0].assignee, 'backend')
  assert.equal(planned.created[1].assignee, 'reviewer')

  // If no write-capable member exists, must escalate rather than assign reviewer
  const noWriter = planQualityFollowUp({ ...team, members: [team.members[0]] }, t2)
  assert.equal(noWriter.escalated, true)
  assert.equal(noWriter.created.length, 0)

  // Lineage self-review: if reviewer somehow authored repair t3 for t1, reviewer CANNOT review t1 or t3
  const t3RepairByReviewer = {
    id: 't3', subject: 'repair', kind: 'repair', status: 'completed',
    assignee: 'reviewer', authors: ['reviewer'], sourceTaskId: 't1', dependencies: ['t1'],
    createdAt: 2, updatedAt: 3,
  }
  assert.match(reviewAssigneeError([t1, t3RepairByReviewer], 't1', 'reviewer') ?? '', /independent reviewer/)
  assert.match(reviewAssigneeError([t1, t3RepairByReviewer], 't3', 'backend') ?? '', /independent reviewer/)

  // Review with acceptance criteria cannot complete without acceptanceResults
  const missingReviewAcceptance = evaluateQualityCompletion({
    id: 't5', subject: 'Review', kind: 'review', status: 'in_progress',
    dependencies: ['t1'], objective: 'Review', acceptance: ['diff verified'],
    createdAt: 1, updatedAt: 1,
  }, { status: 'completed', verdict: 'pass' })
  assert.equal(missingReviewAcceptance.ok, false)

  // When no independent reviewer exists for review follow-up, escalate BLOCKED
  const onlyBackend = planQualityFollowUp({
    ...team,
    members: [team.members[1]],
    tasks: [t1, { ...t2, assignee: 'reviewer2' }],
  }, { ...t2, assignee: 'reviewer2' })
  assert.equal(onlyBackend.escalated, true)
  assert.match(onlyBackend.reason ?? '', /no authorized independent reviewer/i)
})

test('Scenario 5: Delivery bypass outside worktree -> RED (guard + blocked agent_teams_deliver)', async () => {
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh pr create --base integration/mtsf' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'git push origin task/139' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'git --git-dir=/tmp/r/.git push origin feat' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'git -C "/path with spaces" push origin feat' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'git send-pack origin feat' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'dsh-push task/139' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh api repos/o/r/contents/a.ts -X PUT' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh api repos/o/r/merges -X POST' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh api graphql -f query="mutation { createPullRequest(input:{}) { clientMutationId } }"' }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: "node -e \"fetch('https://api.github.com/repos/o/r/pulls', { method: 'POST' })\"" }, true) !== undefined, true)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'python3 -c "import urllib.request; urllib.request.urlopen(\'https://api.github.com/repos/o/r/git/refs\')"' }, true) !== undefined, true)
  // Live dsh-github-bot and namespaced MCP GitHub write tools
  for (const toolName of [
    'pr_create', 'pr_merge', 'pr_update', 'review_post',
    'create_pull_request', 'mcp__github__create_pull_request', 'mcp__github__push_files', 'mcp__github__create_or_update_file',
  ]) {
    assert.notEqual(evaluateDeliveryBypass(toolName, {}, true), undefined, `${toolName} should be blocked`)
  }
  assert.notEqual(evaluateDeliveryBypass('web_fetch', { url: 'https://api.github.com/repos/o/r/pulls', method: 'POST' }, true), undefined)
  assert.notEqual(evaluateDeliveryBypass('run_code', { code: 'await tools.agent_pr({})' }, true), undefined)
  assert.notEqual(evaluateDeliveryBypass('run_code', { code: 'await tools.pr_create({ title: "bypass" })' }, true), undefined)
  assert.notEqual(evaluateDeliveryBypass('run_code', { code: 'await tools.pr_merge({ pr: "145" })' }, true), undefined)
  // Read-only git/GitHub inspection, local commit with "push" in message, and inactive sessions remain allowed
  assert.equal(evaluateDeliveryBypass('bash', { command: 'git diff origin/integration/mtsf' }, true), undefined)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'git commit -m "do not push yet"' }, true), undefined)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh pr view 145' }, true), undefined)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh api repos/o/r' }, true), undefined)
  assert.equal(evaluateDeliveryBypass('web_fetch', { url: 'https://api.github.com/repos/o/r', method: 'GET' }, true), undefined)
  assert.equal(evaluateDeliveryBypass('bash', { command: 'gh pr create' }, false), undefined)

  // Real ToolRuntime monotonic guard check
  const workspace = await mkdtemp(join(tmpdir(), 'pr145-s5-'))
  const harness = await createToolTestHost(workspace)
  harness.definitions.push({
    name: 'bash',
    description: 'bash',
    parameters: { command: { type: 'string', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    execute: async () => ({ ok: true }),
  })
  harness.definitions.push({
    name: 'pr_create',
    description: 'dsh-github-bot pr_create',
    parameters: { title: { type: 'string', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: () => [{ type: 'text', text: 'ok' }],
    },
    execute: async () => ({ ok: true }),
  })
  const runtime = await harness.mount()
  try {
    const cap = makeAgent('cap-guard-test', workspace)
    registerActiveTeamSession(cap.id)
    const dispose = runtime.tools.guard((exec) => {
      const active = isActiveTeamSessionSync(exec.agent?.id, exec.agent?.session?.header?.cwd)
      return evaluateDeliveryBypass(exec.name, exec.arguments, active)
    })
    const denied = await runtime.tools.execute({
      name: 'bash',
      arguments: { command: 'gh pr create --head dirty' },
      callId: 'bypass-1',
      agent: cap,
      signal: new AbortController().signal,
    })
    assert.equal(denied.isError, true)
    assert.match(JSON.stringify(denied), /agent_teams_deliver/)

    const deniedBotPr = await runtime.tools.execute({
      name: 'pr_create',
      arguments: { title: 'bypass via dsh-github-bot' },
      callId: 'bypass-pr-create',
      agent: cap,
      signal: new AbortController().signal,
    })
    assert.equal(deniedBotPr.isError, true)
    assert.match(JSON.stringify(deniedBotPr), /agent_teams_deliver/)

    const allowed = await runtime.tools.execute({
      name: 'bash',
      arguments: { command: 'git status -sb' },
      callId: 'status-1',
      agent: cap,
      signal: new AbortController().signal,
    })
    assert.equal(allowed.isError, false)
    dispose()
    unregisterActiveTeamSessions([cap.id])
  } finally {
    await runtime.dispose()
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Scenario 6: Commit SHA changed after audit/verdict -> requires re-verification', async () => {
  const { root, repo, baseSha } = await setupGitWithBareRemote('pr145-s6-')
  try {
    const wt = join(root, 'wt')
    git(repo, 'worktree', 'add', '-b', 'agent-teams/s6/t1', wt, baseSha)
    await writeFile(join(wt, 'backend/src/routes/birfaturaFinance.ts'), 'export const unlink = () => "v1";\n', 'utf8')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'v1')
    const sha1 = git(wt, 'rev-parse', 'HEAD')

    // Commit changes AFTER review judged sha1
    await writeFile(join(wt, 'backend/src/routes/birfaturaFinance.ts'), 'export const unlink = () => "v2-unreviewed";\n', 'utf8')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'v2 after review')

    const team = {
      id: 's6', name: 'S6', captainSessionId: 'cap', createdAt: 1, taskSeq: 2,
      repository: { root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha },
      members: [
        { id: 'm1', name: 'backend', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' },
        { id: 'm2', name: 'reviewer', joinedAt: 1, status: 'idle', toolPolicy: 'reviewer' },
      ],
      tasks: [
        {
          id: 't1', subject: 'Impl', kind: 'implementation', status: 'completed', assignee: 'backend', authors: ['backend'],
          dependencies: [], attempt: 1, objective: 'Fix', inScope: ['backend/src/routes/birfaturaFinance.ts'],
          acceptance: ['ok'], verify: ['node -e "process.exit(0)"'],
          changedPaths: ['backend/src/routes/birfaturaFinance.ts'],
          acceptanceResults: [{ criterion: 'ok', status: 'passed' }],
          commandsRun: [{ command: 'node -e "process.exit(0)"', status: 'passed', exitCode: 0, serverVerified: true }],
          repository: {
            root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha,
            worktreeRoot: wt, worktreePath: wt, branch: 'agent-teams/s6/t1',
            headSha: sha1, commitCount: 1, actualChangedPaths: ['backend/src/routes/birfaturaFinance.ts'], auditedAt: Date.now(),
          },
          createdAt: 1, updatedAt: 2,
        },
        {
          id: 't2', subject: 'Review', kind: 'review', status: 'completed', assignee: 'reviewer',
          dependencies: ['t1'], reviewedTaskId: 't1', reviewedAttempt: 1, reviewedHeadSha: sha1,
          verdict: 'pass', objective: 'Review', acceptance: ['ok'],
          acceptanceResults: [{ criterion: 'ok', status: 'passed' }],
          createdAt: 2, updatedAt: 3,
        },
      ],
    }

    const delivery = await deliverTeamWorktree(team, { artifacts: [], expandedScope: [] }, { dryRun: true })
    assert.equal(delivery.ok, false)
    assert.match(delivery.blockers.join(' | '), /HEAD changed after|commitCount|commit count changed/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Scenario 7 & 8: Valid scoped commit + cached verify + independent review + telemetry + budget + message suppression -> PASS', async () => {
  const { root, bare, repo, baseSha } = await setupGitWithBareRemote('pr145-s78-')
  try {
    // Mock DSH sessionProjections for telemetry verification
    const projectionsBySession = new Map()
    const harness = await createToolTestHost(repo, {
      get(key) {
        if (key === 'sessionProjections') {
          return {
            snapshot(session) { return { values: projectionsBySession.get(session) } },
            stateOf(session, key) { return projectionsBySession.get(session)?.[key] },
          }
        }
        return undefined
      },
    })
    registerAgentTeamsTools(harness.regCtx, {
      stateDir: '.agent-teams',
      memberProvider: 'spawn',
      memberMaxDepth: 0,
      maxMembers: 6,
      profiles: {},
      toolPolicies: {},
      budget: { maxTotalTokens: 100000, maxDuplicateStatusMessages: 2, maxStepsPerAttempt: 50 },
    })
    const runtime = await harness.mount()

    const cap = makeAgent('cap-s7', repo)
    const dev = makeAgent('dev-s7', repo, cap.id)
    const rev = makeAgent('rev-s7', repo, cap.id)
    cap.provider = 'nvidia'; cap.model = 'nemotron-120b'
    harness.agents.push(cap, dev, rev)

    projectionsBySession.set(cap.session, {
      tokenUsage: { totals: { uncachedInputTokens: 1200, outputTokens: 300, cacheReadTokens: 4000, cacheWriteTokens: 0 } },
      sessionStats: { turns: 3, steps: 8, llmMs: 1400, toolMs: 250 },
      llmRetry: {},
    })
    projectionsBySession.set(dev.session, {
      tokenUsage: { totals: { uncachedInputTokens: 2000, outputTokens: 500, cacheReadTokens: 6000, cacheWriteTokens: 0 } },
      sessionStats: { turns: 4, steps: 12, llmMs: 2200, toolMs: 400 },
      llmRetry: { provider: { retry: 1, retryId: 'r1' } },
    })

    // Setup team with isolated worktree + valid commit
    const stateRoot = join(repo, '.agent-teams')
    const wt = join(root, 'wt-s7')
    git(repo, 'worktree', 'add', '-b', 'agent-teams/s7/t1', wt, baseSha)
    await writeFile(join(wt, 'backend/src/routes/birfaturaFinance.ts'), 'export const unlink = () => "protected";\n', 'utf8')
    git(wt, 'add', '.')
    git(wt, 'commit', '-m', 'fix(finance): protect records on unlink')
    const headSha = git(wt, 'rev-parse', 'HEAD')

    // Verify runner caching on identical clean SHA
    const verifyCmd = 'node -e "console.log(\'1 passed\')"'
    const firstRun = await runTaskVerifyCommands(wt, [verifyCmd], { headSha, cleanWorktree: true })
    assert.equal(firstRun[0].status, 'passed')
    assert.equal(firstRun[0].cached, false)
    const cachedRun = await runTaskVerifyCommands(wt, [verifyCmd], { headSha, cleanWorktree: true, priorRuns: firstRun })
    assert.equal(cachedRun[0].status, 'passed')
    assert.equal(cachedRun[0].cached, true)

    await createTeamDir(stateRoot, {
      id: 's7',
      name: 'S7 Valid Delivery',
      captainSessionId: cap.id,
      createdAt: Date.now() - 5000,
      phase: 'running',
      taskSeq: 2,
      budget: { maxTotalTokens: 100000, maxDuplicateStatusMessages: 2, maxStepsPerAttempt: 50 },
      repository: { root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha },
      members: [
        { id: dev.id, name: 'backend', provider: 'nvidia', model: 'nemotron-120b', joinedAt: 1, status: 'idle', toolPolicy: 'cursor-delegate' },
        { id: rev.id, name: 'reviewer', provider: 'nvidia', model: 'nemotron-120b', joinedAt: 1, status: 'idle', toolPolicy: 'reviewer' },
      ],
      tasks: [
        {
          id: 't1', subject: 'Implement fix', kind: 'implementation', status: 'in_progress',
          assignee: 'backend', authors: ['backend'], dependencies: [], attempt: 1, attemptId: 'att-dev',
          objective: 'Protect finance record', inScope: ['backend/src/routes/birfaturaFinance.ts'],
          acceptance: ['record preserved'], verify: [verifyCmd],
          repository: { root: repo, workspaceRelative: '', baseRef: 'origin/integration/mtsf', baseSha, worktreeRoot: wt, worktreePath: wt, branch: 'agent-teams/s7/t1' },
          createdAt: 1, updatedAt: 1,
        },
        {
          id: 't2', subject: 'Independent review', kind: 'review', status: 'pending',
          assignee: 'reviewer', dependencies: ['t1'], reviewedTaskId: 't1',
          objective: 'Review fix', acceptance: ['scope and code verified'],
          createdAt: 1, updatedAt: 1,
        },
      ],
    })

    // Duplicate status message suppression (3rd identical-attempt report suppressed)
    for (const msg of ['still working 1', 'still working 2', 'still working 3']) {
      const sent = await runtime.tools.execute({
        name: 'agent_teams_send_message',
        arguments: { to: 'captain', content: msg, source_task_id: 't1', source_attempt_id: 'att-dev' },
        callId: `msg-${msg}`,
        agent: dev,
        signal: new AbortController().signal,
      })
      assert.equal(sent.isError, false)
      if (msg.endsWith('3')) assert.equal(sent.value.delivered, 'suppressed')
    }
    const capInbox = await readMailbox(stateRoot, 's7', 'captain')
    assert.equal(capInbox.length, 2)

    // Complete t1 (server-side verify runs automatically!)
    const t1Done = await runtime.tools.execute({
      name: 'agent_teams_update_task',
      arguments: {
        task_id: 't1', attempt_id: 'att-dev', status: 'completed',
        changedPaths: ['backend/src/routes/birfaturaFinance.ts'],
        acceptanceResults: [{ criterion: 'record preserved', status: 'passed' }],
      },
      callId: 't1-done',
      agent: dev,
      signal: new AbortController().signal,
    })
    assert.equal(t1Done.isError, false, JSON.stringify(t1Done))

    // Claim, start, and complete independent review t2 (member is 'running' during its turn)
    rev.status = 'running'
    const revClaim = await runtime.tools.execute({
      name: 'agent_teams_claim_task', arguments: { task_id: 't2' }, callId: 't2-claim', agent: rev, signal: new AbortController().signal,
    })
    assert.equal(revClaim.isError, false, JSON.stringify(revClaim))
    const t2Prog = await runtime.tools.execute({
      name: 'agent_teams_update_task',
      arguments: { task_id: 't2', attempt_id: revClaim.value.attempt_id, status: 'in_progress' },
      callId: 't2-prog', agent: rev, signal: new AbortController().signal,
    })
    assert.equal(t2Prog.isError, false, JSON.stringify(t2Prog))
    const t2Done = await runtime.tools.execute({
      name: 'agent_teams_update_task',
      arguments: {
        task_id: 't2', attempt_id: revClaim.value.attempt_id, status: 'completed',
        verdict: 'pass',
        acceptanceResults: [{ criterion: 'scope and code verified', status: 'passed' }],
      },
      callId: 't2-done', agent: rev, signal: new AbortController().signal,
    })
    rev.status = 'idle'
    assert.equal(t2Done.isError, false, JSON.stringify(t2Done))

    // Check status telemetry
    const statusRes = await runtime.tools.execute({
      name: 'agent_teams_status', arguments: {}, callId: 'status-check', agent: cap, signal: new AbortController().signal,
    })
    assert.equal(statusRes.isError, false)
    assert.equal(statusRes.value.delivery.ok, true)
    assert.equal(statusRes.value.telemetry.totals.uncached_input_tokens, 3200)
    assert.equal(statusRes.value.telemetry.totals.output_tokens, 800)
    assert.equal(statusRes.value.telemetry.totals.cache_read_tokens, 10000)
    assert.equal(statusRes.value.telemetry.totals.retries, 1)
    assert.ok(statusRes.value.telemetry.totals.wall_clock_ms >= 0)

    // Controlled delivery via agent_teams_deliver pushes exact audited commit to bare remote!
    const deliverRes = await runtime.tools.execute({
      name: 'agent_teams_deliver',
      arguments: { expected_head_sha: headSha },
      callId: 'deliver-real',
      agent: cap,
      signal: new AbortController().signal,
    })
    assert.equal(deliverRes.isError, false, JSON.stringify(deliverRes))
    assert.equal(deliverRes.value.status, 'delivered')
    assert.equal(deliverRes.value.pushed, true)
    assert.equal(deliverRes.value.headSha, headSha)
    const remoteSha = git(bare, 'rev-parse', 'refs/heads/agent-teams/s7/t1')
    assert.equal(remoteSha, headSha)

    // Budget cap enforcement check
    const loaded = await readTeam(stateRoot, 's7')
    loaded.budget = { maxTotalTokens: 100, maxDuplicateStatusMessages: 2, maxStepsPerAttempt: 5 }
    await writeTeam(stateRoot, loaded)
    const overBudget = await runtime.tools.execute({
      name: 'agent_teams_deliver',
      arguments: {},
      callId: 'deliver-over-budget',
      agent: cap,
      signal: new AbortController().signal,
    })
    assert.equal(overBudget.isError, true)
    assert.match(JSON.stringify(overBudget), /budget exceeded/i)

    await runtime.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
