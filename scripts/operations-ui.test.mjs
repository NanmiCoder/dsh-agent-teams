import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en, zh } from '../lib/client/locales.js'

const reactUrl = import.meta.resolve('react')
const primitives = [
  `import React from ${JSON.stringify(reactUrl)}`,
  'export const Modal = (props) => {',
  '  if (props.open === false) return null',
  '  return React.createElement("div", { role: "dialog", "aria-modal": "true", "aria-label": props.title, "data-test-modal": "true" },',
  '    React.createElement("h2", null, props.title),',
  '    props.description ? React.createElement("p", { "data-test-dialog-description": "true" }, props.description) : null,',
  '    React.createElement("div", { className: props.contentClassName }, props.children),',
  '    props.footer ? React.createElement("div", { "data-test-modal-footer": "true" }, props.footer) : null)',
  '}',
  'export const Menu = () => null',
].join('\n')
const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = primitives
    return source === undefined ? next(specifier, context) : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})
const ops = await import('../lib/client/runtime-operations.js')
const rops = await import('../lib/client/RuntimeOperations.js')
const { MemberBudgetCard, WorktreeCard, TeamOperations, MemberOperations } = rops
const { MemberInspector } = await import('../lib/client/MemberInspector.js')
const { TeamSection } = await import('../lib/client/ActivityPanel.js')
hook.deregister()

const translate = (dict) => (key, values = {}) => {
  assert.ok(Object.hasOwn(dict, key), `missing locale key ${key}`)
  return dict[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}
const t = translate(en)
const tz = translate(zh)
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0)
const iso = '2026-12-30T12:00:00.000Z'
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) })

const budgetMember = (overrides = {}) => ({
  memberId: 'mem-alice', taskId: 't2', phase: 'active', terminal: false, epoch: 1, state: 'ok', reasons: [], exhaustedReasons: [], warningReasons: [],
  budget: { maxTokens: 150000, maxCostUsd: 5, maxWallTimeMs: 3600000, stallTimeoutMs: 600000, stallGraceMs: 30000, warningRatio: 0.8 },
  usage: { totalTokens: 85000, tokensByCategory: { input: 50000, output: 20000, cacheRead: 10000, cacheWrite: 5000 }, byModel: { 'model-a': { totalTokens: 85000, tokensByCategory: { input: 50000, output: 20000, cacheRead: 10000, cacheWrite: 5000 } } }, eventCount: 12, duplicateEventsIgnored: 1, lastModel: 'model-a' },
  cost: { kind: 'estimate', estimatedUsd: 1.25, exactUsd: '1.25000000', limitUsd: 5, complete: true, unpricedTokens: 0 },
  timing: { startedAtMs: NOW - 600000, observedAtMs: NOW, wallTimeMs: 600000, lastProgressAtMs: NOW - 120000, sinceLastProgressMs: 120000, lastHeartbeatAtMs: NOW - 2000, sinceLastHeartbeatMs: 2000, terminalAtMs: null },
  ...overrides,
})
const budgets = () => {
  const alice = budgetMember({ state: 'warning', reasons: ['token'], warningReasons: ['token'] })
  const bob = budgetMember({
    memberId: 'mem-bob', taskId: 't3',
    budget: { maxTokens: null, maxCostUsd: null, maxWallTimeMs: null, stallTimeoutMs: null, stallGraceMs: 0, warningRatio: 0.8 },
    usage: { totalTokens: 12500, tokensByCategory: { input: 8000, output: 3000, cacheRead: 1000, cacheWrite: 500 }, byModel: {}, eventCount: 3, duplicateEventsIgnored: 0, lastModel: null },
    cost: { kind: 'estimate', estimatedUsd: null, exactUsd: null, limitUsd: null, complete: false, unpricedTokens: 12500 },
    timing: { startedAtMs: NOW - 45000, observedAtMs: NOW, wallTimeMs: 45000, lastProgressAtMs: NOW - 5000, sinceLastProgressMs: 5000, lastHeartbeatAtMs: null, sinceLastHeartbeatMs: null, terminalAtMs: null },
  })
  const carol = budgetMember({
    memberId: 'mem-carol', taskId: 't4', state: 'exhausted', reasons: ['cost', 'stalled'], exhaustedReasons: ['cost', 'stalled'], warningReasons: ['token'],
    budget: { maxTokens: 200000, maxCostUsd: 2, maxWallTimeMs: null, stallTimeoutMs: 120000, stallGraceMs: 30000, warningRatio: 0.75 },
    usage: { totalTokens: 185000, tokensByCategory: { input: 100000, output: 60000, cacheRead: 20000, cacheWrite: 5000 }, byModel: {}, eventCount: 22, duplicateEventsIgnored: 0, lastModel: 'model-b' },
    cost: { kind: 'estimate', estimatedUsd: 2.5, exactUsd: '2.5', limitUsd: 2, complete: false, unpricedTokens: 1500 },
    timing: { startedAtMs: NOW - 900000, observedAtMs: NOW, wallTimeMs: 900000, lastProgressAtMs: NOW - 210000, sinceLastProgressMs: 210000, lastHeartbeatAtMs: null, sinceLastHeartbeatMs: null, terminalAtMs: null },
  })
  return {
    configured: true, generatedAtMs: NOW,
    governance: {
      nowMs: NOW, members: [alice, bob, carol], summary: { ok: 1, warning: 1, exhausted: 1, terminal: 0 },
      actions: [{ id: 'stop-carol-1', kind: 'stop_member', scope: 'member', target: { memberId: 'mem-carol', taskId: 't4' }, reasons: ['cost', 'stalled'], proposedAtMs: NOW - 5000, summary: 'internal proposal summary should not be rendered' }],
    },
    enforcement: { intervalMs: 5000, lastTickAtMs: NOW - 1000, lastTickError: 'Clock skew; upstream said Bearer abcdef123456', executedActionIds: ['stop-carol-1'], actionErrors: { 'stop-old-2': 'Failed with api_key=super-secret-value' } },
  }
}
const branch = (id, memberId, name, taskId, overrides = {}) => ({
  version: 1, id, memberId, name, taskId, repositoryRoot: '/private/host/repo', gitCommonDir: '/private/host/repo/.git', path: '/private/host/worktrees/' + id,
  branch: 'agent-teams/' + id, branchRef: 'refs/heads/agent-teams/' + id, branchPrefix: 'agent-teams/', baseCommit: 'base1111111', headCommit: 'head2222222', state: 'ready', createdAt: iso, updatedAt: iso,
  checkpoints: [{ commit: 'secret-checkpoint-body' }], integrations: [], ...overrides,
})
const status = (id, overrides = {}) => {
  const changes = Array.from({ length: 10 }, (_, index) => ({
    path: index === 9 ? 'src/conflicted.ts' : 'docs/guide-' + (index + 1) + '.md', indexStatus: index === 0 ? 'M' : ' ', workTreeStatus: index === 1 ? 'M' : ' ',
    staged: index === 0, unstaged: index === 1 || index === 9, untracked: index === 2 || index === 3, conflicted: index === 9,
  }))
  return {
    worktreeId: id, memberId: 'owner-key', branch: 'agent-teams/' + id, branchRef: 'refs/heads/agent-teams/' + id, path: '/private/host/worktrees/' + id, repositoryRoot: '/private/host/repo', state: 'ready',
    baseCommit: 'base1111111', headCommit: 'head2222222', aheadOfBase: 3, clean: false, staged: ['docs/guide-1.md'], unstaged: ['docs/guide-2.md', 'src/conflicted.ts'], untracked: ['docs/guide-3.md', 'docs/guide-4.md'], conflicted: ['src/conflicted.ts'], changedFiles: changes.map(change => change.path), changes, ...overrides,
  }
}
const operations = () => ({
  version: 1, teamId: 'team-release', generatedAtMs: NOW, secretHostContext: 'must not survive parsing',
  budgets: budgets(),
  worktrees: {
    enabled: true, selection: 'all', selectedMembers: ['alice', 'bob', 'carol'], enabledInRepository: true,
    recovery: { checkedAt: iso, entries: [{ worktreeId: 'wt-alice', memberId: 'owner-key', stateBefore: 'ready', stateAfter: 'ready', action: 'none', issues: [] }, { worktreeId: 'wt-bob', memberId: 'owner-key-bob', stateBefore: 'provisioning', stateAfter: 'failed', action: 'marked_failed', issues: ['stale provisioning record'] }] },
    entries: [
      { record: branch('wt-alice', 'owner-key', 'alice', 't2', { integrations: [{ at: '2026-12-29T10:00:00.000Z', targetBranch: 'main', previousTargetCommit: 'abc0000', sourceCommit: 'abc1111', newTargetCommit: 'abc9999', strategy: 'fast_forward' }] }), memberName: 'alice', status: status('wt-alice') },
      { record: branch('wt-bob', 'owner-key-bob', 'bob', 't3', { state: 'provisioning', headCommit: null, updatedAt: iso }), memberName: 'bob', status: null },
      { record: branch('wt-carol', 'owner-key-carol', 'carol', 't4', { state: 'ready', lastError: 'status read failed token=raw-secret-value' }), memberName: 'carol', status: null, statusError: { code: 'worktree_missing', message: 'raw host error Bearer abcdef123456' } },
    ],
  },
})
const auditEvents = () => [
  { version: 1, id: 'audit-secret-id', ts: '2026-12-30T11:58:00.000Z', type: 'tool_denied', mode: 'standard', teamId: 'team-release', memberName: 'alice', sessionId: 'captain-secret-session', callId: 'call-secret-id', tool: 'shell', risk: 'shell', approvalRequired: true, code: 'denied', reason: 'Blocked tool using Bearer abcdef123456 and api_key=super-secret-value', toolArguments: { command: 'echo raw-secret-args' }, resultText: 'raw-secret-output' },
  { version: 1, id: 'audit-2', ts: '2026-12-30T11:57:00.000Z', type: 'tool_allowed', mode: 'standard', teamId: 'other-team', memberName: 'bob', sessionId: 'captain-secret-session', callId: 'call-2', tool: 'fs.write', risk: 'filesystem_write', approvalRequired: false },
  { version: 1, id: 'audit-3', ts: '2026-12-30T11:56:00.000Z', type: 'approval_requested', mode: 'standard', memberName: 'alice', tool: 'exec', risk: 'code_execution', approvalRequired: true, reason: 'Approval requested before running a command' },
  { version: 1, id: 'bad-date', ts: 'not-a-date', type: 'tool_allowed', memberName: 'alice', tool: 'x' },
  { version: 1, id: 'bad-type', ts: iso, type: 'made_up', memberName: 'alice', tool: 'x' },
]
const security = (overrides = {}) => ({
  ok: true, mode: 'standard', hardened: false,
  sandbox: { status: 'available', runner: 'host-sandbox', enforcement: 'full', sandboxServiceMounted: true, sandboxPolicyServiceMounted: true, filesystemConfinementAvailable: true, shellConfinementAvailable: true, configuredMemberMode: 'workspace-write', guarantees: 'Filesystem confinement applies to selected team members.', note: 'Host reports a workspace-scoped sandbox.' },
  audit: { retention: 'In-memory ring buffer for the last 500 team events', events: auditEvents(), stored: 3, truncated: false, teamOnly: true },
  limitations: ['OS sandbox is enforced by the host, not by this dashboard.', 'Live approval wait state is not exposed.'], extraHostData: 'must not survive parsing', ...overrides,
})
const parsedOps = () => ops.parseOperationsSnapshot(operations())
const parsedSecurity = (overrides = {}) => ops.parseSecuritySnapshot(security(overrides))

