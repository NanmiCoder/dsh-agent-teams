/**
 * Real-Harness Mock-LLM E2E driver for AgentTeams runtime controls:
 *   GET /models -> staged plan -> POST /plan approve (ownerId stamped) ->
 *   mid-flight POST /pause (attemptId preserved) -> 409 CAS check ->
 *   POST /member-model (captain + coder + reviewer) ->
 *   POST /message selective wake (partial state keeps reviewer idle) ->
 *   POST /resume + idempotent replay (wire model proof) ->
 *   GET /state telemetry (snapshot() projectedTokens + messages feed) ->
 *   POST /compact (cold unloaded member + idle captain) ->
 *   POST /archive (moved to ?archived=1)
 *
 * Only the LLM adapter is mocked; every DSH runtime service (agents, subagents,
 * sessions, projections, compaction-basic, webserver, auth) and the built
 * `@nanmicoder/dsh-agent-teams` plugin are real.
 */
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'

const events = []
let callSeq = 0

const MODELS = [
  {
    provider: 'runtime-lab',
    id: 'fixture-flash',
    name: 'Fixture Flash',
    context: { contextWindow: 262144 },
    defaultMaxTokens: 8192,
    reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'low' },
  },
  {
    provider: 'runtime-lab',
    id: 'fixture-v4-flash',
    name: 'Fixture V4 Flash',
    context: { contextWindow: 262144 },
    defaultMaxTokens: 8192,
    reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' },
  },
  {
    provider: 'runtime-lab',
    id: 'fixture-v4-pro',
    name: 'Fixture V4 Pro',
    context: { contextWindow: 262144 },
    defaultMaxTokens: 8192,
    reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' },
  },
]

