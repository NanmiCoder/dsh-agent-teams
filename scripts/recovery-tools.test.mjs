// Durable resume integration: real ToolRuntime, captain/admin bridge, member fencing, duplicate-report dedupe.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { createTeamDir, readTeam, readMailbox, writeTeam, initialRunningRuntimeControl, PROCESS_RUNTIME_OWNER_ID } from '../lib/state.js'
const requireTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href)
const noop = () => {}

async function mount(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-recovery-tools-'))
  const stateRoot = join(workspace, '.agent-teams')
  const host = new Context()
  const prompt = host.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await prompt.await()
  const tr = host.plugin(ToolRuntime, { mode: 'native' })
  await tr.await()
  const definitions = [], agents = [], followups = [], cancels = [], steers = [], drained = []
  const pluginCtx = {
    on: () => noop, effect: setup => setup(), logger: { warn: noop, debug: noop, info: noop },
    tools: { register: definition => definitions.push(definition) },
    agents: { get: id => agents.find(agent => agent.id === id), list: () => agents.slice() },
    llm: { async resolveCallConfig(config) { return config }, async listModels() { return [] } },
    subagents: { followup: async (...args) => { followups.push(args); return 'notice-id' }, drainChildren: async (parent, ids) => { drained.push(...ids) }, registerContinuableSetup: () => noop, rootOf: null },
  }
  const runtime = registerAgentTeamsTools(pluginCtx, { stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 0, maxMembers: 8 })
  let owned
  const business = host.plugin({ inject: ['tools'], apply(ctx) { owned = ctx; for (const definition of definitions) ctx.tools.register(definition); ctx.provide('agents', { list: () => agents }) } })
  await business.await()
  const createAgent = (id, status = 'idle') => {
    const events = []
    const agent = { id, status, options: { provider: 'deepseek-official', model: 'deepseek-chat' },
      session: { id, header: { cwd: workspace, seedLength: 0 }, events, inheritedEventCount: 0, get seq() { return events.length }, snapshotEvents: () => events.slice(), eventAt: index => events[index], requestHeader: () => ({ config: { provider: 'deepseek-official', model: 'deepseek-chat' } }), append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event } },
      cancel(cause, opts) { cancels.push({ id, cause, opts }); this.status = 'idle' }, steer(message) { steers.push({ id, message }) }, whenIdle: async () => {},
    }
    agent.ctx = createScope(owned, agent).ctx
    agents.push(agent)
    return agent
  }
  let seq = 0
  const executeTool = (agent, name, args) => host.tools.execute({ name: 'agent_teams_' + name, arguments: args, callId: 'rec-' + (++seq), agent, signal: new AbortController().signal })
  const now = Date.now()
  const captain = createAgent('captain-1', 'running')
  const alice = createAgent('child-a', 'running')
  await createTeamDir(stateRoot, { id: 'alpha', name: 'Alpha', captainSessionId: captain.id, createdAt: now, phase: 'running', taskSeq: 2,
    runtimeControl: { ...initialRunningRuntimeControl(now), ownerId: 'dead-process-before-restart', revision: 7, epoch: 4 },
    members: [{ id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: 'working' }],
    tasks: [
      { id: 't1', subject: 'Recover first task', kind: 'work', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 2, attemptId: 'att-live', handoffId: 'handoff-live', createdAt: now, updatedAt: now },
      { id: 't2', subject: 'Report second task', kind: 'work', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-live-2', handoffId: 'handoff-live-2', createdAt: now, updatedAt: now },
    ] })
  t.after(() => rm(workspace, { recursive: true, force: true }))
  return { workspace, stateRoot, runtime, captain, alice, executeTool, followups, cancels, steers, drained }
}