const team = () => ({
  workspace: 'release-workspace', teamId: 'team-release', captainSessionId: 'captain-session', name: 'Release Crew', goal: 'Ship safely',
  phase: 'running', halted: false, runtimeControl: { status: 'running', revision: 3, epoch: 1 },
  members: [
    { id: 'mem-alice', name: 'alice', role: 'engineer', status: 'working', activity: 'working', progress: 1, done: 2, total: 4, currentTask: 't2', unread: 0 },
    { id: 'mem-bob', name: 'bob', role: 'reviewer', status: 'idle', activity: 'idle', progress: 0, done: 0, total: 1, currentTask: 't3', unread: 0 },
    { id: 'mem-carol', name: 'carol', role: 'tester', status: 'working', activity: 'working', progress: 0, done: 1, total: 3, currentTask: 't4', unread: 0 },
  ],
  tasks: [{ id: 't2', subject: 'Implement integration', status: 'in_progress', state: 'running', assignee: 'alice', dependencies: [], depth: 0 }],
  messageCount: 1, captainInbox: [], messages: [], archived: false,
})
const resource = (data, overrides = {}) => ({ data, error: null, loading: false, refresh() {}, ...overrides })
const err = (code, status) => new ops.OperationsRequestError(code, status)
const controller = (overrides = {}) => ({
  active: true, scopeKey: 'captain-session|team-release', operations: resource(parsedOps()), security: resource(parsedSecurity()),
  refreshOperations() {}, refreshSecurity() {}, refreshAll() {}, ...overrides,
})
const renderBudget = (record, props = {}) => renderToStaticMarkup(React.createElement(MemberBudgetCard, { record, name: 'alice', t, ...props }))
const renderWorktree = (entry, dict = en, extra = {}) => renderToStaticMarkup(React.createElement(WorktreeCard, { entry, sessionId: 'captain-session', teamId: 'team-release', controller: controller(), t: translate(dict), ...extra }))
const renderTeam = (ctrl = controller(), dict = en) => renderToStaticMarkup(React.createElement(TeamOperations, { team: team(), controller: ctrl, t: translate(dict) }))
const renderMember = (name, ctrl = controller(), dict = en) => renderToStaticMarkup(React.createElement(MemberOperations, { member: team().members.find(member => member.name === name), sessionId: 'captain-session', teamId: 'team-release', controller: ctrl, t: translate(dict) }))

test('operations snapshot parser keeps budget, worktree and recovery facts while dropping host paths and raw prose', () => {
  const parsed = parsedOps()
  assert.equal(parsed.version, 1)
  assert.equal(parsed.teamId, 'team-release')
  assert.equal(parsed.generatedAtMs, NOW)
  assert.equal(parsed.budgets.configured, true)
  assert.equal(parsed.budgets.members.length, 3)
  assert.deepEqual(parsed.budgets.summary, { ok: 1, warning: 1, exhausted: 1, terminal: 0 })
  const alice = parsed.budgets.members[0]
  assert.equal(alice.memberId, 'mem-alice')
  assert.equal(alice.state, 'warning')
  assert.deepEqual(alice.warningReasons, ['token'])
  assert.equal(alice.usage.totalTokens, 85000)
  assert.equal(alice.usage.inputTokens, 50000)
  assert.equal(alice.cost.estimatedUsd, 1.25)
  assert.equal(alice.cost.complete, true)
  assert.equal(parsed.budgets.members[1].cost.estimatedUsd, null)
  assert.equal(parsed.budgets.members[1].cost.complete, false)
  assert.equal(parsed.budgets.members[2].exhaustedReasons.includes('stalled'), true)
  assert.equal(parsed.budgets.proposals.length, 1)
  assert.equal(parsed.budgets.proposals[0].memberId, 'mem-carol')
  assert.deepEqual(parsed.budgets.proposals[0].reasons, ['cost', 'stalled'])
  assert.equal(parsed.budgets.enforcement.intervalMs, 5000)
  assert.equal(parsed.budgets.lastTickAtMs, undefined)
  assert.equal(parsed.budgets.enforcement.lastTickAtMs, NOW - 1000)
  assert.equal(parsed.budgets.enforcement.actionErrors[0].id, 'stop-old-2')
  assert.equal(parsed.worktrees.enabled, true)
  assert.equal(parsed.worktrees.enabledInRepository, true)
  assert.equal(parsed.worktrees.selection, 'all')
  assert.deepEqual(parsed.worktrees.recovery, { checkedAt: iso, entries: 2, issues: 1 })
  const wtAlice = parsed.worktrees.entries[0]
  assert.equal(wtAlice.record.name, 'alice')
  assert.equal(wtAlice.status.changedFiles.length, 10)
  assert.equal(wtAlice.status.stagedCount, 1)
  assert.equal(wtAlice.status.unstagedCount, 2)
  assert.equal(wtAlice.status.untrackedCount, 2)
  assert.deepEqual(wtAlice.status.conflicted, ['src/conflicted.ts'])
  assert.equal(wtAlice.status.changes[9].conflicted, true)
  assert.equal(wtAlice.record.integrations[0].strategy, 'fast_forward')
  assert.equal(wtAlice.statusErrorCode, null)
  assert.equal(parsed.worktrees.entries[1].status, null)
  assert.equal(parsed.worktrees.entries[1].record.headCommit, null)
  assert.equal(parsed.worktrees.entries[2].statusErrorCode, 'worktree_missing')
  const serialized = JSON.stringify(parsed)
  for (const secret of ['/private/host', 'secret-checkpoint-body', 'must not survive parsing', 'raw host error', 'raw-secret-value', 'abcdef123456', 'super-secret-value', 'internal proposal summary', 'secretHostContext', 'repositoryRoot', 'branchRef']) {
    assert.ok(!serialized.includes(secret), 'parser retained ' + secret)
  }
})