function record(data) {
  const event = { ...data, order: events.length, time: Date.now() }
  events.push(event)
  if (process.env.LAB_TRACE) {
    appendFileSync(process.env.LAB_TRACE, JSON.stringify(event) + '\n')
  }
  return event
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 24 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(name, args) {
  const id = ToolCallId('rc-e2e-' + (++callSeq))
  const arguments_ = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: arguments_ },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: arguments_ } },
    { type: 'usage', usage: { inputTokens: 120, outputTokens: 24 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function waitForAbortOrRelease(gatePromise, signal) {
  if (signal?.aborted) return Promise.resolve('aborted')
  return new Promise((resolve) => {
    const onAbort = () => resolve('aborted')
    signal?.addEventListener('abort', onAbort, { once: true })
    gatePromise.then(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve('released')
    })
  })
}

async function waitFor(predicate, description, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('Timed out waiting for: ' + description)
}

// Deterministic mid-flight gate for coder after claiming t1
let releaseMidFlight
const midFlightGate = new Promise((resolve) => { releaseMidFlight = resolve })
let coderClaimedAndHeld = false
let selectiveWakeHandled = false
const wireRequests = []

class MockRuntimeControlAdapter extends LlmAdapter {
  async listModels() { return MODELS }
  async resolveModel(provider, id) {
    const found = MODELS.find((m) => m.id === id) ?? MODELS[0]
    return { ...found, provider, id: found.id }
  }

  async *stream(options) {
    const system = options.system ?? options.messages
      .filter((m) => m.role === 'system')
      .flatMap((m) => (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text))
      .join('\n')

    // Compaction / title auxiliary calls
    if (options.purpose) {
      record({ event: 'aux-request', purpose: options.purpose, model: options.model, sessionId: options.sessionId })
      yield* textChunks('Compacted summary of previous team conversation turns and completed work.')
      return
    }

    const blocks = options.messages.flatMap((m) => (
      m.role === 'tool'
        ? [{ type: 'tool-result', content: m.content, isError: m.isError, toolCallId: m.toolCallId }]
        : (m.content ?? [])
    ))
    const calls = blocks.filter((b) => b.type === 'tool-call')
    const names = calls.map((b) => b.name)
    const userText = options.messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => (m.content ?? []).filter((b) => b.type === 'text').map((b) => b.text))
      .join('\n')
    const toolText = blocks
      .filter((b) => b.type === 'tool-result')
      .flatMap((b) => (b.content ?? []).filter((c) => c.type === 'text').map((c) => c.text))
      .join('\n')
    const failed = blocks.find((b) => b.type === 'tool-result' && b.isError)
    assert.equal(failed, undefined, 'Mock E2E tool call failed unexpectedly: ' + JSON.stringify(failed))

    const role = system.includes('RC_E2E_CODER')
      ? 'coder'
      : system.includes('RC_E2E_REVIEWER')
        ? 'reviewer'
        : 'captain'

    const wireEntry = {
      sessionId: options.sessionId,
      role,
      model: options.model,
      reasoningEffort: options.reasoningEffort ?? null,
    }
    wireRequests.push(wireEntry)
    record({ event: 'wire-request', ...wireEntry })

    let chunks
    if (role === 'coder') {
      if (!names.includes('agent_teams_claim_task')) {
        chunks = toolCallChunks('agent_teams_claim_task', { task_id: 't1' })
      } else if (!coderClaimedAndHeld) {
        // Hold coder mid-flight right after claim_task so driver can soft-pause cleanly!
        coderClaimedAndHeld = true
        record({ event: 'coder-held-mid-flight', sessionId: options.sessionId })
        const outcome = await waitForAbortOrRelease(midFlightGate, options.signal)
        if (outcome === 'aborted' || options.signal?.aborted) {
          record({ event: 'coder-paused-mid-flight', sessionId: options.sessionId })
          return
        }
        chunks = textChunks('CODER_RELEASED_EARLY')
      } else if (userText.includes('SELECTIVE_WAKE_NOTE') && !selectiveWakeHandled && !userText.includes('[AgentTeams resumed]')) {
        selectiveWakeHandled = true
        record({ event: 'coder-selective-wake-answered', sessionId: options.sessionId, model: options.model })
        chunks = textChunks('Noted selective guidance; keeping t1 open until full resume.')
      } else {
        const attemptId = toolText.match(/attempt_id ([^,\s)]+)/)?.[1]
        assert.ok(attemptId, 'coder must see attempt_id from claim_task')
        // Explicit resume revives the open t1 attempt with a fresh fencing token in the prompt.
        // Member write-backs for a revived attempt must echo that token (v0.3 recovery fence).
        const fencingToken = userText.match(/fencing_token=([A-Za-z0-9_-]+)/)?.[1]
        assert.ok(fencingToken, 'coder must see fencing_token from the resumed prompt')
        const updates = calls.filter((c) => c.name === 'agent_teams_update_task')
        if (updates.length === 0) {
          chunks = toolCallChunks('agent_teams_update_task', { task_id: 't1', status: 'in_progress', attempt_id: attemptId, fencing_token: fencingToken })
        } else if (updates.length === 1) {
          chunks = toolCallChunks('agent_teams_update_task', { task_id: 't1', status: 'completed', output: 'CODER_T1_DONE', attempt_id: attemptId, fencing_token: fencingToken })
        } else if (!names.includes('agent_teams_send_message')) {
          chunks = toolCallChunks('agent_teams_send_message', { to: 'captain', content: 'CODER_REPORT_OK', source_task_id: 't1', source_attempt_id: attemptId, fencing_token: fencingToken })
        } else {
          chunks = textChunks('CODER_FINISHED')
        }
      }
    } else if (role === 'reviewer') {
      if (!names.includes('agent_teams_claim_task')) {
        chunks = toolCallChunks('agent_teams_claim_task', { task_id: 't2' })
      } else {
        const attemptId = toolText.match(/attempt_id ([^,\s)]+)/)?.[1]
        assert.ok(attemptId, 'reviewer must see attempt_id from claim_task')
        const updates = calls.filter((c) => c.name === 'agent_teams_update_task')
        if (updates.length === 0) {
          chunks = toolCallChunks('agent_teams_update_task', { task_id: 't2', status: 'in_progress', attempt_id: attemptId })
        } else if (updates.length === 1) {
          chunks = toolCallChunks('agent_teams_update_task', { task_id: 't2', status: 'completed', output: 'REVIEWER_T2_DONE', attempt_id: attemptId })
        } else if (!names.includes('agent_teams_send_message')) {
          chunks = toolCallChunks('agent_teams_send_message', { to: 'captain', content: 'REVIEWER_REPORT_OK', source_task_id: 't2', source_attempt_id: attemptId })
        } else {
          chunks = textChunks('REVIEWER_FINISHED')
        }
      }
    } else {
      // Captain: create staged team on first turn, then acknowledge subsequent wakes cleanly.
      if (!names.includes('agent_teams_create')) {
        chunks = toolCallChunks('agent_teams_create', {
          name: 'rc-e2e-team',
          description: 'Runtime control mock E2E',
          approval: 'required',
          plan: {
            members: [
              { name: 'coder', role: 'RC_E2E_CODER', executionPrompt: 'RC_E2E_CODER: complete t1.' },
              { name: 'reviewer', role: 'RC_E2E_REVIEWER', executionPrompt: 'RC_E2E_REVIEWER: complete t2.' },
            ],
            tasks: [
              { id: 'impl', subject: 'Implement feature', assignee: 'coder', dependencies: [] },
              { id: 'rev', subject: 'Review feature', assignee: 'reviewer', dependencies: ['impl'] },
            ],
          },
        })
      } else {
        chunks = textChunks('Captain acknowledged update.')
      }
    }

    for (const chunk of chunks) yield chunk
  }
}