test('explicit resume rotates fencing tokens in real tools; stale writes and duplicate reports are rejected', async (t) => {
  const f = await mount(t)
  const first = await f.runtime.resumeTeam({ workspace: f.workspace, teamId: 'alpha', expectedRevision: 7, requestId: 'tool-resume-1' })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(f.cancels.length, 0, 'resume must not cancel a resident member')
  let disk = await readTeam(f.stateRoot, 'alpha')
  assert.equal(disk.runtimeControl.status, 'running')
  assert.equal(disk.runtimeControl.ownerId, PROCESS_RUNTIME_OWNER_ID)
  assert.ok(disk.runtimeControl.epoch > 4)
  assert.ok(disk.runtimeControl.resume?.taskFencingTokens?.t1, JSON.stringify(disk.runtimeControl) + ' members=' + JSON.stringify(disk.members))
  const token1 = disk.runtimeControl.resume.taskFencingTokens.t1.token
  assert.ok(token1)
  assert.equal(disk.tasks[0].attemptId, 'att-live')
  assert.equal(disk.tasks[0].attempt, 2, 'recovery preserves attempt count')
  assert.equal(f.cancels.length + f.steers.filter(x => x.id === 'child-a').length + f.followups.filter(x => x[1] === 'child-a').length, 1, 'one recovery delivery')
  for (const bad of [{}, { fencing_token: 'forged-token' }]) {
    const rejected = await f.executeTool(f.alice, 'update_task', { task_id: 't1', status: 'completed', attempt_id: 'att-live', output: 'late result', ...bad })
    assert.equal(rejected.isError, true, JSON.stringify(rejected))
    assert.match(rejected.error.message, /fencing_token/)
  }
  assert.equal((await readTeam(f.stateRoot, 'alpha')).tasks[0].status, 'in_progress')
  // A second process dies during recovery. Replaying the stale prompt's token cannot write.
  const revision = disk.runtimeControl.revision
  disk.runtimeControl = { ...disk.runtimeControl, status: 'resuming', ownerId: 'dead-process-mid-resume', revision: revision + 1, resume: { ...disk.runtimeControl.resume, requestId: 'dead-in-flight', requestedAt: Date.now() } }
  await writeTeam(f.stateRoot, disk)
  const second = await f.runtime.resumeTeam({ workspace: f.workspace, teamId: 'alpha', expectedRevision: revision + 1, requestId: 'tool-resume-2' })
  assert.equal(second.ok, true, JSON.stringify(second))
  disk = await readTeam(f.stateRoot, 'alpha')
  const token1New = disk.runtimeControl.resume.taskFencingTokens.t1.token
  assert.ok(token1New !== token1, 'second recovery rotates the token')
  assert.equal(disk.runtimeControl.resume.taskFencingTokens.t1.attemptId, 'att-live')
  assert.equal((await readTeam(f.stateRoot, 'alpha')).runtimeControl.resume.requestId, 'tool-resume-2')
  assert.equal(disk.tasks[0].attemptId, 'att-live')
  assert.equal(disk.tasks[0].attempt, 2)
  const stale = await f.executeTool(f.alice, 'update_task', { task_id: 't1', status: 'completed', attempt_id: 'att-live', output: 'superseded work', fencing_token: token1 })
  assert.equal(stale.isError, true, JSON.stringify(stale))
  assert.match(stale.error.message, /stale fencing_token/)
  assert.equal((await readTeam(f.stateRoot, 'alpha')).tasks[0].status, 'in_progress')
  const completed = await f.executeTool(f.alice, 'update_task', { task_id: 't1', status: 'completed', attempt_id: 'att-live', output: 'Recovered result', fencing_token: token1New })
  assert.equal(completed.isError, false, JSON.stringify(completed))
  assert.equal(completed.value.status, 'completed')
  disk = await readTeam(f.stateRoot, 'alpha')
  assert.equal(disk.tasks[0].status, 'completed')
  assert.equal(disk.tasks[0].output, 'Recovered result')
  assert.equal(disk.tasks[0].attemptId, 'att-live', 'finishing writes does not discard the audit handle')
  const report = { to: 'captain', content: 'Recovered report from the revived attempt', source_task_id: 't1', source_attempt_id: 'att-live' }
  const staleReport = await f.executeTool(f.alice, 'send_message', { ...report, fencing_token: token1 })
  assert.equal(staleReport.isError, true, JSON.stringify(staleReport))
  assert.match(staleReport.error.message, /stale fencing_token/)
  assert.equal((await readMailbox(f.stateRoot, 'alpha', 'captain')).length, 0)
  const sent = await f.executeTool(f.alice, 'send_message', { ...report, fencing_token: token1New })
  assert.equal(sent.isError, false, JSON.stringify(sent))
  assert.notEqual(sent.value.delivered, 'duplicate')
  const before = (await readMailbox(f.stateRoot, 'alpha', 'captain')).length
  assert.equal(before, 1)
  const duplicate = await f.executeTool(f.alice, 'send_message', { ...report, fencing_token: token1New })
  assert.equal(duplicate.isError, false, JSON.stringify(duplicate))
  assert.equal(duplicate.value.delivered, 'duplicate')
  const after = await readMailbox(f.stateRoot, 'alpha', 'captain')
  assert.equal(after.length, before, 'duplicate report must not append a second mailbox entry')
  assert.equal(after.filter(m => m.content === report.content).length, 1)
})