test('operations snapshot parser rejects malformed envelopes, enums and numeric ranges', () => {
  const refused = (raw) => {
    assert.throws(() => ops.parseOperationsSnapshot(raw), (error) => error instanceof ops.OperationsRequestError && error.code === 'invalid_response')
  }
  const variants = [
    raw => raw.version = 2,
    raw => raw.budgets = null,
    raw => raw.budgets.configured = 'yes',
    raw => raw.budgets.governance.members = {},
    raw => raw.budgets.governance.summary.ok = -1,
    raw => raw.budgets.governance.members[0].state = 'critical',
    raw => raw.budgets.governance.members[0].budget.warningRatio = 1,
    raw => raw.budgets.governance.members[0].budget.warningRatio = 0,
    raw => raw.budgets.governance.members[0].usage.totalTokens = -1,
    raw => raw.budgets.governance.members[0].usage.tokensByCategory.input = 'many',
    raw => raw.budgets.governance.members[0].cost.kind = 'exact',
    raw => raw.budgets.governance.members[0].cost.estimatedUsd = -2,
    raw => raw.budgets.governance.members[0].timing.wallTimeMs = NaN,
    raw => raw.budgets.governance.actions[0].kind = 'cleanup',
    raw => raw.budgets.governance.actions[0].scope = 'team',
    raw => raw.budgets.enforcement.actionErrors['x'] = 7,
    raw => raw.budgets.enforcement.executedActionIds = 'stop-carol-1',
    raw => raw.worktrees.enabled = 'true',
    raw => raw.worktrees.selection = 'some',
    raw => raw.worktrees.entries[0].record.headCommit = undefined,
    raw => raw.worktrees.entries[0].record.state = 'running',
    raw => raw.worktrees.entries[0].record.integrations[0].strategy = 'rebase',
    raw => raw.worktrees.entries[0].status.clean = 'yes',
    raw => raw.worktrees.entries[0].status.changes[0].staged = 1,
    raw => raw.worktrees.entries[0].status.changedFiles = 'README.md',
    raw => raw.worktrees.recovery.entries = 'two',
    raw => raw.worktrees.recovery.checkedAt = null,
  ]
  for (const mutate of variants) {
    const raw = operations()
    mutate(raw)
    refused(raw)
  }
  for (const raw of [null, [], 'snapshot', { ...operations(), version: '1' }]) refused(raw)
  // A host error code is sanitized to a bounded machine code, and its raw message is never retained.
  const sanitized = operations()
  sanitized.worktrees.entries[1].statusError = { code: 'not a safe code!', message: 'Bearer abcdef123456' }
  assert.equal(ops.parseOperationsSnapshot(sanitized).worktrees.entries[1].statusErrorCode, 'unknown_error')
})

test('read wrappers only GET their documented routes with scoped params and no-store', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return response(url.startsWith(ops.OPERATIONS_ROUTE) ? operations() : security())
  }
  const parsed = await ops.fetchOperationsSnapshot({ sessionId: 'cap-1', teamId: 'team-release', fetchImpl })
  assert.equal(parsed.budgets.members[0].usage.totalTokens, 85000)
  await ops.fetchSecuritySnapshot({ sessionId: 'cap-1', teamId: 'team-release', limit: 999, fetchImpl })
  await ops.fetchSecuritySnapshot({ sessionId: 'cap-1', teamId: 'team-release', limit: 0, fetchImpl })
  await ops.fetchSecuritySnapshot({ sessionId: 'cap-1', teamId: 'team-release', limit: 3.9, fetchImpl })
  assert.equal(calls.length, 4)
  assert.equal(calls[0].url, '/plugins/dsh-agent-teams/operations?sessionId=cap-1&teamId=team-release')
  assert.equal(calls[1].url, '/plugins/dsh-agent-teams/security?sessionId=cap-1&teamId=team-release&limit=500')
  assert.equal(calls[2].url, '/plugins/dsh-agent-teams/security?sessionId=cap-1&teamId=team-release&limit=1')
  assert.equal(calls[3].url, '/plugins/dsh-agent-teams/security?sessionId=cap-1&teamId=team-release&limit=3')
  for (const call of calls) {
    assert.equal(call.init.method, 'GET')
    assert.equal(call.init.body, undefined)
    assert.equal(call.init.cache, 'no-store')
  }
})

const planBase = () => ({
  worktreeId: 'wt-alice', memberId: 'mem-alice', sourceBranch: 'agent-teams/wt-alice', sourceRef: 'refs/heads/agent-teams/wt-alice', sourceCommit: 'head2222222',
  targetBranch: 'main', targetRef: 'refs/heads/main', targetCommit: 'base1111111', targetCheckedOut: false, status: 'fast_forward', conflicts: [], fastForwardCommit: 'head2222222', applicable: true,
  targetWorktreePath: '/private/host/main', mergeTree: 'raw-merge-tree-object',
})
const planWith = async (overrides = {}) => ops.postPlanIntegration({ sessionId: 'cap-1', teamId: 'team-release', worktreeId: 'wt-alice', target: '  main  ', fetchImpl: async () => response({ ...planBase(), ...overrides }) })
const integrationInput = (expected, extra = {}) => ({ sessionId: 'cap-1', teamId: 'team-release', worktreeId: 'wt-alice', target: expected.targetBranch, expectedTargetCommit: expected.targetCommit, expected, ...extra })
const fetchResult = (body, status = 200) => async () => response(body, status)

test('integration planning accepts only consistent plans and trims the target before posting', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return response({ ...planBase(), targetCheckedOut: true, applicable: false, reason: 'target_checked_out' })
  }
  const blocked = await ops.postPlanIntegration({ sessionId: 'cap-1', teamId: 'team-release', worktreeId: 'wt-alice', target: '  main  ', fetchImpl })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, ops.OPERATIONS_ROUTE)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.cache, 'no-store')
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'cap-1', teamId: 'team-release', action: 'plan_integration', worktreeId: 'wt-alice', target: 'main' })
  assert.equal(blocked.status, 'fast_forward')
  assert.equal(blocked.applicable, false)
  assert.equal(blocked.reason, 'target_checked_out')
  assert.ok(!('targetWorktreePath' in blocked) && !('mergeTree' in blocked))
  const up = await planWith({ status: 'up_to_date', applicable: true, fastForwardCommit: 'head2222222' })
  assert.equal(up.status, 'up_to_date')
  assert.equal(up.applicable, true)
  assert.ok(!('reason' in up))
  const merge = await planWith({ status: 'merge', applicable: true, fastForwardCommit: null })
  assert.equal(merge.status, 'merge')
  assert.equal(merge.fastForwardCommit, null)
  const conflict = await planWith({ status: 'conflict', applicable: false, reason: 'conflict', conflicts: ['src/a.ts', 'docs/b.md'], fastForwardCommit: null })
  assert.deepEqual(conflict.conflicts, ['src/a.ts', 'docs/b.md'])
  assert.equal(conflict.applicable, false)
  const invalid = [
    { applicable: true, reason: 'conflict' },
    { applicable: false, reason: undefined },
    { status: 'merge', targetCheckedOut: true, applicable: true, reason: undefined },
    { status: 'conflict', applicable: false, reason: 'conflict', conflicts: 'src/a.ts' },
    { status: 'rebase', applicable: true, reason: undefined },
    { worktreeId: 8 },
  ]
  for (const overrides of invalid) {
    await assert.rejects(() => planWith(overrides), (error) => error instanceof ops.OperationsRequestError && error.code === 'invalid_response')
  }
})