export const name = 'runtime-lab-control-e2e'
export const inject = ['llm', 'agents', 'sessions', 'webServer', 'connection', 'workspaceRegistry']

export function apply(ctx) {
  ctx.llm.registerAdapter(['runtime-lab'], new MockRuntimeControlAdapter())
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/',
    auth: 'required',
    handler(req, res) {
      if (typeof ctx.connection.authorizeIndex === 'function' && !ctx.connection.authorizeIndex(req, res)) return
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('Runtime control E2E')
    },
  }))

  void (async () => {
    try {
      await ctx.get('loader').await()
      await ctx.workspaceRegistry.create(process.cwd(), 'Runtime Control E2E')
      const handle = await ctx.agents.create({
        sessionId: 'session-rc-' + randomUUID().slice(0, 8),
        meta: { cwd: process.cwd() },
        agentOptions: { provider: 'runtime-lab', model: 'fixture-flash' },
      })
      ctx.effect(() => () => handle.dispose())
      const captain = handle.agent
      await captain.whenIdle()

      // Establish real authenticated browser cookie
      const baseUrl = `http://127.0.0.1:${ctx.webServer.port}`
      let authUrl
      if (typeof ctx.connection.authenticatedUrl === 'function') {
        authUrl = ctx.connection.authenticatedUrl(baseUrl)
      } else {
        const entries = []
        ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
        authUrl = entries.find((e) => typeof e?.url === 'string')?.url
      }
      assert.ok(authUrl, 'auth provider must supply signed entry URL')
      const auth = await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
      assert.equal(auth.status, 303)
      const cookie = auth.headers.get('set-cookie')?.split(';', 1)[0]
      assert.ok(cookie, 'auth must mint session cookie')

      const apiGet = async (path) => {
        const res = await fetch(baseUrl + path, { headers: { cookie }, signal: AbortSignal.timeout(15000) })
        return { status: res.status, json: await res.json().catch(() => null) }
      }
      const apiPost = async (path, body) => {
        const res = await fetch(baseUrl + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        })
        return { status: res.status, json: await res.json().catch(() => null) }
      }

      // 1. Model catalog
      const catalogRes = await apiGet('/plugins/dsh-agent-teams/models')
      assert.equal(catalogRes.status, 200)
      const labGroup = catalogRes.json.groups.find((g) => g.id === 'runtime-lab')
      assert.ok(labGroup && labGroup.models.length === 3, 'catalog must expose all 3 mock models')

      // 2. Staged plan creation -> Approve (stamps runtimeControl.ownerId)
      captain.followup(createUserMessage({
        content: [{ type: 'text', text: 'Create a staged 2-member AgentTeams plan.' }],
        source: { kind: 'user' },
      }))
      await captain.whenIdle()

      const teamPath = join(process.cwd(), '.agent-teams', 'rc-e2e-team', 'team.json')
      const readDisk = () => JSON.parse(readFileSync(teamPath, 'utf8'))
      const staged = readDisk()
      assert.equal(staged.phase, 'staged')
      assert.equal(staged.members.length, 2)

      const approveRes = await apiPost('/plugins/dsh-agent-teams/plan', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        action: 'approve',
      })
      assert.equal(approveRes.status, 200, JSON.stringify(approveRes.json))
      const afterApprove = readDisk()
      assert.equal(afterApprove.phase, 'running')
      assert.equal(afterApprove.runtimeControl?.status, 'running')
      assert.ok(typeof afterApprove.runtimeControl?.ownerId === 'string' && afterApprove.runtimeControl.ownerId.length > 0)

      // 3. Wait until coder claims t1 and enters the mid-flight gate, then soft-pause!
      await waitFor(() => coderClaimedAndHeld, 'coder to claim t1 and hold mid-flight')
      const beforePause = readDisk()
      const coderSessionId = beforePause.members.find((m) => m.name === 'coder').id
      const attemptIdBeforePause = beforePause.tasks.find((t) => t.id === 't1').attemptId
      assert.ok(coderSessionId && attemptIdBeforePause)

      const pauseRes = await apiPost('/plugins/dsh-agent-teams/pause', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        expectedRevision: 0,
      })
      assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.json))
      assert.equal(pauseRes.json.status, 'paused')
      const pausedRev = pauseRes.json.revision
      const afterPause = readDisk()
      assert.equal(afterPause.tasks.find((t) => t.id === 't1').attemptId, attemptIdBeforePause, 'pause must preserve attemptId')
      assert.equal(afterPause.tasks.find((t) => t.id === 't1').status, 'claimed')

      // 4. Stale revision 409 CAS check + Mid-Pause Model Switch (Captain + Coder + Reviewer)
      const staleRes = await apiPost('/plugins/dsh-agent-teams/member-model', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        expectedRevision: 0,
        members: [{ memberName: 'coder', provider: 'runtime-lab', model: 'fixture-v4-pro' }],
      })
      assert.equal(staleRes.status, 409)
      assert.equal(staleRes.json.revision, pausedRev)

      const switchRes = await apiPost('/plugins/dsh-agent-teams/member-model', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        expectedRevision: pausedRev,
        captainModel: { provider: 'runtime-lab', model: 'fixture-v4-flash' },
        members: [
          { memberName: 'coder', provider: 'runtime-lab', model: 'fixture-v4-pro' },
          { memberName: 'reviewer', provider: 'runtime-lab', model: 'fixture-v4-flash' },
        ],
      })
      assert.equal(switchRes.status, 200, JSON.stringify(switchRes.json))
      const switchedRev = switchRes.json.revision

      // 5. Selective direct wake while paused -> `partial` (keeps reviewer unscheduled & attemptId intact!)
      const msgRes = await apiPost('/plugins/dsh-agent-teams/message', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        to: 'coder',
        content: 'SELECTIVE_WAKE_NOTE: verify edge cases',
      })
      assert.equal(msgRes.status, 200, JSON.stringify(msgRes.json))
      assert.equal(msgRes.json.selectiveWake, true)
      await waitFor(() => selectiveWakeHandled, 'coder to answer selective wake on switched model')
      const afterPartial = readDisk()
      assert.equal(afterPartial.runtimeControl.status, 'partial')
      assert.deepEqual(afterPartial.runtimeControl.activeMemberNames, ['coder'])
      assert.equal(afterPartial.tasks.find((t) => t.id === 't1').attemptId, attemptIdBeforePause, 'selective wake must preserve attemptId')
      assert.equal(afterPartial.members.find((m) => m.name === 'reviewer').id, '', 'reviewer must remain unspawned in partial state')
      const selectiveEvent = events.find((e) => e.event === 'coder-selective-wake-answered')
      assert.equal(selectiveEvent?.model, 'fixture-v4-pro', 'selective wake must already run on newly switched model')

      // Re-pause cleanly before explicit Resume
      const repauseRes = await apiPost('/plugins/dsh-agent-teams/pause', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        expectedRevision: afterPartial.runtimeControl.revision,
      })
      assert.equal(repauseRes.status, 200)
      assert.equal(repauseRes.json.status, 'paused')

      // 6. Explicit Resume + Idempotent Replay -> complete t1 (fixture-v4-pro) & t2 (fixture-v4-flash)
      releaseMidFlight()
      const wireBeforeResume = wireRequests.length
      const reqId = 'rc-e2e-resume-1'
      const resumeRes = await apiPost('/plugins/dsh-agent-teams/resume', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        expectedRevision: repauseRes.json.revision,
        requestId: reqId,
      })
      assert.equal(resumeRes.status, 200, JSON.stringify(resumeRes.json))
      assert.equal(resumeRes.json.status, 'running')

      const replayRes = await apiPost('/plugins/dsh-agent-teams/resume', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        requestId: reqId,
      })
      assert.equal(replayRes.status, 200)
      assert.equal(replayRes.json.status, 'already_running')

      await waitFor(() => {
        const d = readDisk()
        return d.tasks.every((t) => t.status === 'completed') && d.members.every((m) => m.status === 'idle')
      }, 'both tasks to complete after resume')
      await captain.whenIdle()
      // Give continuable subagents a tick to settle & auto-dispose on idle
      await waitFor(() => ctx.agents.get(coderSessionId) === undefined, 'coder continuable activation to auto-dispose to cold state')

      const postResumeWire = wireRequests.slice(wireBeforeResume)
      const coderPost = postResumeWire.filter((r) => r.role === 'coder')
      const reviewerPost = postResumeWire.filter((r) => r.role === 'reviewer')
      const captainPost = postResumeWire.filter((r) => r.role === 'captain')
      assert.ok(coderPost.length > 0 && coderPost.every((r) => r.model === 'fixture-v4-pro' && r.sessionId === coderSessionId), 'coder must continue on fixture-v4-pro with same sessionId')
      assert.ok(reviewerPost.length > 0 && reviewerPost.every((r) => r.model === 'fixture-v4-flash'), 'reviewer must run on fixture-v4-flash')
      assert.ok(captainPost.length > 0 && captainPost.every((r) => r.model === 'fixture-v4-flash'), 'captain must run on fixture-v4-flash')

      // 7. Real telemetry (`sessionProjections.snapshot()` projectedTokens) & messages feed
      const stateRes = await apiGet(`/plugins/dsh-agent-teams/state?session=${encodeURIComponent(captain.id)}`)
      assert.equal(stateRes.status, 200)
      const snap = stateRes.json.teams.find((t) => t.teamId === 'rc-e2e-team')
      assert.ok(snap, 'team snapshot must be present')
      assert.ok((snap.captainTelemetry?.tokenUsage?.outputTokens ?? 0) > 0, 'captain tokenUsage must be non-zero')
      assert.ok((snap.captainTelemetry?.contextPressure?.projectedTokens ?? 0) > 0, 'snapshot() must populate contextPressure.projectedTokens')
      assert.ok(Array.isArray(snap.messages) && snap.messages.length >= 2, 'messages feed must include team traffic')

      // 8. Manual Compaction on BOTH cold/unloaded member `coder` AND idle `captain`!
      assert.equal(ctx.agents.get(coderSessionId), undefined, 'coder must be cold before compacting')
      const coldCompactRes = await apiPost('/plugins/dsh-agent-teams/compact', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        memberName: 'coder',
      })
      assert.equal(coldCompactRes.status, 200, 'cold member compact failed: ' + JSON.stringify(coldCompactRes.json))
      assert.equal(coldCompactRes.json.ok, true)
      assert.equal(ctx.agents.get(coderSessionId), undefined, 'temporary maintenance handle must be disposed after compact')

      const capCompactRes = await apiPost('/plugins/dsh-agent-teams/compact', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
        memberName: 'captain',
      })
      assert.equal(capCompactRes.status, 200, 'captain compact failed: ' + JSON.stringify(capCompactRes.json))
      assert.equal(capCompactRes.json.ok, true)

      // 9. Archive cleanly and verify archived query
      const archiveRes = await apiPost('/plugins/dsh-agent-teams/archive', {
        sessionId: captain.id,
        teamId: 'rc-e2e-team',
      })
      assert.equal(archiveRes.status, 200, JSON.stringify(archiveRes.json))
      const afterArchive = await apiGet(`/plugins/dsh-agent-teams/state?session=${encodeURIComponent(captain.id)}`)
      assert.equal(afterArchive.json.teams.some((t) => t.teamId === 'rc-e2e-team'), false)
      const archivedRes = await apiGet(`/plugins/dsh-agent-teams/state?session=${encodeURIComponent(captain.id)}&archived=1`)
      assert.equal(archivedRes.json.teams.some((t) => t.teamId === 'rc-e2e-team'), true)

      record({ event: 'runtime-control-e2e-passed', switchedRev, wireCount: wireRequests.length })
      process.stdout.write('RUNTIME_CONTROL_E2E_OK\n')
      ctx.get('appExit')(0)
    } catch (error) {
      process.stderr.write(String(error?.stack ?? error) + '\n')
      ctx.get('appExit')(1)
    }
  })()
}
