import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises'
import { symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { apply as installAgentTeams } from '../lib/index.js'

import {
  createTeamDir,
  effectiveRuntimeControl,
  findTeamByCaptain,
  findTeamByParticipant,
  initialRunningRuntimeControl,
  isMemberAdmitted,
  isTeamPaused,
  isTeamSuspended,
  isZeroFilledContent,
  PROCESS_RUNTIME_OWNER_ID,
  quarantineZeroFilledTeamFile,
  readTeam,
  writeTeam,
} from '../lib/state.js'
import {
  compactTeamSession,
  computeResumeEligibleMembers,
  pauseTeamWork,
  resumeTeamWork,
  RuntimeControlError,
  sendDirectTeamMessage,
  switchTeamModels,
} from '../lib/runtime-control.js'
import {
  applyMemberModelSwitch,
  effectiveMemberRoute,
  inspectColdCaptainModelRoute,
  installMemberSelectionRuntime,
  listHostModelCatalog,
} from '../lib/members.js'
import { drainMemberChildren, isMaintenanceActivation } from '../lib/harness-compat.js'
import { installTeamScheduler } from '../lib/scheduler.js'
import { readSessionTelemetry } from '../lib/telemetry.js'
import { assembleTeamSnapshot, collectTeamsActivity } from '../lib/snapshot.js'
import { en } from '../lib/client/locales.js'
import {
  collapseFeedMessages,
  contextPressurePercent,
  fetchClientModelCatalog,
  filterReasoningEfforts,
  formatDurationMs,
  formatTokenCount,
  isTeamPaused as isClientTeamPaused,
  isTeamRunning,
  reapplyStagedMemberDraft,
  stalledTaskState,
} from '../lib/client/team-running.js'

const reactUrl = import.meta.resolve('react')
const cssHook = registerHooks({
  resolve(specifier, _context, next) {
    if (specifier.endsWith('.module.css')) {
      return {
        url: `data:text/javascript,${encodeURIComponent('export default new Proxy({}, { get: (_, key) => key })')}`,
        shortCircuit: true,
      }
    }
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        url: `data:text/javascript,${encodeURIComponent(`import React from ${JSON.stringify(reactUrl)}; export const Modal = ({ open, children }) => open ? React.createElement("div", { "data-modal": "true" }, children) : null; export const Menu = () => null`)}`,
        shortCircuit: true,
      }
    }
    return next(specifier, _context)
  },
})
const { RuntimeControls } = await import('../lib/client/RuntimeControls.js')
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
const { CommunicationFeed } = await import('../lib/client/CommunicationFeed.js')
const {
  SessionPanelTeamSection,
  createTeamSessionActivitySource,
} = await import('../lib/client/TeamSessionPanel.js')
const { StagingPlanEditor } = await import('../lib/client/StagingPlanEditor.js')
const { updateActivitySnapshots } = await import('../lib/client/activity-monitor.js')
cssHook.deregister()

const t = (key, values = {}) => en[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))

function makeFakeAgent(id, cwd, options = {}) {
  const cancelCalls = []
  const steerCalls = []
  const modelSelectCalls = []
  let currentModel = options.model ?? { provider: 'deepseek-official', model: 'deepseek-chat' }
  const events = []
  return {
    id,
    status: options.status ?? 'idle',
    options: { provider: currentModel.provider, model: currentModel.model },
    session: {
      header: { cwd, parentSession: options.parentSession, seedLength: 0 },
      events,
      requestHeader: () => ({ config: currentModel }),
      append(type, data) { events.push({ type, data }) },
    },
    model: {
      current: () => currentModel,
      select(next) {
        currentModel = { ...next }
        modelSelectCalls.push(next)
      },
    },
    cancel(cause, opts) {
      cancelCalls.push({ cause, opts })
      this.status = 'idle'
    },
    steer(msg) { steerCalls.push(msg) },
    whenIdle: async () => {},
    cancelCalls,
    steerCalls,
    modelSelectCalls,
  }
}

function makeFakeCtx(agents, overrides = {}) {
  const flushed = []
  const subagentSelectModelCalls = []
  const drained = []
  const resident = new Map()
  const services = new Map([
    ['sessions', { flush: async (session) => { flushed.push(session); return true } }],
    ...Object.entries(overrides.services ?? {}),
  ])
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} },
    get(key) { return services.get(key) },
    agents: {
      get: (id) => agents.find((a) => a.id === id),
      list: () => agents,
    },
    llm: {
      listProviders: () => [
        { id: 'deepseek-official', name: 'DeepSeek' },
        { id: 'openai', name: 'OpenAI' },
      ],
      listModels: async (provider) => {
        if (provider === 'deepseek-official') {
          return [
            { id: 'deepseek-chat', name: 'DeepSeek Chat' },
            { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
          ]
        }
        if (provider === 'openai') {
          return [{ id: 'gpt-5', name: 'GPT-5' }]
        }
        return []
      },
      resolveCallConfig: async ({ provider, model, reasoningEffort }) => {
        if (model === 'invalid-model') throw new Error('unknown model')
        return {
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        }
      },
    },
    subagents: {
      rootOf: (caller) => caller,
      prompt: async () => 'msg',
      manager: {
        resident,
        deliverToMember: async () => 'msg',
        dispose: async (activation) => {
          drained.push(activation.childId)
          resident.delete(activation.childId)
          const live = agents.find((a) => a.id === activation.childId)
          if (live !== undefined) live.status = 'idle'
        },
      },
      ...(overrides.supportsSelectModel !== false ? {
        selectModel: async (childId, selection, authority) => {
          subagentSelectModelCalls.push({ childId, selection, authority })
          return selection
        },
      } : {}),
    },
    flushed,
    subagentSelectModelCalls,
    drained,
    resident,
  }
  return ctx
}