test('integration confirmation pins the reviewed target commit and accepts only matching receipts', async () => {
  const plan = await planWith()
  const applied = { ...planBase(), applied: true, previousTargetCommit: 'base1111111', newTargetCommit: 'merged444444', strategy: 'merge' }
  // A receipt must report the same strategy as the reviewed plan's status; a fast-forward plan cannot turn into a merge receipt.
  await assert.rejects(() => ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: fetchResult(applied) }), (error) => error.code === 'invalid_response')
  const fast = { ...planBase(), applied: true, previousTargetCommit: 'base1111111', newTargetCommit: 'fast4444444', strategy: 'fast_forward' }
  const calls = []
  const receipt = await ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: async (url, init) => { calls.push({ url, init }); return response(fast) } })
  assert.equal(receipt.applied, true)
  assert.equal(receipt.previousTargetCommit, 'base1111111')
  assert.equal(receipt.newTargetCommit, 'fast4444444')
  assert.equal(receipt.strategy, 'fast_forward')
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].init.body), { sessionId: 'cap-1', teamId: 'team-release', action: 'integrate', worktreeId: 'wt-alice', target: 'main', expectedTargetCommit: 'base1111111' })
  const mismatchOk = { ...planBase(), applied: true, previousTargetCommit: 'base1111111' }
  const mismatch = { ...fast, sourceCommit: 'different' }
  await assert.rejects(() => ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: fetchResult(mismatch) }), (error) => error.code === 'invalid_response')
  await assert.rejects(() => ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: fetchResult({ ...applied, newTargetCommit: undefined }) }), (error) => error.code === 'invalid_response')
  await assert.rejects(() => ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: fetchResult(mismatchOk) }), (error) => error.code === 'invalid_response')
  const noChange = await ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: fetchResult({ ...planBase(), status: 'conflict', applicable: false, reason: 'conflict', conflicts: ['src/a.ts'], applied: false, previousTargetCommit: 'base1111111' }) })
  assert.equal(noChange.applied, false)
  assert.equal(noChange.status, 'conflict')
  assert.ok(!('newTargetCommit' in noChange) && !('strategy' in noChange))
  await assert.rejects(() => ops.postIntegrateWorktree({ ...integrationInput(plan), fetchImpl: fetchResult({ ...planBase(), applied: false, previousTargetCommit: 'base1111111', strategy: 'fast_forward' }) }), (error) => error.code === 'invalid_response')
})

test('operations transport maps failures to bounded machine codes and never surfaces server prose', async () => {
  const rejected = async (fetchImpl) => {
    try { await ops.postPlanIntegration({ sessionId: 'cap-1', teamId: 'team-release', worktreeId: 'wt-alice', target: 'main', fetchImpl }); assert.fail('expected rejection') } catch (error) { assert.ok(error instanceof ops.OperationsRequestError); return error }
  }
  const conflict = await rejected(fetchResult({ error: 'raw secret host diagnostics', code: 'target_changed' }, 409))
  assert.equal(conflict.code, 'target_changed')
  assert.equal(conflict.status, 409)
  assert.ok(!conflict.message.includes('raw secret'))
  const upstream = await rejected(fetchResult({ error: 'Bearer abcdef123456', code: 'Bearer raw-code' }, 503))
  assert.equal(upstream.code, 'http_error')
  assert.equal(upstream.status, 503)
  assert.equal((await rejected(async () => { throw new TypeError('connect ECONNREFUSED 127.0.0.1 secret') })).code, 'network')
  assert.equal((await rejected(async () => response('{not json', 200))).code, 'invalid_response')
  assert.equal((await rejected(async () => response('', 200))).code, 'invalid_response')
  assert.equal((await rejected(fetchResult({ ...planBase(), applicable: false }))).code, 'invalid_response')
  const raw = await rejected(fetchResult({ ok: false, error: 'raw' }, 400))
  assert.equal(raw.code, 'http_error')
  assert.equal(raw.status, 400)
  for (const [code, status, expected] of [['network', undefined, true], ['invalid_response', undefined, true], ['internal_error', undefined, true], ['http_error', undefined, true], ['git_command_failed', 422, true], ['target_update_failed', 500, true], ['http_error', 502, true], ['target_changed', 409, false], ['source_moved', 409, false], ['worktree_dirty', 409, false], ['unsupported_git', 422, false], ['worktree_not_found', 404, false]]) {
    assert.equal(ops.operationsErrorIsAmbiguous(code, status), expected, code + '/' + status)
  }
  assert.equal(ops.validateIntegrationTarget('   '), 'targetRequired')
  assert.equal(ops.validateIntegrationTarget('a'.repeat(257)), 'targetTooLong')
  assert.equal(ops.validateIntegrationTarget('a'.repeat(256)), null)
  assert.equal(ops.validateIntegrationTarget('main\nnext'), 'targetControlCharacters')
  assert.equal(ops.validateIntegrationTarget('release/v1.0'), null)
})

test('audit parser strips identifiers and raw content, re-redacts text and skips unusable rows', () => {
  const parsed = parsedSecurity()
  assert.equal(parsed.mode, 'standard')
  assert.equal(parsed.hardened, false)
  assert.equal(parsed.audit.teamOnly, true)
  assert.equal(parsed.audit.stored, 3)
  assert.equal(parsed.audit.events.length, 3)
  const [denied, allowed, requested] = parsed.audit.events
  assert.equal(denied.type, 'tool_denied')
  assert.equal(denied.ts, '2026-12-30T11:58:00.000Z')
  assert.equal(denied.memberName, 'alice')
  assert.equal(denied.tool, 'shell')
  assert.equal(denied.risk, 'shell')
  assert.equal(denied.approvalRequired, true)
  assert.equal(denied.code, 'denied')
  assert.ok(denied.reason.includes('Bearer [redacted]'))
  assert.ok(denied.reason.includes('api_key=[redacted]'))
  assert.equal(allowed.memberName, 'bob')
  assert.equal(allowed.approvalRequired, false)
  assert.equal(requested.type, 'approval_requested')
  assert.deepEqual(parsed.limitations, ['OS sandbox is enforced by the host, not by this dashboard.', 'Live approval wait state is not exposed.'])
  const serialized = JSON.stringify(parsed)
  for (const secret of ['audit-secret-id', 'captain-secret-session', 'call-secret-id', 'abcdef123456', 'super-secret-value', 'raw-secret-args', 'raw-secret-output', 'toolArguments', 'resultText', 'must not survive parsing', 'extraHostData', 'secretHostContext', 'sessionId', 'version', 'teamId', 'callId', 'id"']) {
    assert.ok(!serialized.includes(secret), 'audit parser retained ' + secret)
  }
  for (const bad of [security({ hardened: true }), security({ mode: 'hardened', hardened: false }), security({ ok: false }), security({ mode: 'permissive' }), security({ audit: { ...security().audit, teamOnly: false } }), security({ sandbox: { ...security().sandbox, status: 'maybe' } }), security({ sandbox: { ...security().sandbox, configuredMemberMode: 'root' } }), security({ limitations: [7] }), security({ audit: { ...security().audit, stored: -1 } })]) {
    assert.throws(() => ops.parseSecuritySnapshot(bad), (error) => error instanceof ops.OperationsRequestError && error.code === 'invalid_response')
  }
})

test('formatters stay exact, localized and honest about missing prices and stale states', () => {
  assert.equal(ops.formatOperationsCount(1234567), '1,234,567')
  assert.equal(ops.formatOperationsCount(-5), '0')
  assert.equal(ops.formatOperationsCount(NaN), '0')
  assert.equal(ops.formatOperationsDuration(NaN), '0ms')
  assert.equal(ops.formatOperationsDuration(0), '0ms')
  assert.equal(ops.formatOperationsDuration(999), '999ms')
  assert.equal(ops.formatOperationsDuration(1500), '1.5s')
  assert.equal(ops.formatOperationsDuration(90000), '1m 30s')
  assert.equal(ops.formatOperationsDuration(3600000), '1h')
  assert.equal(ops.formatOperationsDuration(3660000), '1h 1m')
  assert.equal(ops.formatOperationsDuration(90000000), '1d 1h')
  assert.equal(ops.formatOperationsDuration(86400000), '1d')
  assert.equal(ops.formatOperationsTime(NOW), '2026-12-30 12:00:00 UTC')
  assert.equal(ops.formatOperationsTime('not a date'), '')
  assert.equal(ops.formatOperationsTime(null), '')
  assert.equal(ops.formatEstimatedUsd({ estimatedUsd: null, exactUsd: null }), null)
  assert.equal(ops.formatEstimatedUsd({ estimatedUsd: null, exactUsd: '1.23' }), null)
  assert.equal(ops.formatEstimatedUsd({ estimatedUsd: 0.123456789, exactUsd: null }), '$0.12345679')
  assert.equal(ops.formatEstimatedUsd({ estimatedUsd: 12.34, exactUsd: '12.3400' }), '$12.34')
  assert.equal(ops.formatEstimatedUsd({ estimatedUsd: 1234.5, exactUsd: '1234.50000100' }), '$1,234.500001')
  assert.equal(ops.budgetPercent(50, 100), 50)
  assert.equal(ops.budgetPercent(250, 100), 250)
  assert.equal(ops.budgetPercent(50, null), null)
  assert.equal(ops.budgetPercent(50, 0), null)
  assert.equal(ops.sandboxWarningKind({ status: 'error', enforcement: 'full', configuredMemberMode: 'read-only' }), 'error')
  assert.equal(ops.sandboxWarningKind({ status: 'unavailable', enforcement: 'full', configuredMemberMode: 'read-only' }), 'unavailable')
  assert.equal(ops.sandboxWarningKind({ status: 'available', enforcement: 'partial', configuredMemberMode: 'read-only' }), 'partial')
  assert.equal(ops.sandboxWarningKind({ status: 'available', enforcement: null, configuredMemberMode: 'read-only' }), 'partial')
  assert.equal(ops.sandboxWarningKind({ status: 'available', enforcement: 'full', configuredMemberMode: 'danger-full-access' }), 'danger')
  assert.equal(ops.sandboxWarningKind({ status: 'available', enforcement: 'full', configuredMemberMode: 'workspace-write' }), 'none')
  const parsed = parsedOps()
  const sec = parsedSecurity()
  assert.equal(ops.memberBudgetRecord(undefined, 'mem-alice'), undefined)
  assert.equal(ops.memberBudgetRecord(parsed.budgets, 'missing'), undefined)
  assert.equal(ops.memberBudgetRecord(parsed.budgets, 'mem-carol').state, 'exhausted')
  assert.equal(ops.memberBudgetRecord(parsed.budgets, ''), undefined)
  assert.equal(ops.worktreeEntriesForMember(parsed.worktrees, 'alice').length, 1)
  assert.equal(ops.worktreeEntriesForMember(parsed.worktrees, 'nobody').length, 0)
  assert.equal(ops.worktreeEntriesForMember(undefined, 'alice').length, 0)
  assert.equal(ops.auditEventsForMember(sec.audit.events, 'alice').length, 2)
  assert.equal(ops.auditEventsForMember(sec.audit.events, 'bob').length, 1)
  for (const dict of [en, zh]) {
    const local = translate(dict)
    assert.ok(local('ops.error.target_changed').length > 10)
    assert.ok(local('ops.error.network').length > 10)
    assert.ok(ops.formatOperationsError(local, { code: 'target_changed', status: 409 }).length > 10)
    assert.ok(ops.formatOperationsError(local, { code: 'unknown_code', status: 418 }).length > 8)
    const warningAt = local('ops.budget.warningAt', { percent: '80' })
    assert.ok(warningAt.includes('80') && !warningAt.includes('{percent}'))
  }
  const zhRepaired = tz('ops.error.target_changed')
  assert.notEqual(zhRepaired, en['ops.error.target_changed'])
  assert.ok(/目标分支/.test(zhRepaired))
  const confirmZh = tz('ops.integrate.confirmHint', { target: 'main' })
  assert.ok(confirmZh.includes('main') && confirmZh.includes('不会推送') && confirmZh !== en['ops.integrate.confirmHint'])
})