test('full durable lifecycle: pause -> switch captain & member models -> idempotent resume & partial retry', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-rc-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    const captain = makeFakeAgent('captain-1', workspace, { status: 'running' })
    const workerA = makeFakeAgent('child-a', workspace, { parentSession: 'captain-1', status: 'running' })
    const workerB = makeFakeAgent('child-b', workspace, { parentSession: 'captain-1', status: 'running' })
    const ctx = makeFakeCtx([captain, workerA, workerB])
    ctx.resident.set('child-a', { childId: 'child-a', root: captain, ancestors: ['captain-1'] })
    ctx.resident.set('child-b', { childId: 'child-b', root: captain, ancestors: ['captain-1'] })
    // Also place a temporary 0.2.3 maintenance activation that drain must skip!
    ctx.resident.set('child-maint', { childId: 'child-maint', root: captain, ancestors: ['captain-1'], maintenance: true })

    assert.equal(isMaintenanceActivation(ctx.subagents, 'child-maint'), true)
    assert.equal(isMaintenanceActivation(ctx.subagents, 'child-a'), false)

    await createTeamDir(stateRoot, {
      id: 'alpha',
      name: 'Alpha',
      captainSessionId: 'captain-1',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 2,
      members: [
        { id: 'child-a', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'working' },
        { id: 'child-b', name: 'bob', role: 'frontend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'working' },
      ],
      tasks: [
        { id: 't1', subject: 'API', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-a1', createdAt: 1000, updatedAt: 1000 },
        { id: 't2', subject: 'UI', status: 'in_progress', assignee: 'bob', dependencies: [], attempt: 1, attemptId: 'att-b1', createdAt: 1000, updatedAt: 1000 },
      ],
    })

    // 1. Model switching must be rejected while running.
    await assert.rejects(
      () => switchTeamModels({
        ctx,
        selections: { isPendingMember: () => false, withPending: async (_p, _l, _s, op) => op() },
        stateRoot,
        teamId: 'alpha',
        captain,
        members: [{ memberName: 'alice', provider: 'deepseek-official', model: 'deepseek-reasoner' }],
      }),
      (err) => err instanceof RuntimeControlError && err.status === 409,
    )

    // 2. Soft Pause: uses { kind: 'user' } (NEVER 'disposed'), drains active children, preserves tasks & attemptIds!
    const paused = await pauseTeamWork({ ctx, stateRoot, teamId: 'alpha', captain, expectedRevision: 0 })
    assert.equal(paused.ok, true)
    assert.equal(paused.status, 'paused')
    assert.equal(paused.revision, 2)
    assert.ok(captain.cancelCalls.every((c) => c.cause.kind === 'user' && c.opts.keepInbox === true))
    assert.deepEqual(ctx.drained.sort(), ['child-a', 'child-b'])
    assert.equal(ctx.resident.has('child-maint'), true, 'maintenance activation must NOT be drained')

    const afterPause = await readTeam(stateRoot, 'alpha')
    assert.equal(afterPause.tasks[0].status, 'in_progress')
    assert.equal(afterPause.tasks[0].attemptId, 'att-a1')
    assert.equal(isTeamPaused(afterPause), true)

    // 3. Stale expectedRevision returns 409 with latest revision.
    await assert.rejects(
      () => switchTeamModels({
        ctx,
        selections: { isPendingMember: () => false, withPending: async (_p, _l, _s, op) => op() },
        stateRoot,
        teamId: 'alpha',
        captain,
        expectedRevision: 0,
        members: [{ memberName: 'alice', provider: 'deepseek-official', model: 'deepseek-reasoner' }],
      }),
      (err) => err instanceof RuntimeControlError && err.status === 409 && err.revision === 2,
    )

    // 4. Switch captain (session-only) AND member models while paused!
    const switched = await switchTeamModels({
      ctx,
      selections: { isPendingMember: () => false, withPending: async (_p, _l, _s, op) => op() },
      stateRoot,
      teamId: 'alpha',
      captain,
      expectedRevision: paused.revision,
      captainModel: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
      members: [
        { memberName: 'alice', provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      ],
    })
    assert.equal(switched.ok, true)
    assert.equal(switched.revision, 3)
    assert.equal(captain.modelSelectCalls.length, 1)
    assert.equal(captain.modelSelectCalls[0].model, 'deepseek-reasoner')
    assert.equal(ctx.flushed.length, 1)
    assert.equal(ctx.subagentSelectModelCalls.length, 1)
    assert.equal(ctx.subagentSelectModelCalls[0].childId, 'child-a')
    assert.equal(ctx.subagentSelectModelCalls[0].selection.model, 'deepseek-reasoner')

    const afterSwitch = await readTeam(stateRoot, 'alpha')
    const alice = afterSwitch.members.find((m) => m.name === 'alice')
    assert.equal(alice.provider, 'deepseek-official', 'primary route stays immutable for descriptor/initial-selection compat')
    assert.equal(alice.model, 'deepseek-chat')
    assert.equal(alice.activeProvider, 'deepseek-official')
    assert.equal(alice.activeModel, 'deepseek-reasoner')
    assert.equal(alice.activeReasoningEffort, 'high')
    assert.equal(alice.routeSource, 'manual')
    assert.deepEqual(effectiveMemberRoute(alice), {
      provider: 'deepseek-official',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })

    // 5. Partial Resume -> Retry Resume: bob fails first, alice succeeds; on retry alice MUST NOT be double-woken!
    const dispatched = []
    const clearedParks = []
    let failBobOnce = true
    const scheduler = {
      clearParkedAttempt: (id) => { clearedParks.push(id) },
      kickTeam: async () => {},
      kickMember: async () => {},
    }
    const inFlightResumes = new Map()
    const dispatchMember = async (_cap, _tid, memberName, text, _sig, _mode, attemptId) => {
      dispatched.push({ memberName, attemptId, hasNewModel: text.includes('deepseek-reasoner') })
      if (memberName === 'bob' && failBobOnce) {
        failBobOnce = false
        return false
      }
      return true
    }

    const partial = await resumeTeamWork({
      ctx,
      scheduler,
      dispatchMember,
      stateRoot,
      teamId: 'alpha',
      captain,
      expectedRevision: switched.revision,
      requestId: 'req-resume-1',
      inFlightResumes,
    })
    assert.equal(partial.ok, false)
    assert.equal(partial.status, 'partial')
    assert.deepEqual(partial.resumedMembers, ['alice'])
    assert.ok(partial.memberErrors?.bob)
    assert.equal(dispatched.find((d) => d.memberName === 'alice')?.hasNewModel, true)
    assert.equal(dispatched.find((d) => d.memberName === 'alice')?.attemptId, 'att-a1')

    // Retry resume with new requestId after partial failure -> ONLY bob wakes, alice is carried forward!
    const dispatchedCountBeforeRetry = dispatched.length
    const retried = await resumeTeamWork({
      ctx,
      scheduler,
      dispatchMember,
      stateRoot,
      teamId: 'alpha',
      captain,
      expectedRevision: partial.revision,
      requestId: 'req-resume-2',
      inFlightResumes,
    })
    assert.equal(retried.ok, true)
    assert.equal(retried.status, 'running')
    assert.deepEqual(retried.resumedMembers.slice().sort(), ['alice', 'bob'])
    const retryDispatches = dispatched.slice(dispatchedCountBeforeRetry)
    assert.deepEqual(retryDispatches.map((d) => d.memberName), ['bob'])

    // Idempotent replay with same requestId does NOT re-wake anyone!
    const replay = await resumeTeamWork({
      ctx,
      scheduler,
      dispatchMember,
      stateRoot,
      teamId: 'alpha',
      captain,
      requestId: 'req-resume-2',
      inFlightResumes,
    })
    assert.equal(replay.status, 'already_running')
    assert.equal(dispatched.length, dispatchedCountBeforeRetry + 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('restart ownership safety pauses running teams from a previous host process', () => {
  const foreignTeam = {
    phase: 'running',
    createdAt: 1000,
    runtimeControl: {
      status: 'running',
      revision: 4,
      epoch: 2,
      ownerId: 'old-dead-process-uuid',
      updatedAt: 2000,
    },
  }
  assert.equal(isTeamPaused(foreignTeam, PROCESS_RUNTIME_OWNER_ID), true)
  const effective = effectiveRuntimeControl(foreignTeam, PROCESS_RUNTIME_OWNER_ID)
  assert.equal(effective.status, 'paused')
  assert.equal(effective.ownerRestarted, true)
})

test('direct steering while paused performs selective wake and manual compaction guards busy sessions', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-steer-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    const captain = makeFakeAgent('cap-1', workspace)
    const worker = makeFakeAgent('mem-1', workspace, { parentSession: 'cap-1', status: 'idle' })
    const compacted = []
    const ctx = makeFakeCtx([captain, worker], {
      services: {
        compaction: {
          compactNow: async (agent, sig) => {
            sig.throwIfAborted()
            compacted.push(agent.id)
          },
        },
        agentTeams: {
          isEnabled: () => true,
        },
      },
    })
    await createTeamDir(stateRoot, {
      id: 'beta',
      name: 'Beta',
      captainSessionId: 'cap-1',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 1,
      runtimeControl: {
        status: 'paused',
        revision: 1,
        epoch: 1,
        ownerId: PROCESS_RUNTIME_OWNER_ID,
        updatedAt: 1000,
        pausedAt: 1000,
      },
      members: [
        { id: 'mem-1', name: 'alice', role: 'dev', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      ],
      tasks: [
        { id: 't1', subject: 'Work', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt: 1000, updatedAt: 1000 },
      ],
    })

    // Snapshot flags official DSH agent-team coexistence conflict.
    const teamBefore = await readTeam(stateRoot, 'beta')
    const snap = await assembleTeamSnapshot(ctx, stateRoot, 'ws', teamBefore)
    assert.equal(snap.officialAgentTeamConflict, true)
    assert.equal(snap.runtimeControl?.status, 'paused')
    assert.equal(snap.runtimeControl?.resumeEligibleCount, 1)

    // Manual compaction succeeds while idle & flushes.
    const compactRes = await compactTeamSession({ ctx, stateRoot, teamId: 'beta', memberName: 'alice' })
    assert.equal(compactRes.ok, true)
    assert.deepEqual(compacted, ['mem-1'])

    // Manual compaction rejects while working.
    worker.status = 'running'
    await assert.rejects(
      () => compactTeamSession({ ctx, stateRoot, teamId: 'beta', memberName: 'alice' }),
      (err) => err instanceof RuntimeControlError && err.status === 409,
    )
    worker.status = 'idle'

    // Direct steering while paused triggers selective wake (status -> partial).
    const steerRes = await sendDirectTeamMessage({
      ctx,
      dispatchMember: async () => true,
      stateRoot,
      teamId: 'beta',
      captain,
      to: 'alice',
      content: 'Focus on edge cases first',
    })
    assert.equal(steerRes.ok, true)
    assert.equal(steerRes.delivered, true)
    assert.equal(steerRes.selectiveWake, true)
    const afterSteer = await readTeam(stateRoot, 'beta')
    assert.equal(afterSteer.runtimeControl?.status, 'partial')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('zero-filled team.json is detected, rejected with clear diagnostics, and safely quarantined', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-zero-'))
  const stateRoot = join(workspace, '.agent-teams')
  const teamDir = join(stateRoot, 'corrupt')
  const file = join(teamDir, 'team.json')
  try {
    await mkdir(teamDir, { recursive: true })
    await writeFile(file, '\0\0\0\0\0\0\0\0', 'utf8')
    assert.equal(isZeroFilledContent('\0\0\0'), true)
    assert.equal(isZeroFilledContent('{"id":"x"}'), false)
    await assert.rejects(() => readTeam(stateRoot, 'corrupt'), /zero-filled or empty/)
    const backup = await quarantineZeroFilledTeamFile(file)
    assert.ok(backup !== undefined && backup.includes('.zero-filled-'))
    assert.equal(await readTeam(stateRoot, 'corrupt'), undefined)

    // Non-blank corrupted JSON must NEVER be quarantined.
    await writeFile(file, '{"broken": ', 'utf8')
    assert.equal(await quarantineZeroFilledTeamFile(file), undefined)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('telemetry reader collects live and cold DSH projections and host catalog enumerates providers', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-tel-'))
  try {
    const liveAgent = makeFakeAgent('live-1', workspace)
    const ctx = makeFakeCtx([liveAgent], {
      services: {
        sessionProjections: {
          viewOf: (_session, key) => {
            if (key === 'tokenUsage') return { uncachedInputTokens: 1200, outputTokens: 300, cacheReadTokens: 500, cacheWriteTokens: 0 }
            if (key === 'contextPressure') return { projectedTokens: 64000, contextWindow: 128000 }
            if (key === 'sessionStats') return { turns: 3, steps: 7, llmMs: 4200, toolMs: 900 }
            if (key === 'llmRetry') return { active: true, attempt: 2, reason: 'RATE_LIMIT' }
            return undefined
          },
        },
        sessionController: {
          projections: async ({ sessionId }, signal) => sessionId === 'cold-1' && signal instanceof AbortSignal
            ? { values: { tokenUsage: { uncachedInputTokens: 500, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 } } }
            : undefined,
        },
      },
    })
    const liveTel = await readSessionTelemetry(ctx, 'live-1')
    assert.equal(liveTel?.tokenUsage?.uncachedInputTokens, 1200)
    assert.equal(contextPressurePercent(liveTel), 50)
    assert.equal(liveTel?.retry?.active, true)
    assert.equal(liveTel?.retry?.attempt, 2)

    const coldTel = await readSessionTelemetry(ctx, 'cold-1', { allowCold: true })
    assert.equal(coldTel?.tokenUsage?.uncachedInputTokens, 500)

    const catalog = await listHostModelCatalog(ctx)
    assert.equal(catalog.groups.length, 2)
    assert.equal(catalog.groups[0].id, 'deepseek-official')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('client pure helpers & UI components render paused controls, inspector, feed, session panel, and 3-way merge', async () => {
  // Reasoning effort filter hides `off` for deepseek-official unless default
  const filtered = filterReasoningEfforts('deepseek-official', {
    efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
    defaultEffort: 'high',
  })
  assert.deepEqual(filtered.map((e) => e.id), ['high'])
  const keptWhenDefault = filterReasoningEfforts('deepseek-official', {
    efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
    defaultEffort: 'off',
  })
  assert.deepEqual(keptWhenDefault.map((e) => e.id), ['off', 'high'])

  // 3-way staged member merge preserves user edits and adopts untouched remote updates
  const merged = reapplyStagedMemberDraft(
    { role: 'dev', provider: 'p1', model: 'm1', reasoningEffort: '', executionPrompt: 'old' },
    { role: 'dev', provider: 'p2', model: 'm2', reasoningEffort: 'high', executionPrompt: 'old' },
    { role: 'senior dev', provider: 'p1', model: 'm1', reasoningEffort: '', executionPrompt: 'new prompt' },
  )
  assert.deepEqual(merged, {
    role: 'senior dev',
    provider: 'p2',
    model: 'm2',
    reasoningEffort: 'high',
    executionPrompt: 'new prompt',
  })

  // Feed collapsing folds consecutive system notices
  const collapsed = collapseFeedMessages([
    { id: 'parked-attempt:1', from: 'alice', to: 'captain', content: 'Member "alice" is idle with open task t1', ts: 1 },
    { id: 'parked-attempt:2', from: 'alice', to: 'captain', content: 'Member "alice" is idle with open task t1', ts: 2 },
    { id: 'm3', from: 'alice', to: 'captain', content: 'Done t1', ts: 3 },
  ])
  assert.equal(collapsed.length, 2)
  assert.equal(collapsed[0].repeats, 2)
  assert.equal(collapsed[1].category, 'reports')

  // Client model catalog prefers 0.2.3 remote.models.catalog, then 0.2.2 remote.session.modelCatalog
  const from023 = await fetchClientModelCatalog({
    models: { catalog: async () => ({ ok: true, value: { groups: [{ id: 'g1', name: 'G1', models: [{ id: 'm1', name: 'M1' }] }], failures: [] } }) },
  })
  assert.equal(from023.groups[0].id, 'g1')
  const from022 = await fetchClientModelCatalog({
    session: { modelCatalog: async () => ({ groups: [{ id: 'g2', name: 'G2', models: [{ id: 'm2', name: 'M2' }] }], failures: [] }) },
  })
  assert.equal(from022.groups[0].id, 'g2')
  // Cordis proxy throws synchronously when an uninjected property is read; must fall through to HTTP /models.
  const cordisProxy = {
    get models() { throw new Error('cannot get property "remote.models" without inject') },
    get session() { throw new Error('cannot get property "remote.session" without inject') },
  }
  const fromHttp = await fetchClientModelCatalog(cordisProxy, async () => ({
    ok: true,
    status: 200,
    json: async () => ({ groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }] }], failures: [] }),
  }))
  assert.equal(fromHttp.groups[0].id, 'deepseek-official')

  assert.equal(formatTokenCount(12400), '12.4k')
  assert.equal(formatDurationMs(65_000), '1m 5s')

  const pausedTeam = {
    workspace: 'demo',
    teamId: 'alpha',
    name: 'Alpha',
    captainSessionId: 'cap-1',
    captainModel: { provider: 'deepseek-official', model: 'deepseek-chat' },
    phase: 'running',
    officialAgentTeamConflict: true,
    runtimeControl: {
      status: 'paused',
      revision: 3,
      epoch: 1,
      pausedAt: 1000,
      ownerRestarted: true,
      resumeEligibleCount: 1,
    },
    members: [{
      id: 'mem-1', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-reasoner',
      initialProvider: 'deepseek-official', initialModel: 'deepseek-chat', routeSource: 'manual',
      status: 'idle', activity: 'idle', progress: 0, done: 0, total: 1, currentTask: 't1', unread: 0,
      telemetry: {
        tokenUsage: { uncachedInputTokens: 2000, outputTokens: 500, cacheReadTokens: 1000, cacheWriteTokens: 0 },
        contextPressure: { projectedTokens: 100_000, contextWindow: 128_000 },
        stats: { turns: 2, steps: 5, llmMs: 3000, toolMs: 500 },
      },
    }],
    tasks: [{ id: 't1', subject: 'Build API', status: 'in_progress', state: 'running', assignee: 'alice', dependencies: [], depth: 0 }],
    messageCount: 1,
    captainInbox: [],
    messages: [{ id: 'm1', from: 'alice', to: 'captain', content: 'Halfway done', ts: 1000, sourceTaskId: 't1' }],
  }

  assert.equal(isClientTeamPaused(pausedTeam), true)
  assert.equal(isTeamRunning(pausedTeam), false)
  assert.equal(stalledTaskState(pausedTeam.tasks[0], pausedTeam), 'paused')

  const controlsHtml = renderToStaticMarkup(React.createElement(RuntimeControls, { team: pausedTeam, t }))
  assert.match(controlsHtml, /data-runtime-edit-models/)
  assert.match(controlsHtml, /data-runtime-resume/)
  assert.match(controlsHtml, /data-official-team-conflict/)

  const inspectorHtml = renderToStaticMarkup(React.createElement(MemberInspector, {
    team: pausedTeam,
    member: pausedTeam.members[0],
    onClose() {},
    onNavigate() {},
    t,
  }))
  assert.match(inspectorHtml, /data-member-inspector="alice"/)
  assert.match(inspectorHtml, /data-inspector-tokens/)
  assert.match(inspectorHtml, /data-inspector-context/)
  assert.match(inspectorHtml, /data-inspector-compact/)

  const feedHtml = renderToStaticMarkup(React.createElement(CommunicationFeed, {
    messages: pausedTeam.messages,
    t,
  }))
  assert.match(feedHtml, /data-communication-feed/)
  assert.ok(feedHtml.includes('Halfway done'))

  // Session Island activity source and session panel section
  updateActivitySnapshots({ teams: [pausedTeam] })
  const source = createTeamSessionActivitySource(() => 'AgentTeams')
  const observed = source.observe('cap-1')
  assert.equal(observed.getSnapshot()[0].status, 'inactive')

  assert.equal(observed.getSnapshot()[0].text, pausedTeam.name)
  assert.deepEqual(source.observe('unrelated').getSnapshot(), [])

  const panelHtml = renderToStaticMarkup(React.createElement(SessionPanelTeamSection, {
    sessionId: 'cap-1',
    openWorkspace() {},
    t,
  }))
  assert.match(panelHtml, /data-agent-teams-session-panel/)
  updateActivitySnapshots({ teams: [] })
})

test('authenticated HTTP routes enforce auth/403 and execute pause, model switch, message, compact, reassign, resume, archive', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-http-'))
  const stateRoot = join(workspace, '.agent-teams')
  const routes = new Map()
  let simulatedPeer
  let allowRequest = false

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route = routes.get(pathname)
    if (!route) {
      res.writeHead(404)
      res.end()
      return
    }
    Promise.resolve(route.handler(req, res, simulatedPeer)).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(err) }))
    })
  })

  const ctx = new Context()
  const captain = { ...makeFakeAgent('cap-http', workspace, { status: 'running' }), ctx: ctx.extend() }
  const alice = { ...makeFakeAgent('mem-alice', workspace, { parentSession: 'cap-http', status: 'running' }), ctx: ctx.extend() }
  const bob = { ...makeFakeAgent('mem-bob', workspace, { parentSession: 'cap-http', status: 'idle' }), ctx: ctx.extend() }
  const agents = [captain, alice, bob]
  const resident = new Map([
    ['mem-alice', { childId: 'mem-alice', root: captain, ancestors: ['cap-http'] }],
  ])
  const compacted = []
  const promptCalls = []

  ctx.provide('agents', {
    get: (id) => agents.find((a) => a.id === id),
    list: () => agents,
  })
  ctx.provide('sessions', {
    flush: async () => true,
  })
  ctx.provide('tools', {
    register: () => () => {},
    list: () => [],
  })
  ctx.provide('systemPrompt', {
    section: () => () => {},
    getSectionOrder: () => 10,
  })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
    resolveCallConfig: async ({ provider, model, reasoningEffort }) => ({
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }),
  })
  ctx.provide('subagents', {
    rootOf: (caller) => caller,
    prompt: async (parent, childId, text) => {
      promptCalls.push({ parent: parent.id, childId, text })
      return 'msg-ok'
    },
    selectModel: async (_childId, selection) => selection,
    manager: {
      resident,
      deliverToMember: async () => 'msg-ok',
      dispose: async (activation) => {
        resident.delete(activation.childId)
        const live = agents.find((a) => a.id === activation.childId)
        if (live !== undefined) live.status = 'idle'
      },
    },
  })
  ctx.provide('compaction', {
    compactNow: async (agent) => { compacted.push(agent.id) },
  })
  ctx.provide('workspace', {
    list: () => [{ title: 'demo', path: workspace }],
  })
  ctx.provide('connection', {
    requestRejection: () => (allowRequest ? undefined : 401),
  })
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })

  try {
    installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false })
    await createTeamDir(stateRoot, {
      id: 'http-team',
      name: 'HTTP Team',
      captainSessionId: 'cap-http',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 2,
      members: [
        { id: 'mem-alice', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'working' },
        { id: 'mem-bob', name: 'bob', role: 'qa', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      ],
      tasks: [
        { id: 't1', subject: 'Core task', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-1', createdAt: 1000, updatedAt: 1000 },
        { id: 't2', subject: 'Follow-up task', status: 'pending', assignee: 'alice', dependencies: ['t1'], attempt: 0, createdAt: 1000, updatedAt: 1000 },
      ],
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`

    const newRoutes = [
      ['/plugins/dsh-agent-teams/models', 'GET'],
      ['/plugins/dsh-agent-teams/pause', 'POST'],
      ['/plugins/dsh-agent-teams/resume', 'POST'],
      ['/plugins/dsh-agent-teams/member-model', 'POST'],
      ['/plugins/dsh-agent-teams/message', 'POST'],
      ['/plugins/dsh-agent-teams/reassign', 'POST'],
      ['/plugins/dsh-agent-teams/compact', 'POST'],
      ['/plugins/dsh-agent-teams/archive', 'POST'],
    ]

    // 1. All 8 new routes reject unauthenticated requests with 401.
    for (const [path, method] of newRoutes) {
      assert.equal(routes.get(path)?.auth, 'required', `${path} must set auth: 'required'`)
      const res = await fetch(base + path, { method, body: method === 'POST' ? '{}' : undefined })
      assert.equal(res.status, 401, `${path} must reject unauthenticated`)
    }

    // 2. Non-owner peer (0.2.3+ route auth) is rejected with 403.
    simulatedPeer = { principal: { kind: 'guest' } }
    const forbidden = await fetch(base + '/plugins/dsh-agent-teams/models')
    assert.equal(forbidden.status, 403)

    // 3. Admitted owner peer succeeds through full lifecycle!
    simulatedPeer = { principal: { kind: 'owner' } }
    const post = async (path, body) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, json: await res.json() }
    }

    const modelsRes = await fetch(base + '/plugins/dsh-agent-teams/models')
    assert.equal(modelsRes.status, 200)
    const catalog = await modelsRes.json()
    assert.equal(catalog.groups[0].id, 'deepseek-official')

    const pauseRes = await post('/plugins/dsh-agent-teams/pause', {
      sessionId: 'cap-http', teamId: 'http-team', expectedRevision: 0,
    })
    assert.equal(pauseRes.status, 200)
    assert.equal(pauseRes.json.status, 'paused')

    const staleSwitch = await post('/plugins/dsh-agent-teams/member-model', {
      sessionId: 'cap-http',
      teamId: 'http-team',
      expectedRevision: 0,
      members: [{ memberName: 'alice', provider: 'deepseek-official', model: 'deepseek-reasoner' }],
    })
    assert.equal(staleSwitch.status, 409)
    assert.equal(staleSwitch.json.revision, pauseRes.json.revision)

    const switchRes = await post('/plugins/dsh-agent-teams/member-model', {
      sessionId: 'cap-http',
      teamId: 'http-team',
      expectedRevision: pauseRes.json.revision,
      captainModel: { provider: 'deepseek-official', model: 'deepseek-reasoner' },
      members: [{ memberName: 'alice', provider: 'deepseek-official', model: 'deepseek-reasoner' }],
    })
    assert.equal(switchRes.status, 200)
    assert.equal(switchRes.json.captain.model, 'deepseek-reasoner')
    assert.equal(switchRes.json.members[0].model, 'deepseek-reasoner')

    // Compact alice while idle (paused drained alice to idle)
    alice.status = 'idle'
    const compactRes = await post('/plugins/dsh-agent-teams/compact', {
      sessionId: 'cap-http', teamId: 'http-team', memberName: 'alice',
    })
    assert.equal(compactRes.status, 200)
    assert.deepEqual(compacted, ['mem-alice'])

    // Reassign pending task t2 from alice -> bob
    const reassignRes = await post('/plugins/dsh-agent-teams/reassign', {
      sessionId: 'cap-http', teamId: 'http-team', taskId: 't2', assignee: 'bob', reason: 'balance load',
    })
    assert.equal(reassignRes.status, 200)
    assert.equal(reassignRes.json.assignee, 'bob')

    // Direct steering message to alice (triggers selective wake -> partial)
    const msgRes = await post('/plugins/dsh-agent-teams/message', {
      sessionId: 'cap-http', teamId: 'http-team', to: 'alice', content: 'Double check error handling',
    })
    assert.equal(msgRes.status, 200)
    assert.equal(msgRes.json.delivered, true)
    assert.equal(msgRes.json.selectiveWake, true)

    // Resume team explicitly + verify idempotent replay
    const resumeRes = await post('/plugins/dsh-agent-teams/resume', {
      sessionId: 'cap-http', teamId: 'http-team', requestId: 'http-resume-1',
    })
    assert.equal(resumeRes.status, 200)
    assert.equal(resumeRes.json.status, 'running')
    const replayRes = await post('/plugins/dsh-agent-teams/resume', {
      sessionId: 'cap-http', teamId: 'http-team', requestId: 'http-resume-1',
    })
    assert.equal(replayRes.status, 200)
    assert.equal(replayRes.json.status, 'already_running')

    // Archive team cleanly
    const archiveRes = await post('/plugins/dsh-agent-teams/archive', {
      sessionId: 'cap-http', teamId: 'http-team',
    })
    assert.equal(archiveRes.status, 200)
    assert.equal(archiveRes.json.ok, true)
    assert.equal(archiveRes.json.teamId, 'http-team')
    assert.equal(await readTeam(stateRoot, 'http-team'), undefined)
  } finally {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await rm(workspace, { recursive: true, force: true })
  }
})

// ── Review Fix Regression Suite (Bugs 1–9) ───────────────────────────────────

test('Bug 1 (P0): fresh running teams stamp ownerId and partial teams pause safely across process restarts', () => {
  const stamped = initialRunningRuntimeControl(5000, 'owner-process-A')
  assert.equal(stamped.status, 'running')
  assert.equal(stamped.ownerId, 'owner-process-A')

  const freshRunning = { phase: 'running', createdAt: 5000, runtimeControl: stamped }
  // Same process: running & admitted
  assert.equal(isTeamPaused(freshRunning, 'owner-process-A'), false)
  assert.equal(isTeamSuspended(freshRunning, 'owner-process-A'), false)
  assert.equal(isMemberAdmitted(freshRunning, 'alice', 'owner-process-A'), true)
  // Different process (restart): paused safety with ownerRestarted
  assert.equal(isTeamPaused(freshRunning, 'owner-process-B'), true)
  assert.equal(isTeamSuspended(freshRunning, 'owner-process-B'), true)
  assert.equal(isMemberAdmitted(freshRunning, 'alice', 'owner-process-B'), false)
  assert.equal(effectiveRuntimeControl(freshRunning, 'owner-process-B').ownerRestarted, true)

  // Partial team owned by a prior process must ALSO pause safely on restart.
  const partialFromOldOwner = {
    phase: 'running',
    createdAt: 5000,
    runtimeControl: {
      status: 'partial',
      revision: 3,
      epoch: 2,
      ownerId: 'owner-process-A',
      updatedAt: 6000,
      activeMemberNames: ['alice'],
    },
  }
  assert.equal(isTeamPaused(partialFromOldOwner, 'owner-process-B'), true)
  assert.equal(isTeamSuspended(partialFromOldOwner, 'owner-process-B'), true)
  assert.equal(isMemberAdmitted(partialFromOldOwner, 'alice', 'owner-process-B'), false)
  const effectivePartial = effectiveRuntimeControl(partialFromOldOwner, 'owner-process-B')
  assert.equal(effectivePartial.status, 'paused')
  assert.equal(effectivePartial.ownerRestarted, true)
})

test('Bug 2 (P0): cold captain attachment calls sessionController.resolveAgent and never controller.create', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug2-'))
  const stateRoot = join(workspace, '.agent-teams')
  const ctx = new Context()
  const routes = new Map()
  const liveAgents = new Map()
  const createCalls = []
  const resolveCalls = []
  const deliveries = []
  let selectedSubagentModels = []

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = routes.get(url.pathname)
    if (!route) { res.writeHead(404); res.end(); return }
    await route.handler(req, res, { peer: { principal: { kind: 'owner' } } })
  })

  const coldCaptain = makeFakeAgent('cap-cold', workspace, {
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    status: 'idle',
  })

  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('systemPrompt', { section: () => () => {}, getSectionOrder: () => 0 })
  ctx.provide('agents', {
    get: (id) => liveAgents.get(id),
    list: () => [...liveAgents.values()],
  })
  ctx.provide('llm', {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }],
    resolveCallConfig: async (cfg) => ({ provider: cfg.provider, model: cfg.model, ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}) }),
  })
  ctx.provide('subagents', {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    list: () => ['spawn'],
    registerContinuableSetup: () => () => {},
    followup: async (_p, childId, content) => { deliveries.push({ childId, content }); return 'm1' },
    drainContinuableChildren: async () => {},
    selectModel: async (childId, sel, authority) => {
      assert.equal(authority.kind, 'ancestor', 'cold captain must be attached before DSH 0.2.3 subagents.selectModel')
      assert.equal(authority.agent.id, 'cap-cold')
      selectedSubagentModels.push({ childId, sel })
      return sel
    },
  })
  ctx.provide('sessionController', {
    create: async (req) => { createCalls.push(req); throw new Error('controller.create must never be called for an existing captain') },
    resolveAgent: async (sessionId) => {
      resolveCalls.push(sessionId)
      if (sessionId === 'cap-cold') {
        liveAgents.set('cap-cold', coldCaptain)
        return { agent: coldCaptain }
      }
      return { error: new Error('not found') }
    },
  })
  ctx.provide('workspace', { list: () => [{ title: 'demo', path: workspace }] })
  ctx.provide('connection', { requestRejection: () => undefined })
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })

  try {
    installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false })
    await createTeamDir(stateRoot, {
      id: 'cold-team',
      name: 'Cold Captain Team',
      captainSessionId: 'cap-cold',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 1,
      runtimeControl: { status: 'paused', revision: 1, epoch: 1, ownerId: PROCESS_RUNTIME_OWNER_ID, updatedAt: 1000, pausedAt: 1000 },
      members: [
        { id: 'mem-1', name: 'alice', role: 'dev', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      ],
      tasks: [
        { id: 't1', subject: 'Work', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-cold', createdAt: 1000, updatedAt: 1000 },
      ],
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`

    // Bug 5a + Bug 2: switching a spawned member while captain is cold attaches captain via resolveAgent!
    const sw = await fetch(`${base}/plugins/dsh-agent-teams/member-model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'cap-cold',
        teamId: 'cold-team',
        expectedRevision: 1,
        members: [{ memberName: 'alice', provider: 'deepseek-official', model: 'deepseek-reasoner' }],
      }),
    })
    assert.equal(sw.status, 200)
    assert.equal(createCalls.length, 0, 'controller.create must never be called')
    assert.deepEqual(resolveCalls, ['cap-cold'])
    assert.equal(selectedSubagentModels.length, 1)

    // Drop live captain again and test POST /resume with cold captain
    liveAgents.delete('cap-cold')
    const res = await fetch(`${base}/plugins/dsh-agent-teams/resume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'cap-cold', teamId: 'cold-team', expectedRevision: 2, requestId: 'cold-res-1' }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.status, 'running')
    assert.equal(createCalls.length, 0)
    assert.deepEqual(resolveCalls, ['cap-cold', 'cap-cold'])
    assert.equal(deliveries.length, 1, 'post-resume kick must not double-deliver or rotate preserved open attempt')
    const afterResume = await readTeam(stateRoot, 'cold-team')
    assert.equal(afterResume.tasks[0].attemptId, 'att-cold', 'preserved attemptId must survive cold captain resume')
  } finally {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Bug 3 (P1): selective direct wake keeps team scheduler suspended in partial state and only admits woken member', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug3-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    const captain = makeFakeAgent('cap-1', workspace)
    const alice = makeFakeAgent('mem-alice', workspace, { status: 'idle' })
    const bob = makeFakeAgent('mem-bob', workspace, { status: 'idle' })
    const ctx = makeFakeCtx([captain, alice, bob])
    await createTeamDir(stateRoot, {
      id: 'partial-team',
      name: 'Partial Team',
      captainSessionId: 'cap-1',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 2,
      runtimeControl: { status: 'paused', revision: 2, epoch: 1, ownerId: PROCESS_RUNTIME_OWNER_ID, updatedAt: 1000, pausedAt: 1000 },
      members: [
        { id: 'mem-alice', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
        { id: 'mem-bob', name: 'bob', role: 'qa', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      ],
      tasks: [
        { id: 't1', subject: 'Alice task', status: 'in_progress', assignee: 'alice', dependencies: [], attempt: 1, attemptId: 'att-alice-1', createdAt: 1000, updatedAt: 1000 },
        { id: 't2', subject: 'Bob task', status: 'in_progress', assignee: 'bob', dependencies: [], attempt: 1, attemptId: 'att-bob-1', createdAt: 1000, updatedAt: 1000 },
      ],
    })

    const dispatches = []
    const res = await sendDirectTeamMessage({
      ctx,
      dispatchMember: async (_cap, _tid, memberName, _text, _sig, mode, attemptId) => {
        dispatches.push({ memberName, mode, attemptId })
        return true
      },
      stateRoot,
      teamId: 'partial-team',
      captain,
      to: 'alice',
      content: 'Focus on edge case X',
    })
    assert.equal(res.selectiveWake, true)
    assert.equal(res.delivered, true)
    assert.deepEqual(dispatches, [{ memberName: 'alice', mode: 'steer', attemptId: 'att-alice-1' }])

    const after = await readTeam(stateRoot, 'partial-team')
    assert.equal(after.runtimeControl.status, 'partial')
    assert.deepEqual(after.runtimeControl.activeMemberNames, ['alice'])
    // Scheduler MUST treat `partial` as suspended so bob is never auto-woken and alice's attemptId is never rotated!
    assert.equal(isTeamSuspended(after), true)
    assert.equal(isMemberAdmitted(after, 'alice'), true)
    assert.equal(isMemberAdmitted(after, 'bob'), false)
    assert.equal(after.tasks.find(t => t.id === 't1').attemptId, 'att-alice-1')
    assert.equal(after.tasks.find(t => t.id === 't2').attemptId, 'att-bob-1')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Bug 4 (P1): cold member compaction restores in maintenance mode, disposes cleanly, and maps ManualCompactionError', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug4-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    const compacted = []
    let disposedCount = 0
    let maintenanceActiveDuringResume = false
    let throwManualError = null
    let compactResult = { summary: 'ok' }

    const captain = makeFakeAgent('cap-c', workspace, { status: 'idle' })
    // Mount compaction on captain.ctx (matching dsh-web-app preset realm).
    captain.ctx = {
      get: (key) => key === 'compaction' ? {
        compactNow: async (agent) => {
          if (throwManualError) throw throwManualError
          compacted.push(agent.id)
          return compactResult
        },
      } : undefined,
    }
    const coldMemberAgent = makeFakeAgent('mem-cold', workspace, { status: 'idle' })
    let inMaintenance = false
    const selections = {
      isPendingMember: () => false,
      withPending: async (_p, _l, _s, op) => op(),
      withMaintenance: async (childId, op) => {
        assert.equal(childId, 'mem-cold')
        inMaintenance = true
        try { return await op() } finally { inMaintenance = false }
      },
    }
    const ctx = makeFakeCtx([captain]) // NOTE: mem-cold is NOT in ctx.agents (auto-disposed on idle in DSH)
    ctx.agents.resume = async ({ resumeSessionId }) => {
      assert.equal(resumeSessionId, 'mem-cold')
      maintenanceActiveDuringResume = inMaintenance
      return {
        agent: coldMemberAgent,
        dispose: async () => { disposedCount += 1 },
      }
    }

    await createTeamDir(stateRoot, {
      id: 'compact-team',
      name: 'Compact Team',
      captainSessionId: 'cap-c',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 0,
      members: [
        { id: 'mem-cold', name: 'alice', role: 'dev', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      ],
      tasks: [],
    })

    // 1. Cold member compaction succeeds, resolves compaction from captain.ctx, runs in maintenance mode, and disposes handle.
    const ok = await compactTeamSession({ ctx, selections, stateRoot, teamId: 'compact-team', memberName: 'alice' })
    assert.equal(ok.ok, true)
    assert.equal(ok.compacted, true)
    assert.equal(maintenanceActiveDuringResume, true)
    assert.deepEqual(compacted, ['mem-cold'])
    assert.equal(disposedCount, 1)

    // 2. No-op compaction returning null reports compacted: false cleanly.
    compactResult = null
    const noop = await compactTeamSession({ ctx, selections, stateRoot, teamId: 'compact-team', memberName: 'alice' })
    assert.equal(noop.ok, true)
    assert.equal(noop.compacted, false)
    assert.equal(disposedCount, 2)

    // 3. ManualCompactionError maps to 409 (busy/changed) or 400 (summary) instead of HTTP 500, and STILL disposes!
    throwManualError = Object.assign(new Error('agent is busy'), { name: 'ManualCompactionError', code: 'busy' })
    await assert.rejects(
      () => compactTeamSession({ ctx, selections, stateRoot, teamId: 'compact-team', memberName: 'alice' }),
      (err) => err instanceof RuntimeControlError && err.status === 409,
    )
    assert.equal(disposedCount, 3)

    throwManualError = Object.assign(new Error('summary failed'), { name: 'ManualCompactionError', code: 'summary' })
    await assert.rejects(
      () => compactTeamSession({ ctx, selections, stateRoot, teamId: 'compact-team', memberName: 'alice' }),
      (err) => err instanceof RuntimeControlError && err.status === 400,
    )
    assert.equal(disposedCount, 4)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Bug 5 (P1): maintenance timing before resident.set, A->B->A native switch, and cold captain inspect', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug5-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    let createdListener
    const ctx = new Context()
    const resident = new Map()
    ctx.provide('agents', { get: () => undefined, list: () => [] })
    ctx.provide('llm', {
      listProviders: () => [],
      listModels: async () => [],
      resolveCallConfig: async (cfg) => cfg,
    })
    ctx.provide('subagents', {
      rootOf: (a) => a,
      prompt: async () => 'm',
      manager: { deliverToMember: async () => 'm', resident, dispose: async () => {} },
      selectModel: async (childId, nextSel) => {
        // Simulate DSH 0.2.3-alpha.4: agents.resume triggers agent/created BEFORE resident.set!
        const selectedByHook = []
        const child = {
          id: childId,
          status: 'idle',
          session: {
            header: { cwd: workspace, parentSession: 'cap-5' },
            ownEvents: () => [
              { seq: 1, type: 'subagent/descriptor', data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'spawn', label: 'agent-teams:t5:alice' } },
              { seq: 2, type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } },
            ],
          },
          model: { select: (sel) => selectedByHook.push(sel) },
        }
        const childCtx = new Context()
        await createdListener({ agent: child })
        // Because withMaintenance wrapped selectModel, hook MUST NOT overwrite with old route!
        assert.equal(selectedByHook.length, 0, 'maintenance restore must not call nativeModel.select before resident.set')
        void childCtx
        return nextSel
      },
    })
    ctx.on('agent/created', (payload) => { createdListener = payload })

    // Direct test with custom registerContinuableSetup capturing setup callback
    let setupFn
    const fakeSubagents = {
      rootOf: (a) => a,
      prompt: async () => 'm',
      manager: { deliverToMember: async () => 'm', resident, dispose: async () => {} },
      selectModel: async (childId, nextSel) => {
        const selectedByHook = []
        const child = {
          id: childId,
          status: 'idle',
          session: {
            header: { cwd: workspace, parentSession: 'cap-5' },
            ownEvents: () => [
              { seq: 1, type: 'subagent/descriptor', data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'spawn', label: 'agent-teams:t5:alice' } },
              { seq: 2, type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } },
            ],
          },
          model: { select: (sel) => selectedByHook.push(sel) },
        }
        const childCtx = {
          on: () => () => {},
          tools: { restrict: () => () => {} },
          systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
        }
        // Notice: `resident` does NOT have childId yet (matches DSH 0.2.3-alpha.4 manager.ts:1048 vs 1096)!
        const dispose = setupFn(childCtx, child)
        dispose?.()
        assert.equal(selectedByHook.length, 0, 'withMaintenance must prevent old route write before resident.set')
        return nextSel
      },
      registerContinuableSetup: (cb) => {
        setupFn = (cCtx, child) => cb({ ...cCtx, agent: child })
        return () => {}
      },
    }
    const mockCtx = {
      subagents: fakeSubagents,
      agents: { get: () => undefined },
      logger: { warn() {}, debug() {} },
      effect: (fn) => fn(),
      on: () => () => {},
      get: (key) => key === 'sessionController' ? {
        inspect: async () => ({
          events: [
            { type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } },
            { type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' } },
          ],
        }),
      } : undefined,
    }

    await createTeamDir(stateRoot, {
      id: 't5',
      name: 'Team 5',
      captainSessionId: 'cap-5',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 0,
      members: [
        {
          id: 'mem-a',
          name: 'alice',
          role: 'dev',
          provider: 'deepseek-official',
          model: 'deepseek-chat',
          activeProvider: 'deepseek-official',
          activeModel: 'deepseek-reasoner',
          routeSource: 'manual',
          joinedAt: 1000,
          status: 'idle',
        },
      ],
      tasks: [],
    })

    const selections = installMemberSelectionRuntime(mockCtx, '.agent-teams')
    const team = await readTeam(stateRoot, 't5')
    await applyMemberModelSwitch(
      mockCtx,
      selections,
      makeFakeAgent('cap-5', workspace),
      team.members[0],
      { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    )

    // Now test A -> B -> A native user switch preservation on normal cold resume!
    const selectedOnResume = []
    const abaChild = {
      id: 'mem-a',
      status: 'idle',
      session: {
        header: { cwd: workspace, parentSession: 'cap-5' },
        ownEvents: () => [
          { seq: 1, type: 'subagent/descriptor', data: { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'continuable', provider: 'spawn', label: 'agent-teams:t5:alice' } },
          { seq: 2, type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } },
          { seq: 5, type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-reasoner' } },
          // Native DSH user switch back to A (deepseek-chat) at seq 8!
          { seq: 8, type: 'model/selection', data: { provider: 'deepseek-official', model: 'deepseek-chat' } },
        ],
      },
      model: { select: (sel) => selectedOnResume.push(sel) },
    }
    const disposeResume = setupFn({ on: () => () => {} }, abaChild)
    disposeResume?.()
    assert.equal(selectedOnResume.length, 1)
    assert.equal(selectedOnResume[0].model, 'deepseek-chat', 'A->B->A native switch must win over stale team.json route B')

    // Cold captain model route inspection without waking captain
    const coldRoute = await inspectColdCaptainModelRoute(mockCtx, 'cap-5')
    assert.deepEqual(coldRoute, { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
    const snap = await assembleTeamSnapshot(mockCtx, stateRoot, 'demo', team)
    assert.deepEqual(snap.captainModel, { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Harness 0.3 telemetry prefers the bound getProjections method over its deprecated alias', async () => {
  const live = makeFakeAgent('current', '/workspace')
  const sessionProjections = {
    getProjections(session, keys) {
      assert.equal(this, sessionProjections)
      assert.equal(session, live.session)
      assert.ok(keys.includes('sessionStats'))
      return { values: { sessionStats: { turns: 5, steps: 8 } } }
    },
    snapshot() { throw new Error('deprecated') },
  }
  const ctx = makeFakeCtx([live], { services: { sessionProjections } })
  assert.equal((await readSessionTelemetry(ctx, live.id))?.stats?.turns, 5)
})

test('Bug 6 (P1): telemetry reads legacy snapshot() wire views and Record<string, { retry, retryId }> llmRetry state', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug6-'))
  try {
    const live = makeFakeAgent('live-real', workspace)
    let retryState = { 'deepseek-official:rate_limit': { retry: 3, retryId: 'r-3' } }
    const ctx = makeFakeCtx([live], {
      services: {
        sessionProjections: {
          // Older SessionProjectionRegistry with snapshot() and stateOf() only.
          snapshot: (_session, keys) => {
            assert.ok(keys.includes('contextPressure'))
            return {
              asOfSeq: 10,
              values: {
                tokenUsage: { totals: { uncachedInputTokens: 2000, outputTokens: 400, cacheReadTokens: 1000, cacheWriteTokens: 0 } },
                contextPressure: { pressureTokens: 80000, projectedTokens: 45000, contextWindow: 128000 },
                sessionStats: { turns: 4, steps: 9, llmMs: 5100, toolMs: 600 },
              },
            }
          },
          stateOf: (_session, key) => {
            if (key === 'llmRetry') return retryState
            return undefined
          },
        },
      },
    })

    const active = await readSessionTelemetry(ctx, 'live-real')
    assert.equal(active.contextPressure.projectedTokens, 45000)
    assert.equal(active.contextPressure.contextWindow, 128000)
    assert.equal(active.tokenUsage.uncachedInputTokens, 2000)
    assert.deepEqual(active.retry, { active: true, attempt: 3, reason: 'deepseek-official:rate_limit' })

    // Idle empty {} llmRetry map must NOT report active retry.
    retryState = {}
    const idle = await readSessionTelemetry(ctx, 'live-real')
    assert.equal(idle.retry, undefined)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Bug 7 (P1): findTeamByCaptain, findTeamByParticipant, and collectTeamsActivity quarantine zero-filled siblings', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug7-'))
  const stateRoot = join(workspace, '.agent-teams')
  try {
    await mkdir(join(stateRoot, 'crashed-team'), { recursive: true })
    await writeFile(join(stateRoot, 'crashed-team', 'team.json'), '\0\0\0\0\0\0\0\0', 'utf8')
    await createTeamDir(stateRoot, {
      id: 'healthy-team',
      name: 'Healthy Team',
      captainSessionId: 'cap-ok',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 0,
      members: [{ id: 'mem-ok', name: 'alice', role: 'dev', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' }],
      tasks: [],
    })

    // findTeamByCaptain must quarantine crashed-team and still find healthy-team!
    const foundByCap = await findTeamByCaptain(stateRoot, 'cap-ok')
    assert.equal(foundByCap?.id, 'healthy-team')
    assert.equal(await readTeam(stateRoot, 'crashed-team'), undefined)

    // Repeat with another zero-filled sibling via collectTeamsActivity
    await mkdir(join(stateRoot, 'crashed-team-2'), { recursive: true })
    await writeFile(join(stateRoot, 'crashed-team-2', 'team.json'), '   \0\0  ', 'utf8')
    const warnings = []
    const ctx = makeFakeCtx([])
    ctx.logger = { warn: (m) => warnings.push(m), debug() {} }
    const snaps = await collectTeamsActivity(ctx, [{ workspace: 'demo', stateRoot }])
    assert.equal(snaps.length, 1)
    assert.equal(snaps[0].teamId, 'healthy-team')
    assert.equal(await readTeam(stateRoot, 'crashed-team-2'), undefined)
    assert.ok(warnings.some(m => m.includes('quarantined zero-filled')))

    // findTeamByParticipant also quarantines a zero-filled sibling cleanly
    await mkdir(join(stateRoot, 'crashed-team-3'), { recursive: true })
    await writeFile(join(stateRoot, 'crashed-team-3', 'team.json'), '\0\0', 'utf8')
    const foundByMem = await findTeamByParticipant(stateRoot, 'mem-ok')
    assert.equal(foundByMem?.id, 'healthy-team')
    assert.equal(await readTeam(stateRoot, 'crashed-team-3'), undefined)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('Bug 8 (P1): UI reassign retries failed drain cleanly and UI archive cancels live captain before moving files', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-bug8-'))
  const stateRoot = join(workspace, '.agent-teams')
  const ctx = new Context()
  const routes = new Map()
  const liveAgents = new Map()
  let failDrainOnce = true
  const cancelCalls = []
  let drainCalledCount = 0

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const route = routes.get(url.pathname)
    if (!route) { res.writeHead(404); res.end(); return }
    await route.handler(req, res, { peer: { principal: { kind: 'owner' } } })
  })

  const captain = makeFakeAgent('cap-8', workspace, { status: 'running' })
  captain.ctx = ctx
  captain.cancel = (reason, opts) => {
    cancelCalls.push({ reason, opts, phase: drainCalledCount })
    captain.status = 'idle'
  }
  const alice = makeFakeAgent('mem-a8', workspace, { status: 'running' })
  alice.ctx = ctx
  const bob = makeFakeAgent('mem-b8', workspace, { status: 'idle' })
  bob.ctx = ctx
  liveAgents.set(captain.id, captain)
  liveAgents.set(alice.id, alice)
  liveAgents.set(bob.id, bob)

  ctx.provide('tools', { register: () => () => {} })
  ctx.provide('systemPrompt', { section: () => () => {}, getSectionOrder: () => 0 })
  ctx.provide('agents', { get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] })
  ctx.provide('llm', {
    listProviders: () => [],
    listModels: async () => [],
    resolveCallConfig: async (cfg) => cfg,
  })
  ctx.provide('subagents', {
    getProvider: () => ({ prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } }),
    list: () => ['spawn'],
    registerContinuableSetup: () => () => {},
    followup: async () => 'm1',
    drainContinuableChildren: async () => {
      drainCalledCount += 1
      if (failDrainOnce) {
        failDrainOnce = false
        throw new Error('transient drain timeout')
      }
      alice.status = 'idle'
    },
  })
  ctx.provide('workspace', { list: () => [{ title: 'demo', path: workspace }] })
  ctx.provide('connection', { requestRejection: () => undefined })
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })

  try {
    installAgentTeams(ctx, { stateDir: '.agent-teams', slashCommand: false })
    await createTeamDir(stateRoot, {
      id: 'ui-team-8',
      name: 'UI Team 8',
      captainSessionId: 'cap-8',
      createdAt: 1000,
      phase: 'running',
      taskSeq: 1,
      runtimeControl: initialRunningRuntimeControl(1000),
      members: [
        { id: 'mem-a8', name: 'alice', role: 'dev', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'working' },
        { id: 'mem-b8', name: 'bob', role: 'dev', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: 1000, status: 'idle' },
      ],
      tasks: [
        { id: 't1', subject: 'Active task', status: 'in_progress', assignee: 'alice', output: 'partial progress notes', dependencies: [], attempt: 1, attemptId: 'att-8', createdAt: 1000, updatedAt: 1000 },
      ],
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    const post = async (path, body) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, json: await res.json() }
    }

    // 1. First reassign fails drain -> must return 409 (NOT 500) and preserve reassigning + stopping + handoffProgress.
    const first = await post('/plugins/dsh-agent-teams/reassign', {
      sessionId: 'cap-8', teamId: 'ui-team-8', taskId: 't1', assignee: 'bob', reason: 'retry handoff',
    })
    assert.equal(first.status, 409)
    const stuck = await readTeam(stateRoot, 'ui-team-8')
    assert.equal(stuck.tasks[0].reassigning, true)
    assert.equal(stuck.members.find(m => m.name === 'alice').stopping, true)
    assert.equal(stuck.tasks[0].handoffProgress?.text, 'partial progress notes')

    // 2. Retrying the SAME reassign must succeed, clear stopping/reassigning, and assign bob!
    const retry = await post('/plugins/dsh-agent-teams/reassign', {
      sessionId: 'cap-8', teamId: 'ui-team-8', taskId: 't1', assignee: 'bob', reason: 'retry handoff',
    })
    assert.equal(retry.status, 200)
    const recovered = await readTeam(stateRoot, 'ui-team-8')
    assert.equal(recovered.tasks[0].reassigning, false)
    assert.equal(recovered.members.find(m => m.name === 'alice').stopping, undefined)

    // 3. Archiving cancels live captain BEFORE and AFTER member drain!
    captain.status = 'running'
    const drainBeforeArchive = drainCalledCount
    const arch = await post('/plugins/dsh-agent-teams/archive', {
      sessionId: 'cap-8', teamId: 'ui-team-8',
    })
    assert.equal(arch.status, 200)
    assert.ok(cancelCalls.some(c => c.phase === drainBeforeArchive), 'captain must be cancelled before drain')
    assert.ok(cancelCalls.some(c => c.phase > drainBeforeArchive), 'captain must be cancelled again after drain')
    assert.equal(await readTeam(stateRoot, 'ui-team-8'), undefined)
  } finally {
    await ctx.fiber.dispose()
    server.closeAllConnections()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await rm(workspace, { recursive: true, force: true })
  }
})

test('StagingPlanEditor renders per-member checkboxes alongside the batch model bar', () => {
  const stagedTeam = {
    workspace: 'demo',
    teamId: 'staged-1',
    name: 'Staged Demo',
    captainSessionId: 'cap-s',
    phase: 'staged',
    planReviewState: 'awaiting_review',
    members: [
      { id: '', name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', activity: 'idle', progress: 0, done: 0, total: 1, currentTask: '', unread: 0 },
      { id: '', name: 'bob', role: 'qa', provider: 'deepseek-official', model: 'deepseek-chat', activity: 'idle', progress: 0, done: 0, total: 1, currentTask: '', unread: 0 },
    ],
    tasks: [
      { id: 't1', subject: 'Build', status: 'pending', state: 'open', assignee: 'alice', dependencies: [], depth: 0 },
    ],
    messageCount: 0,
    captainInbox: [],
  }
  const fakeDir = {
    store: {
      subscribe: () => () => {},
      getSnapshot: () => ({ status: 'ready', groups: [], failures: [], error: undefined }),
    },
    load: async () => {},
  }
  const html = renderToStaticMarkup(React.createElement(StagingPlanEditor, {
    team: stagedTeam,
    modelDirectory: fakeDir,
    onContinuePlanning: () => {},
    onDiscarded: () => {},
    t: (key) => en[key] ?? key,
  }))
  assert.ok(html.includes('data-staged-batch-models'))
  assert.ok(html.includes('data-plan-member-select="alice"'))
  assert.ok(html.includes('data-plan-member-select="bob"'))
})

test('alias-spelled and canonical workspace spellings share one scheduler member lane', async (t) => {
  // A real junction (NTFS) / directory symlink reproduces the hosted Windows 8.3 alias shape without changing file contents.
  // Primary state stays at the canonical spelling; live status events and scheduler kicks must not create a second lock or queue.
  const workspace = await mkdtemp(join(tmpdir(), 'agent-teams-alias-lane-'))
  const alias = workspace + '-junction'
  symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(async () => {
    try { unlinkSync(alias) } catch {}
    await rm(workspace, { recursive: true, force: true })
  })
  const stateRoot = join(workspace, '.agent-teams')
  const now = Date.now()
  const captain = makeFakeAgent('cap-alias', workspace, { status: 'running' })
  const alice = makeFakeAgent('mem-alice-alias', workspace, { status: 'idle', parentSession: 'cap-alias' })
  const agents = new Map([[captain.id, captain], [alice.id, alice]])
  const listeners = new Map()
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    effect(callback) { return callback() },
    on(name, callback) { listeners.set(name, callback); return () => listeners.delete(name) },
    subagents: { followup: async () => 'notice', drainChildren: async () => {}, rootOf: null },
  }
  await createTeamDir(stateRoot, {
    id: 'alias-team', name: 'Alias Team', captainSessionId: captain.id, createdAt: now, phase: 'running', taskSeq: 1,
    runtimeControl: initialRunningRuntimeControl(now),
    members: [{ id: alice.id, name: 'alice', role: 'backend', provider: 'deepseek-official', model: 'deepseek-chat', joinedAt: now, status: 'working' }],
    tasks: [{ id: 't1', subject: 'Alias work', description: 'Exercise shared scheduler identity', status: 'pending', assignee: 'alice', dependencies: [], attempt: 0, createdAt: now, updatedAt: now }],
  })
  let releaseFirst
  const firstGate = new Promise((resolve) => { releaseFirst = resolve })
  let markFirstStarted
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve })
  const starts = []
  const scheduler = installTeamScheduler(ctx, {
    stateDir: '.agent-teams',
    async dispatch(_captain, _teamId, memberName) {
      const ordinal = starts.push(memberName)
      if (ordinal === 1) {
        markFirstStarted()
        await firstGate
      }
      return true
    },
  })
  // First kick uses the host's alias spelling; it blocks inside dispatch while its member lane is held.
  const first = scheduler.kickMember(alias, 'alias-team', 'alice', captain)
  const startOutcome = await Promise.race([
    firstStarted.then(() => 'started'),
    first.then(() => 'settled-without-dispatch', () => 'rejected'),
    new Promise((resolve) => { const timer = setTimeout(() => resolve('start-timeout'), 3000); timer.unref?.() }),
  ])
  assert.equal(startOutcome, 'started', 'alias kick reaches the one dispatch hook')
  assert.deepEqual(starts, ['alice'])
  const second = scheduler.kickMember(workspace, 'alias-team', 'alice', captain)
  const outcome = await Promise.race([
    second.then(() => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('waiting'), 150)),
  ])
  assert.equal(outcome, 'waiting', 'canonical kick must wait behind an in-flight alias kick')
  assert.deepEqual(starts, ['alice'], 'no second dispatch may enter the same member lane concurrently')
  releaseFirst()
  await Promise.all([first, second])
  assert.deepEqual(starts, ['alice', 'alice'], 'the queued canonical kick runs only after the alias kick releases the lane')
  const stored = await readTeam(stateRoot, 'alias-team')
  assert.equal(stored.tasks[0].status, 'claimed', 'the queued dispatches allocated one durable open attempt in canonical state')
  assert.ok(Number.isInteger(stored.tasks[0].attempt) && stored.tasks[0].attempt >= 1, 'both dispatches were recorded as durable attempts')
  assert.ok(stored.tasks[0].attemptId, 'the durable task attempt is allocated in the canonical state')
})