test('EN and ZH operations catalogs have identical keys and placeholders', () => {
  const keys = Object.keys(en).filter(key => key.startsWith('ops.'))
  assert.ok(keys.length >= 250)
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', 'missing ZH key ' + key)
    assert.deepEqual([...en[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(), [...zh[key].matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(), 'placeholder mismatch ' + key)
    assert.ok(en[key].trim().length > 0 && zh[key].trim().length > 0)
  }
})

test('budget card reports warning, exhausted and estimated reasons without inventing prices or stop outcomes', () => {
  const parsed = parsedOps()
  const [alice, bob, carol] = parsed.budgets.members
  const warning = renderBudget(alice, { name: 'alice' })
  assert.ok(warning.includes('data-budget-member="mem-alice"'))
  assert.ok(warning.includes('data-budget-state="warning"'))
  assert.ok(warning.includes('Resources for alice'))
  assert.ok(warning.includes(en['ops.budget.warningReasons'].replace('{reasons}', 'tokens')))
  assert.ok(warning.includes('85,000'))
  assert.ok(warning.includes('aria-label="Tokens" aria-valuemin="0" aria-valuemax="100" aria-valuenow="57" aria-valuetext="85,000 / 150,000 (57%)"'))
  assert.ok(warning.includes('$1.25'))
  assert.ok(warning.includes('aria-label="Estimated cost" aria-valuemin="0" aria-valuemax="100" aria-valuenow="25" aria-valuetext="$1.25 / $5 (25%)"'))
  assert.ok(warning.includes(en['ops.budget.costComplete']))
  assert.ok(warning.includes('data-budget-wall="true">10m<'))
  assert.ok(warning.includes('aria-label="Wall time" aria-valuemin="0" aria-valuemax="100" aria-valuenow="17" aria-valuetext="10m / 1h (17%)"'))
  assert.ok(warning.includes('Last heartbeat: 2.0s ago'))
  assert.ok(warning.includes('Stall timeout 10m, grace 30.0s'))
  assert.ok(warning.includes(en['ops.budget.warningAt'].replace('{percent}', '80')))
  assert.ok(!warning.includes('data-budget-governor-note'))
  assert.ok(!warning.includes('data-budget-stop-attempted-member'))
  assert.ok(!warning.includes('data-budget-finalized'))

  const honest = renderBudget(bob, { name: 'bob' })
  assert.ok(honest.includes('data-budget-state="ok"'))
  assert.ok(honest.includes('data-budget-cost="unestimated"'))
  assert.ok(honest.includes(en['ops.budget.costNoEstimate']))
  assert.ok(honest.includes('data-budget-cost-unavailable="true"'))
  assert.ok(!honest.includes('$'), 'an unconfigured price must never render a currency amount')
  assert.ok(!honest.includes('role="meter"'), 'unlimited metrics without a positive limit must not show a meter')
  assert.ok(honest.includes('data-budget-token-limit="none">No limit<'))
  assert.ok(honest.includes('data-budget-wall-limit="none">No limit<'))
  assert.ok(honest.includes('data-budget-stall="off"'))
  assert.ok(honest.includes('data-budget-heartbeat="none"'))
  assert.ok(honest.includes('No heartbeat recorded'))
  assert.ok(!honest.includes('warning band'))

  const exhausted = renderBudget(carol, { name: 'carol' })
  assert.ok(exhausted.includes('data-budget-state="exhausted"'))
  assert.ok(exhausted.includes('Limit reached: cost · no progress'))
  assert.ok(exhausted.includes('Also in the warning band: tokens'))
  assert.ok(exhausted.includes('data-budget-cost-partial="true"'))
  assert.ok(exhausted.includes('1,500 unpriced tokens are excluded'))
  assert.ok(exhausted.includes('aria-label="Estimated cost" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100" aria-valuetext="$2.5 / $2 (125%)" data-meter-over="true"'))
  assert.ok(!exhausted.includes('data-budget-finalized'))
  assert.ok(!exhausted.includes('data-budget-governor-note'))
  assert.ok(!exhausted.includes('data-budget-stop-attempted-member'))

  const proposal = parsed.budgets.proposals[0]
  const proposed = renderBudget(carol, { name: 'carol', proposal })
  assert.ok(proposed.includes('data-budget-governor-note="true"'))
  assert.ok(proposed.includes('Governor proposal: stop this member (cost · no progress). This is a proposal, not confirmation that the member stopped.'))
  assert.ok(!proposed.includes('data-budget-stop-attempted-member'))
  const attempted = renderBudget(carol, { name: 'carol', proposal, stopAttempted: true })
  assert.ok(attempted.includes('data-budget-stop-attempted-member="true"'))
  assert.ok(attempted.includes('An attempt does not confirm that the live run has stopped.'))
  const terminal = renderBudget({ ...carol, terminal: true, phase: 'completed' }, { name: 'carol' })
  assert.ok(terminal.includes('data-budget-terminal="true"'))
  assert.ok(terminal.includes('data-budget-finalized="true"'))
  assert.ok(terminal.includes(en['ops.budget.finalized']))

  const localized = renderBudget(carol, { name: 'carol', proposal, stopAttempted: true, t: tz })
  assert.ok(localized.includes('已达上限：费用 · 长时间无进展'))
  assert.ok(localized.includes('治理建议：停止此成员（费用 · 长时间无进展）'))
  assert.ok(localized.includes('治理器记录已尝试停止此成员'))
  assert.ok(!localized.includes('Governor proposal'))
  assert.ok(!localized.includes('Resources for carol'))
})

test('worktree cards expose branch and changed-file facts, honest diff limits and guarded review only when status is readable', () => {
  const parsed = parsedOps()
  const [alice, bob, carol] = parsed.worktrees.entries
  const dirty = renderWorktree(alice)
  assert.ok(dirty.includes('data-worktree-card="wt-alice"'))
  assert.ok(dirty.includes('data-worktree-state="ready"'))
  assert.ok(dirty.includes('data-worktree-clean="false"'))
  assert.ok(dirty.includes('data-worktree-branch="true">agent-teams/wt-alice<'))
  assert.ok(dirty.includes('data-worktree-head="recorded">head2222222<'))
  assert.ok(dirty.includes(en['ops.worktrees.scopeNote']) === false, 'card itself must not invent a scope note; section owns it')
  assert.ok(dirty.includes(en['ops.worktrees.dirtyHint']))
  assert.ok(dirty.includes('data-count="staged">'))
  assert.ok(dirty.includes('data-count="conflicted">'))
  assert.equal((dirty.match(/data-worktree-change="/g) || []).length, 8)
  assert.ok(dirty.includes('docs/guide-8.md'))
  assert.ok(!dirty.includes('docs/guide-9.md'))
  assert.ok(!dirty.includes('src/conflicted.ts'))
  assert.ok(dirty.includes('aria-expanded="false" data-worktree-toggle-changes="true">Show all 10 files<'))
  assert.ok(dirty.includes('Changed files (10)'))
  assert.ok(dirty.includes('data-worktree-diff-unavailable="true"'))
  assert.ok(dirty.includes(en['ops.worktrees.diffUnavailable']))
  assert.ok(dirty.includes('data-worktree-history="1"'))
  assert.ok(dirty.includes('into main'))
  assert.ok(dirty.includes('fast-forward'))
  assert.ok(dirty.includes('abc9999'))
  const review = dirty.match(/<button[^>]*data-worktree-integrate-open="wt-alice"[^>]*>/)
  assert.ok(review, 'a ready worktree with readable status offers review')
  assert.ok(!review[0].includes('disabled'))
  assert.ok(!dirty.includes('data-integration-dialog'), 'opening the card or rendering never opens a confirmation or posts')
  assert.ok(!dirty.includes('data-test-modal'))
  for (const unsupported of ['Force cleanup', 'Checkout primary', 'Reset --hard', 'git push', 'Run shell']) assert.ok(!dirty.includes(unsupported))

  const pending = renderWorktree(bob)
  assert.ok(pending.includes('data-worktree-state="provisioning"'))
  assert.ok(pending.includes('data-worktree-clean="true"') === false, 'a pending worktree with no status must not be marked clean')
  assert.ok(pending.includes('data-worktree-head="pending"'))
  assert.ok(!pending.includes('data-worktree-integrate-open'))
  assert.ok(!pending.includes('data-worktree-changes'))
  assert.ok(!pending.includes('data-worktree-diff-unavailable'))
  assert.ok(!pending.includes('data-worktree-last-error'))

  const unreadable = renderWorktree(carol)
  assert.ok(unreadable.includes('data-worktree-status-error="worktree_missing"'))
  assert.ok(unreadable.includes('data-worktree-integrate-open="wt-carol" disabled=""'))
  assert.ok(unreadable.includes('data-worktree-waiting-status="true"'))
  assert.ok(unreadable.includes(en['ops.worktrees.waitingStatus']))
  assert.ok(!unreadable.includes('data-worktree-changes'))
  assert.ok(!unreadable.includes('data-worktree-diff-unavailable'))
  assert.ok(unreadable.includes('data-worktree-last-error="true"'))
  assert.ok(unreadable.includes('token=[redacted]'))
  assert.ok(!unreadable.includes('raw-secret-value'))
  assert.ok(!unreadable.includes('raw host error'))
  assert.ok(!unreadable.includes('abcdef123456'))

  const failed = renderWorktree({ ...carol, record: { ...carol.record, state: 'failed' } })
  assert.ok(failed.includes('data-worktree-state="failed"'))
  assert.ok(!failed.includes('data-worktree-integrate-open'))
  const clean = renderWorktree({ ...alice, status: { ...alice.status, clean: true, changedFiles: [], changes: [], stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflicted: [] } })
  assert.ok(clean.includes('data-worktree-clean="true"'))
  assert.ok(!clean.includes('data-worktree-dirty-hint'))
  assert.ok(clean.includes(en['ops.worktrees.noChanges']))
  assert.ok(clean.includes('data-worktree-diff-unavailable="true"'))
  const localized = renderWorktree(alice, zh)
  assert.ok(localized.includes(zh['ops.worktrees.diffUnavailable']))
  assert.ok(localized.includes('显示全部 10 个文件'))
  assert.ok(localized.includes('检查并集成…'))
})

test('team operations render all-three budget states, scoped worktrees and a disclaimer-only approval view without mutating', () => {
  const html = renderTeam()
  assert.ok(html.includes('data-team-operations="true"'))
  assert.ok(html.includes('data-ops-scope="captain-session|team-release"'))
  assert.ok(html.includes('data-ops-generated="' + NOW + '"'))
  assert.ok(html.includes('data-ops-budgets="true"'))
  assert.ok(html.includes('data-budgets-configured="true"'))
  assert.equal((html.match(/data-budget-member="/g) || []).length, 3)
  assert.ok(html.includes('Resources for alice') && html.includes('Resources for bob') && html.includes('Resources for carol'))
  assert.equal((html.match(/data-budget-governor-note="/g) || []).length, 1)
  assert.equal((html.match(/data-budget-stop-attempted-member="/g) || []).length, 1)
  assert.ok(html.includes(en['ops.budget.stopAttempted']))
  assert.ok(html.includes('Checks every 5.0s; 1 stop action attempt(s) recorded.'))
  assert.ok(html.includes('Last governance check error: Clock skew; upstream said Bearer [redacted]'))
  assert.ok(html.includes('1 stop-action error(s) recorded. Latest: Failed with api_key=[redacted]'))

  assert.ok(html.includes('data-ops-worktrees="true"'))
  assert.ok(html.includes('data-worktrees-enabled="true"'))
  assert.ok(html.includes('data-worktrees-repo="true"'))
  assert.ok(html.includes('data-worktrees-selection="all"'))
  assert.ok(html.includes(en['ops.worktrees.scopeNote']))
  assert.ok(html.includes('Recovery check at 2026-12-30 12:00:00 UTC: 2 record(s) inspected, 1 issue(s) noted.'))
  assert.equal((html.match(/data-worktree-card="/g) || []).length, 3)
  assert.ok(html.includes('data-worktree-card="wt-alice"') && html.includes('data-worktree-card="wt-bob"') && html.includes('data-worktree-card="wt-carol"'))
  assert.ok(!html.includes('data-integration-dialog'))

  assert.ok(html.includes('data-ops-security="true"'))
  assert.ok(html.includes('data-security-mode="standard"'))
  assert.ok(html.includes('data-security-hardened="false"'))
  assert.ok(html.includes('data-sandbox-status="available"'))
  assert.ok(html.includes('data-sandbox-warning="none"'))
  assert.ok(!html.includes('data-security-warning='))
  assert.ok(html.includes('data-security-cap="sandboxService" data-cap-value="yes"'))
  assert.ok(html.includes('data-security-host-notes="true"'))
  assert.ok(html.includes('Host reports a workspace-scoped sandbox.'))
  assert.ok(html.includes('data-security-limitations="true"'))
  assert.ok(html.includes('OS sandbox is enforced by the host, not by this dashboard.'))
  assert.ok(html.includes('Live approval wait state is not exposed.'))
  assert.ok(html.includes('data-audit-team-only="true"'))
  assert.ok(html.includes('data-audit-metadata-only="true"'))
  assert.ok(html.includes(en['ops.audit.metadataOnly']))
  assert.ok(html.includes('data-audit-approval-limit="true"'))
  assert.ok(html.includes(en['ops.audit.approvalLimit']))
  assert.ok(html.includes('Showing 3 of 3 stored records for this team.'))
  assert.equal((html.match(/data-audit-event="/g) || []).length, 3)
  assert.ok(html.includes('data-audit-event="tool_denied"'))
  assert.ok(html.includes('data-audit-event="tool_allowed"'))
  assert.ok(html.includes('data-audit-event="approval_requested"'))
  assert.ok(html.includes('data-audit-risk="filesystem_write"'))
  assert.equal((html.match(/data-audit-approval-required-text="true"/g) || []).length, 2)
  assert.ok(html.includes('Approval was required'))
  assert.ok(html.includes('Blocked tool using Bearer [redacted] and api_key=[redacted]'))
  assert.ok(html.includes('data-audit-event="tool_allowed" data-audit-risk="filesystem_write" data-audit-approval-required="false"'))
  assert.ok(!html.includes('data-audit-event="made_up"'))
  assert.ok(!html.includes('not-a-date'))
  const textOnly = html.replace(/<[^>]+>/g, ' ')
  for (const secret of ['repositoryRoot', 'raw host error', 'raw-secret-value', 'abcdef123456', 'super-secret-value', 'raw-secret-args', 'raw-secret-output', 'audit-secret-id', 'captain-secret-session', 'call-secret-id', 'must not survive parsing', 'internal proposal summary', 'secret-checkpoint-body', 'not-a-date', 'made_up', 'toolArguments']) {
    assert.ok(!textOnly.includes(secret), 'rendered team operations leaked ' + secret)
  }
  const localized = renderTeam(controller(), zh)
  assert.ok(localized.includes(zh['ops.title']))
  assert.ok(localized.includes(zh['ops.budget.heading']))
  assert.ok(localized.includes(zh['ops.audit.metadataOnly']))
  assert.ok(localized.includes(zh['ops.worktrees.scopeNote']))
  assert.ok(!localized.includes(en['ops.title']))
  assert.ok(!localized.includes(en['ops.audit.metadataOnly']))
})

test('operations bands distinguish loading, stale and error states and stay hidden when inactive', () => {
  const parsed = parsedOps()
  const loading = controller({ operations: resource(null, { loading: true }), security: resource(null, { loading: true }) })
  const loadingHtml = renderTeam(loading)
  assert.ok(loadingHtml.includes('aria-busy="true"'))
  assert.ok(loadingHtml.includes('data-ops-loading="true"'))
  assert.ok(loadingHtml.includes('aria-disabled="true"') === false)
  assert.ok(loadingHtml.includes('disabled=""'))
  assert.ok(!loadingHtml.includes('data-ops-budgets'))
  assert.ok(!loadingHtml.includes('data-ops-security="true" data-security-mode'))
  assert.ok(!loadingHtml.includes('data-ops-error'))

  const failed = controller({ operations: resource(null, { error: err('network') }), security: resource(null, { error: err('unsupported_git', 422) }) })
  const failedHtml = renderTeam(failed)
  assert.ok(failedHtml.includes('data-ops-error="network"'))
  assert.ok(failedHtml.includes(en['ops.error.network']))
  assert.ok(failedHtml.includes('data-ops-retry="operations"'))
  assert.ok(failedHtml.includes('data-ops-error="unsupported_git"'))
  assert.ok(failedHtml.includes(en['ops.error.unsupported_git']))
  assert.ok(failedHtml.includes('data-ops-retry="security"'))
  assert.ok(!failedHtml.includes('data-ops-budgets'))

  const stale = controller({ operations: resource(parsed, { error: err('internal_error', 500) }), security: resource(parsedSecurity(), { error: err('network') }) })
  const staleHtml = renderTeam(stale)
  assert.ok(staleHtml.includes('data-ops-stale="internal_error"'))
  assert.ok(staleHtml.includes(en['ops.error.internal_error']))
  assert.equal((staleHtml.match(/data-ops-stale="/g) || []).length, 2)
  assert.ok(staleHtml.includes('data-ops-budgets="true"'), 'stale budget data remains visible with its warning')
  assert.ok(staleHtml.includes('data-audit-team-only="true"'), 'stale audit data remains visible with its warning')

  const inactive = { ...controller(), active: false }
  assert.equal(renderTeam(inactive), '')
  assert.equal(renderMember('alice', inactive), '')
  const memberLoading = renderMember('alice', controller({ operations: resource(null, { loading: true }), security: resource(null, { loading: true }) }))
  assert.ok(memberLoading.includes('data-member-operations="alice"'))
  assert.ok(memberLoading.includes('data-ops-loading="true"'))
  assert.ok(!memberLoading.includes('data-member-budgets'))
  assert.ok(!memberLoading.includes('data-member-audit'))
  assert.ok(!memberLoading.includes('data-ops-error'))
})

test('worktree availability variants never imply isolation that is unavailable', () => {
  const base = parsedOps()
  const withWorktrees = (patch) => {
    const next = structuredClone(base)
    next.budgets = { ...next.budgets, configured: false, members: [], proposals: [], summary: { ok: 0, warning: 0, exhausted: 0, terminal: 0 } }
    next.worktrees = { ...next.worktrees, ...patch }
    return next
  }
  const unconfigured = renderTeam(controller({ operations: resource(withWorktrees({ enabled: false, enabledInRepository: false, selection: 'disabled', entries: [], recovery: null })) }))
  assert.ok(unconfigured.includes('data-budgets-configured="false"'))
  assert.ok(unconfigured.includes('data-budget-empty="team"'))
  assert.ok(unconfigured.includes(en['ops.budget.notConfigured']))
  assert.ok(unconfigured.includes(en['ops.budget.noRecordsTeam']))
  assert.ok(!unconfigured.includes('data-budget-member='))
  assert.ok(unconfigured.includes('data-worktrees-enabled="false"'))
  assert.ok(unconfigured.includes('data-worktrees-disabled="true"'))
  assert.ok(unconfigured.includes(en['ops.worktrees.disabledTitle']))
  assert.ok(unconfigured.includes(en['ops.worktrees.disabledBody']))
  assert.ok(!unconfigured.includes('data-worktree-card='))
  assert.ok(!unconfigured.includes('data-worktree-integrate-open'))
  assert.ok(!unconfigured.includes('data-worktrees-scope-note'))
  const notRepo = renderTeam(controller({ operations: resource(withWorktrees({ enabled: true, enabledInRepository: false })) }))
  assert.ok(notRepo.includes('data-worktrees-not-in-repo="true"'))
  assert.ok(notRepo.includes(en['ops.worktrees.notInRepo']))
  assert.ok(!notRepo.includes('data-worktree-card='))
  assert.ok(!notRepo.includes('data-worktrees-disabled'))
  const empty = renderTeam(controller({ operations: resource(withWorktrees({ enabled: true, enabledInRepository: true, selection: 'explicit', selectedMembers: ['alice', 'bob'], entries: [], recovery: null })) }))
  assert.ok(empty.includes('data-worktrees-empty="true"'))
  assert.ok(empty.includes(en['ops.worktrees.entriesEmpty']))
  assert.ok(empty.includes(en['ops.worktrees.selectionExplicit'].replace('{names}', 'alice, bob')))
  assert.ok(!empty.includes('data-worktrees-recovery'))
  const disabledMember = renderMember('alice', controller({ operations: resource(withWorktrees({ enabled: false, entries: [], selection: 'disabled' })) }))
  assert.ok(disabledMember.includes('data-member-worktrees="disabled"'))
  assert.ok(disabledMember.includes(en['ops.worktrees.memberDisabled']))
  assert.ok(disabledMember.includes('data-budget-empty="member"'))
  assert.ok(disabledMember.includes(en['ops.budget.noRecord']))
  assert.ok(!disabledMember.includes('data-budget-member='))
  const unavailMember = renderMember('alice', controller({ operations: resource(withWorktrees({ enabled: true, enabledInRepository: false })) }))
  assert.ok(unavailMember.includes('data-member-worktrees="unavailable"'))
  assert.ok(unavailMember.includes(en['ops.worktrees.notInRepo']))
  assert.ok(!unavailMember.includes('data-worktree-card='))
  const notSelected = renderMember('carol', controller({ operations: resource(withWorktrees({ enabled: true, enabledInRepository: true, selection: 'explicit', selectedMembers: ['alice', 'bob'], entries: base.worktrees.entries.slice(0, 2) })) }))
  assert.ok(notSelected.includes('data-member-worktrees="not_selected"'))
  assert.ok(notSelected.includes(en['ops.worktrees.memberNotSelected']))
})

test('member inspector shows only the selected member budget, worktrees and member-scoped redacted audit', () => {
  const aliceHtml = renderMember('alice')
  assert.ok(aliceHtml.includes('data-member-operations="alice"'))
  assert.ok(aliceHtml.includes('data-member-budget="configured"'))
  assert.ok(aliceHtml.includes('data-member-budgets="true"'))
  assert.ok(aliceHtml.includes('Resources for alice'))
  assert.ok(aliceHtml.includes('data-budget-member="mem-alice"'))
  assert.ok(aliceHtml.includes('data-budget-state="warning"'))
  assert.ok(!aliceHtml.includes('mem-bob') && !aliceHtml.includes('mem-carol'))
  assert.ok(!aliceHtml.includes('Resources for bob') && !aliceHtml.includes('Resources for carol'))
  assert.ok(aliceHtml.includes('data-member-worktrees="entries"'))
  assert.ok(aliceHtml.includes('data-worktree-card="wt-alice"'))
  assert.ok(!aliceHtml.includes('data-worktree-card="wt-bob"') && !aliceHtml.includes('data-worktree-card="wt-carol"'))
  assert.ok(aliceHtml.includes('data-member-security="true"'))
  assert.ok(aliceHtml.includes('data-member-audit="alice"'))
  assert.ok(aliceHtml.includes('Audit records for alice'))
  assert.ok(aliceHtml.includes(en['ops.audit.metadataOnly']))
  assert.equal((aliceHtml.match(/data-audit-event="/g) || []).length, 2)
  assert.ok(aliceHtml.includes('data-audit-event="tool_denied"') && aliceHtml.includes('data-audit-event="approval_requested"'))
  assert.ok(!aliceHtml.includes('fs.write'), 'another member audit event must not leak into the inspector')
  assert.ok(aliceHtml.includes('Bearer [redacted]'))
  for (const secret of ['raw-secret-value', 'abcdef123456', 'super-secret-value', 'raw-secret-args', 'audit-secret-id', 'raw host error', 'toolArguments']) assert.ok(!aliceHtml.replace(/<[^>]+>/g, ' ').includes(secret))

  const bobHtml = renderMember('bob')
  assert.ok(bobHtml.includes('data-budget-member="mem-bob"'))
  assert.ok(bobHtml.includes('data-budget-cost="unestimated"'))
  assert.ok(!bobHtml.includes('$'))
  assert.ok(bobHtml.includes('data-worktree-card="wt-bob"'))
  assert.ok(!bobHtml.includes('data-worktree-integrate-open'))
  assert.ok(!bobHtml.includes('data-worktree-card="wt-alice"'))
  assert.equal((bobHtml.match(/data-audit-event="/g) || []).length, 1)
  assert.ok(bobHtml.includes('fs.write'))
  assert.ok(!bobHtml.includes('tool_denied'))

  const carolHtml = renderMember('carol')
  assert.ok(carolHtml.includes('data-budget-member="mem-carol"'))
  assert.ok(carolHtml.includes('data-budget-state="exhausted"'))
  assert.ok(carolHtml.includes('data-budget-governor-note="true"'))
  assert.ok(carolHtml.includes('data-budget-stop-attempted-member="true"'))
  assert.ok(carolHtml.includes('data-worktree-card="wt-carol"'))
  assert.ok(carolHtml.includes('data-worktree-status-error="worktree_missing"'))
  assert.ok(carolHtml.includes('data-worktree-integrate-open="wt-carol" disabled=""'))
  assert.ok(carolHtml.includes('data-audit-member-empty="true"'))
  assert.ok(carolHtml.includes(en['ops.audit.memberEmpty']))
  assert.ok(!carolHtml.includes('data-audit-event='))

  const ghost = { ...team().members[0], id: 'mem-ghost', name: 'ghost' }
  const ghostHtml = renderToStaticMarkup(React.createElement(MemberOperations, { member: ghost, sessionId: 'captain-session', teamId: 'team-release', controller: controller(), t }))
  assert.ok(ghostHtml.includes('data-member-operations="ghost"'))
  assert.ok(ghostHtml.includes('data-budget-empty="member"'))
  assert.ok(ghostHtml.includes(en['ops.budget.noRecord']))
  assert.ok(ghostHtml.includes('data-member-worktrees="pending"'))
  assert.ok(ghostHtml.includes(en['ops.worktrees.memberPending']))
  assert.ok(!ghostHtml.includes('data-worktree-card='))
  assert.ok(ghostHtml.includes('data-audit-member-empty="true"'))

  const staleOps = renderMember('alice', controller({ operations: resource(parsedOps(), { error: err('network') }) }))
  assert.ok(staleOps.includes('data-ops-stale="network"'))
  assert.ok(staleOps.includes('data-budget-member="mem-alice"'))
  const staleSecurity = renderMember('alice', controller({ security: resource(parsedSecurity(), { error: err('http_error', 503) }) }))
  assert.ok(staleSecurity.includes('data-ops-stale="http_error"'))
  assert.ok(staleSecurity.includes('data-audit-event="tool_denied"'))
  const failedOps = renderMember('alice', controller({ operations: resource(null, { error: err('worktree_missing', 404) }) }))
  assert.ok(failedOps.includes('data-ops-error="worktree_missing"'))
  assert.ok(failedOps.includes('data-ops-retry="member-operations"'))
  assert.ok(failedOps.includes(en['ops.error.worktree_missing']))
  assert.ok(!failedOps.includes('data-member-budgets'))
  const failedSecurity = renderMember('alice', controller({ security: resource(null, { error: err('network') }) }))
  assert.ok(failedSecurity.includes('data-ops-retry="member-security"'))
  assert.ok(failedSecurity.includes('data-member-budgets="true"'))
  assert.ok(!failedSecurity.includes('data-member-audit'))
  const localized = renderMember('carol', controller(), zh)
  assert.ok(localized.includes(zh['ops.member.title'].replace('{name}', 'carol')))
  assert.ok(localized.includes(zh['ops.audit.metadataOnly']))
  assert.ok(localized.includes(zh['ops.worktrees.memberHeading']))
  assert.ok(localized.includes(zh['ops.budget.heading']))
  assert.ok(!localized.includes(en['ops.audit.metadataOnly']))
})

test('host panels mount operations only for live editable context and the inspector wires the selected member overlay', () => {
  const live = renderToStaticMarkup(React.createElement(TeamSection, { team: team(), workspace: true, readOnly: false, onNavigate() {}, onRefresh() {}, t }))
  assert.ok(live.includes('data-team-operations="true"'))
  assert.ok(live.includes('data-ops-scope="captain-session|team-release"'))
  assert.ok(live.includes('data-ops-loading="true"'))
  const readOnly = renderToStaticMarkup(React.createElement(TeamSection, { team: team(), workspace: true, readOnly: true, onNavigate() {}, onRefresh() {}, t }))
  assert.ok(!readOnly.includes('data-team-operations'))
  assert.ok(!readOnly.includes('data-team-operations="true"'))
  const historic = renderToStaticMarkup(React.createElement(TeamSection, { team: { ...team(), archived: true }, workspace: true, historic: true, onNavigate() {}, onRefresh() {}, t }))
  assert.ok(!historic.includes('data-team-operations'))

  const inspectorProps = { team: team(), member: team().members[0], onClose() {}, onNavigate() {}, onRefresh() {}, t }
  const inspector = renderToStaticMarkup(React.createElement(MemberInspector, { ...inspectorProps, operations: controller() }))
  assert.ok(inspector.includes('data-agent-controls="true"'), 'existing selected-agent controls remain present')
  assert.ok(inspector.includes('data-member-operations="alice"'))
  assert.ok(inspector.includes('data-budget-member="mem-alice"'))
  assert.ok(inspector.includes('data-worktree-card="wt-alice"'))
  assert.ok(inspector.includes('data-member-audit="alice"'))
  assert.ok(!inspector.includes('data-budget-member="mem-bob"'))
  assert.ok(inspector.indexOf('data-agent-controls="true"') < inspector.indexOf('data-member-operations="alice"'), 'selected-agent messaging, stop and retry stay immediately available above the longer resource details')
  const plain = renderToStaticMarkup(React.createElement(MemberInspector, inspectorProps))
  assert.ok(!plain.includes('data-member-operations'))
  const inactive = renderToStaticMarkup(React.createElement(MemberInspector, { ...inspectorProps, operations: { ...controller(), active: false } }))
  assert.ok(!inactive.includes('data-member-operations'))
  assert.ok(inactive.includes('data-agent-controls="true"'))
})
