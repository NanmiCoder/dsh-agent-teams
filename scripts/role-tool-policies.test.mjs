// Role presets reuse the member tool-policy pipeline. Pure tests cover the
// effective allow list and fail-closed relaxation; the host fixture proves all
// staged member creation/update paths persist the same filter.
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
import { spawnMember } from '../lib/members.js'
import { readTeam } from '../lib/state.js'
import { startMemberWithLenientFilter } from '../lib/harness-compat.js'
import { MEMBER_TOOL_NAMES, CAPTAIN_TOOL_NAMES } from '../lib/tool-names.js'
import { BUILTIN_DENY_TOOLS, parseToolPolicies, resolveMemberToolFilter, memberSpawnRelaxableDeny, ROLE_TOOL_POLICY_PRESETS, ROLE_TOOL_POLICY_PRESET_IDS, roleToolPolicyPresetId, withRoleToolPolicyPresets, resolveRoleToolPolicy, memberSpawnRelaxableAllow } from '../lib/tool-policies.js'

const native = process.platform === 'win32' ? 'pwsh' : 'bash'
const alternate = native === 'pwsh' ? 'bash' : 'pwsh'
const owner = parseToolPolicies({ researcher: { allow: ['read', 'glob'] } })
const catalog = withRoleToolPolicyPresets(owner)
const allHostTools = new Set([...ROLE_TOOL_POLICY_PRESET_IDS.flatMap(id => ROLE_TOOL_POLICY_PRESETS[id].allow), ...CAPTAIN_TOOL_NAMES, 'subagent', 'send_message', 'web_search', 'web_fetch', 'terminal_open', 'terminal_send', 'str_replace_editor'])
const rejection = names => new Error('tools.restrict() names unknown global tool' + (names.length > 1 ? 's' : '') + ' ' + names.map(name => '"' + name + '"').join(', ') + '; known global tools: read')

test('built-in role catalog is immutable and keeps owner-only parsing compatible', () => {
  assert.deepEqual([...ROLE_TOOL_POLICY_PRESET_IDS].sort(), ['coder', 'reviewer', 'tester'])
  assert.deepEqual(Object.keys(parseToolPolicies({})), [], 'owner parser does not invent configured ids')
  assert.deepEqual(Object.keys(catalog).sort(), ['coder', 'researcher', 'reviewer', 'tester'])
  assert.equal(Object.getPrototypeOf(catalog), null)
  assert.ok(Object.isFrozen(catalog) && Object.isFrozen(ROLE_TOOL_POLICY_PRESETS))
  for (const id of ROLE_TOOL_POLICY_PRESET_IDS) {
    assert.ok(Object.isFrozen(ROLE_TOOL_POLICY_PRESETS[id]))
    assert.ok(Object.isFrozen(ROLE_TOOL_POLICY_PRESETS[id].allow))
    assert.equal(Object.getPrototypeOf(owner), null, 'owner policies keep their original shape and identity')
  }
  assert.deepEqual(parseToolPolicies({ reviewer: { allow: ['read'] } }).reviewer.allow, ['read'], 'custom reviewer remains valid')
  assert.throws(() => parseToolPolicies({ bad: { allow: ['run_code'] } }), /run_code/)
})

test('effective filters for reviewer, tester and coder allow only their role surface plus coordination', () => {
  const effective = role => {
    const selected = resolveRoleToolPolicy(catalog, undefined, role)
    assert.equal(selected.id, role)
    return resolveMemberToolFilter(selected.policy, { maxDepth: 0, knownTools: allHostTools })
  }
  const reviewer = effective('reviewer')
  const tester = effective('tester')
  const coder = effective('coder')
  assert.deepEqual(reviewer.allow, ['read', 'glob', 'grep', ...MEMBER_TOOL_NAMES])
  assert.deepEqual(tester.allow, ['read', 'glob', 'grep', native, alternate, ...MEMBER_TOOL_NAMES])
  assert.deepEqual(coder.allow, ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', ...MEMBER_TOOL_NAMES])
  for (const filter of [reviewer, tester, coder]) {
    for (const tool of MEMBER_TOOL_NAMES) assert.ok(filter.allow.includes(tool), `${tool} stays available`)
    for (const tool of CAPTAIN_TOOL_NAMES) {
      assert.ok(!filter.allow.includes(tool), `${tool} cannot be re-enabled`)
      assert.ok(filter.deny.includes(tool), `${tool} is explicitly denied`)
    }
    assert.ok(filter.deny.includes('send_message') && filter.deny.includes('subagent'))
    for (const forbidden of ['str_replace_editor', 'terminal_open', 'terminal_send', 'web_search', 'web_fetch']) {
      assert.ok(!filter.allow.includes(forbidden), `all roles must hide ${forbidden}`)
    }
  }
  for (const forbidden of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'str_replace_editor', 'terminal_open', 'terminal_send']) {
    assert.ok(!reviewer.allow.includes(forbidden), `reviewer cannot use ${forbidden}`)
  }
  for (const forbidden of ['write', 'edit', 'apply_patch', 'str_replace_editor', 'terminal_open', 'terminal_send']) {
    assert.ok(!tester.allow.includes(forbidden), `tester cannot use ${forbidden}`)
  }
  assert.ok(tester.allow.includes(native), 'tester has the host native shell for tests')
  for (const forbidden of ['bash', 'pwsh', 'str_replace_editor', 'terminal_open', 'terminal_send', 'web_search', 'web_fetch']) {
    assert.ok(!coder.allow.includes(forbidden), `coder cannot use ${forbidden}`)
  }
})

test('role matching is canonical and explicit policy ids take precedence', () => {
  assert.equal(roleToolPolicyPresetId(' Reviewer '), 'reviewer')
  assert.equal(roleToolPolicyPresetId('TESTER'), 'tester')
  assert.equal(roleToolPolicyPresetId('coder'), 'coder')
  for (const role of ['', '  ', undefined, 'reviewers', 'code reviewer', 'researcher', '__proto__', 'constructor', 'toString']) {
    assert.equal(roleToolPolicyPresetId(role), undefined, `unknown role ${String(role)} does not select a preset`)
  }
  assert.equal(resolveRoleToolPolicy(catalog, undefined, 'researcher'), undefined)
  assert.deepEqual(resolveRoleToolPolicy(catalog, undefined, 'CODER'), { id: 'coder', policy: ROLE_TOOL_POLICY_PRESETS.coder })
  assert.deepEqual(resolveRoleToolPolicy(catalog, 'reviewer', 'coder'), { id: 'reviewer', policy: ROLE_TOOL_POLICY_PRESETS.reviewer }, 'explicit built-in id wins')
  assert.deepEqual(resolveRoleToolPolicy(catalog, 'researcher', 'coder'), { id: 'researcher', policy: owner.researcher }, 'explicit custom id wins')
  assert.throws(() => resolveRoleToolPolicy(catalog, 'missing', 'reviewer'), /unknown tool policy "missing"/)
  const overridden = withRoleToolPolicyPresets(parseToolPolicies({ reviewer: { allow: ['read'] }, coder: { allow: ['read', 'write'] } }))
  const customReviewer = resolveRoleToolPolicy(overridden, undefined, 'reviewer')
  assert.equal(customReviewer.id, 'reviewer')
  assert.deepEqual(customReviewer.policy, { allow: ['read'] }, 'owner override replaces the whole built-in preset')
  assert.notEqual(customReviewer.policy, ROLE_TOOL_POLICY_PRESETS.reviewer)
  assert.deepEqual(resolveMemberToolFilter(customReviewer.policy).allow, ['read', ...MEMBER_TOOL_NAMES])
  assert.deepEqual(resolveRoleToolPolicy(overridden, undefined, 'tester').policy, ROLE_TOOL_POLICY_PRESETS.tester, 'unoverridden built-ins remain')
})

test('only untouched built-in optional allow names may relax; required and custom entries fail closed', async () => {
  assert.deepEqual(memberSpawnRelaxableAllow(catalog, 'reviewer'), [])
  assert.deepEqual(memberSpawnRelaxableAllow(catalog, 'tester'), [alternate])
  assert.deepEqual(memberSpawnRelaxableAllow(catalog, 'coder'), ['apply_patch'])
  assert.deepEqual(memberSpawnRelaxableAllow(catalog, 'researcher'), [])
  assert.deepEqual(memberSpawnRelaxableAllow(catalog, 'constructor'), [])
  const overridden = withRoleToolPolicyPresets(parseToolPolicies({ tester: { allow: ['read', native, alternate] }, coder: { allow: ['write', 'apply_patch'] } }))
  assert.deepEqual(memberSpawnRelaxableAllow(overridden, 'tester'), [], 'equal but owner-authored lists are never relaxed')
  assert.deepEqual(memberSpawnRelaxableAllow(overridden, 'coder'), [])
  const testerPolicy = resolveRoleToolPolicy(catalog, undefined, 'tester').policy
  const testerFilter = resolveMemberToolFilter(testerPolicy, { maxDepth: 0, knownTools: allHostTools })
  const testerOptional = memberSpawnRelaxableAllow(catalog, 'tester')
  let attempts = []
  const accepted = await startMemberWithLenientFilter(async filter => {
    attempts.push(filter)
    if (attempts.length === 1) throw rejection([alternate])
    assert.ok(filter.allow.includes(native))
    assert.ok(!filter.allow.includes(alternate))
    return filter
  }, testerFilter, memberSpawnRelaxableDeny(testerPolicy, true), testerOptional)
  assert.equal(attempts.length, 2)
  assert.deepEqual(accepted, attempts[1])
  await assert.rejects(startMemberWithLenientFilter(async () => { throw rejection([native]) }, testerFilter, memberSpawnRelaxableDeny(testerPolicy, true), testerOptional), /names unknown global tool/, 'required native shell is never dropped')
  await assert.rejects(startMemberWithLenientFilter(async () => { throw rejection(['write']) }, testerFilter, memberSpawnRelaxableDeny(testerPolicy, true), testerOptional), /names unknown global tool/, 'names outside the optional set are not dropped')
  const customTester = resolveRoleToolPolicy(overridden, undefined, 'tester').policy
  await assert.rejects(startMemberWithLenientFilter(async () => { throw rejection([alternate]) }, resolveMemberToolFilter(customTester, { maxDepth: 0, knownTools: allHostTools }), memberSpawnRelaxableDeny(customTester, true), memberSpawnRelaxableAllow(overridden, 'tester')), /names unknown global tool/)
  const coderPolicy = resolveRoleToolPolicy(catalog, undefined, 'coder').policy
  const coderFilter = resolveMemberToolFilter(coderPolicy, { maxDepth: 0, knownTools: allHostTools })
  let coderTries = 0
  const coderAccepted = await startMemberWithLenientFilter(async filter => {
    coderTries++
    assert.ok(filter.allow.includes('write') && filter.allow.includes('edit'))
    if (coderTries === 1) throw rejection(['apply_patch'])
    assert.ok(!filter.allow.includes('apply_patch'))
    return filter
  }, coderFilter, memberSpawnRelaxableDeny(coderPolicy, true), memberSpawnRelaxableAllow(catalog, 'coder'))
  assert.equal(coderTries, 2)
  assert.ok(coderAccepted.allow.includes('read') && coderAccepted.allow.includes('glob') && coderAccepted.allow.includes('grep'))
  assert.equal(coderAccepted.allow.filter(name => name === 'write').length, 1)
  await assert.rejects(startMemberWithLenientFilter(async () => { throw rejection(['edit']) }, coderFilter, memberSpawnRelaxableDeny(coderPolicy, true), memberSpawnRelaxableAllow(catalog, 'coder')), /names unknown global tool/, 'required coder file edit cannot relax')
})

test('deny and optional allow relaxation compose without dropping coordination', async () => {
  const policy = resolveRoleToolPolicy(catalog, undefined, 'tester').policy
  const filter = resolveMemberToolFilter(policy, { maxDepth: 0 })
  let tries = 0
  const accepted = await startMemberWithLenientFilter(async current => {
    tries++
    if (tries === 1) throw rejection(['subagent', alternate])
    return current
  }, filter, memberSpawnRelaxableDeny(policy, true), memberSpawnRelaxableAllow(catalog, 'tester'))
  assert.equal(tries, 2)
  assert.ok(!accepted.deny.includes('subagent'))
  assert.ok(!accepted.allow.includes(alternate))
  assert.ok(accepted.allow.includes(native))
  for (const name of MEMBER_TOOL_NAMES) assert.ok(accepted.allow.includes(name))
  for (const name of CAPTAIN_TOOL_NAMES) assert.ok(accepted.deny.includes(name))
  let guardedTries = 0
  await assert.rejects(startMemberWithLenientFilter(async () => {
    guardedTries++
    throw rejection(guardedTries === 1 ? ['agent_teams_status', alternate] : ['agent_teams_status'])
  }, filter, memberSpawnRelaxableDeny(policy, true), ['agent_teams_status', alternate]), /names unknown global tool "agent_teams_status"/)
  assert.equal(guardedTries, 2, 'the optional shell drops, then the required coordination failure stays fatal')
  await assert.rejects(startMemberWithLenientFilter(async () => { throw rejection(['web_search']) }, filter, memberSpawnRelaxableDeny(policy, true), memberSpawnRelaxableAllow(catalog, 'tester')), /names unknown global tool/, 'disallowed unknown names cannot be relaxed into the filter')
})

const requireTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href)
const noop = () => {}
async function mountFixture(toolPolicies) {
  const workspace = await mkdtemp(join(tmpdir(), 'agentteams-role-policy-'))
  const host = new Context()
  await host.plugin(SystemPrompt, { includeHarnessIdentity: false }).await()
  await host.plugin(ToolRuntime, { mode: 'native' }).await()
  const definitions = []
  const agents = []
  const pluginCtx = {
    on: () => noop, effect: setup => setup(), logger: { warn: noop, debug: noop },
    tools: { register: definition => definitions.push(definition) },
    agents: { get: id => agents.find(agent => agent.id === id) },
    llm: { async resolveCallConfig(config) { return config }, async listModels() { return [] } },
    subagents: { followup: async () => {}, registerContinuableSetup: () => noop },
  }
  registerAgentTeamsTools(pluginCtx, { stateDir: '.agent-teams', memberProvider: 'spawn', memberMaxDepth: 0, maxMembers: 12, toolPolicies })
  let owned
  await host.plugin({ inject: ['tools'], apply(ctx) { owned = ctx; for (const definition of definitions) ctx.tools.register(definition); ctx.provide('agents', { list: () => agents }) } }).await()
  let seq = 0
  const createAgent = (id, status = 'idle') => {
    const events = []
    const agent = { id, status, options: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'high' }, session: {
      id, header: { cwd: workspace, seedLength: 0 }, events, inheritedEventCount: 0,
      get seq() { return events.length }, snapshotEvents: () => events.slice(), eventAt: index => events[index],
      requestHeader: () => ({ config: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'high' } }),
      append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event },
    } }
    const scope = createScope(owned, agent)
    agent.ctx = scope.ctx
    agents.push(agent)
    return agent
  }
  const executeTool = (agent, name, args) => host.tools.execute({ name, arguments: args, callId: `role-${name}-${++seq}`, agent, signal: new AbortController().signal })
  return { workspace, stateRoot: join(workspace, '.agent-teams'), createAgent, executeTool, dispose: () => rm(workspace, { recursive: true, force: true }) }
}
const allowOf = member => member.toolFilter.allow
const assertMember = (member, expectedId, expectedAllow) => {
  assert.equal(member.toolPolicy, expectedId, `${member.name} policy id`)
  assert.deepEqual(allowOf(member), [...expectedAllow, ...MEMBER_TOOL_NAMES], `${member.name} effective allow`)
  assert.ok(member.toolFilter.deny.includes('agent_teams_create'), `${member.name} keeps captain deny`)
}
const memberOf = (team, name) => team.members.find(member => member.name === name)

test('inline plan, add_member and edit_plan consistently persist presets and preserve explicit policies', async () => {
  const fixture = await mountFixture(catalog)
  try {
    const captain = fixture.createAgent('role-captain')
    const created = await fixture.executeTool(captain, 'agent_teams_create', { name: 'Role Policy Lab', approval: 'required', plan: {
      members: [
        { name: 'alice', role: 'reviewer' },
        { name: 'bob', role: ' TESTER ' },
        { name: 'carol', role: 'coder' },
        { name: 'dave', role: 'researcher' },
        { name: 'erin', role: 'reviewer', tool_policy: 'coder' },
        { name: 'frank', role: 'coder', tool_policy: 'researcher' },
        { name: 'grace', role: 'researcher', tool_policy: 'reviewer' },
      ], tasks: [],
    } })
    assert.equal(created.isError, false, JSON.stringify(created))
    const teamId = created.value.team_id
    let team = await readTeam(fixture.stateRoot, teamId)
    const reviewerAllow = ['read', 'glob', 'grep']
    const testerAllow = ['read', 'glob', 'grep', native, alternate]
    const coderAllow = ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch']
    assertMember(memberOf(team, 'alice'), 'reviewer', reviewerAllow)
    assertMember(memberOf(team, 'bob'), 'tester', testerAllow)
    assertMember(memberOf(team, 'carol'), 'coder', coderAllow)
    assert.equal(memberOf(team, 'dave').toolPolicy, undefined, 'non-preset role stays legacy unrestricted')
    assert.equal(memberOf(team, 'dave').toolFilter, undefined)
    assertMember(memberOf(team, 'erin'), 'coder', coderAllow)
    assertMember(memberOf(team, 'frank'), 'researcher', ['read', 'glob'])
    assertMember(memberOf(team, 'grace'), 'reviewer', reviewerAllow)

    const added = await fixture.executeTool(captain, 'agent_teams_add_member', { name: 'heidi', role: 'coder' })
    assert.equal(added.isError, false, JSON.stringify(added))
    const addedCustom = await fixture.executeTool(captain, 'agent_teams_add_member', { name: 'ivan', role: 'reviewer', tool_policy: 'researcher' })
    assert.equal(addedCustom.isError, false, JSON.stringify(addedCustom))
    team = await readTeam(fixture.stateRoot, teamId)
    assertMember(memberOf(team, 'heidi'), 'coder', coderAllow)
    assertMember(memberOf(team, 'ivan'), 'researcher', ['read', 'glob'])

    const edit = async operations => {
      const result = await fixture.executeTool(captain, 'agent_teams_edit_plan', { team_id: teamId, operations })
      assert.equal(result.isError, false, JSON.stringify(result))
      team = await readTeam(fixture.stateRoot, teamId)
    }
    await edit([{ action: 'update_member', member_name: 'alice', role: 'coder' }])
    assertMember(memberOf(team, 'alice'), 'reviewer', reviewerAllow)
    assert.equal(memberOf(team, 'alice').role, 'coder')
    await edit([{ action: 'update_member', member_name: 'alice', tool_policy: '' }])
    assertMember(memberOf(team, 'alice'), 'coder', coderAllow)
    await edit([{ action: 'update_member', member_name: 'alice', tool_policy: 'researcher' }])
    assertMember(memberOf(team, 'alice'), 'researcher', ['read', 'glob'])
    await edit([{ action: 'update_member', member_name: 'alice', role: 'tester' }])
    assertMember(memberOf(team, 'alice'), 'researcher', ['read', 'glob'])
    await edit([{ action: 'update_member', member_name: 'alice', tool_policy: '' }])
    assertMember(memberOf(team, 'alice'), 'tester', testerAllow)
    await edit([{ action: 'update_member', member_name: 'dave', role: 'coder' }])
    assertMember(memberOf(team, 'dave'), 'coder', coderAllow)
    await edit([{ action: 'update_member', member_name: 'grace', tool_policy: '' }])
    assert.equal(memberOf(team, 'grace').toolPolicy, undefined, 'clearing an explicit id on a non-preset role returns to legacy unfiltered behavior')
    assert.equal(memberOf(team, 'grace').toolFilter, undefined)
    await edit([{ action: 'update_member', member_name: 'frank', tool_policy: '' }])
    assertMember(memberOf(team, 'frank'), 'coder', coderAllow)
    await edit([{ action: 'update_member', member_name: 'ivan', role: 'researcher' }])
    assertMember(memberOf(team, 'ivan'), 'researcher', ['read', 'glob'])
    await edit([{ action: 'update_member', member_name: 'ivan', tool_policy: '' }])
    assert.equal(memberOf(team, 'ivan').toolPolicy, undefined)
    assert.equal(memberOf(team, 'ivan').toolFilter, undefined)
    const invalid = await fixture.executeTool(captain, 'agent_teams_add_member', { name: 'jane', role: 'coder', tool_policy: 'missing' })
    assert.equal(invalid.isError, true, JSON.stringify(invalid))
    assert.match(JSON.stringify(invalid), /unknown tool policy/)
    team = await readTeam(fixture.stateRoot, teamId)
    assert.equal(memberOf(team, 'jane'), undefined, 'invalid policy does not persist a member')
  } finally { await fixture.dispose() }
})

test('owner override on a role name changes only that role and is not leniently relaxed', async () => {
  const policies = withRoleToolPolicyPresets(parseToolPolicies({ reviewer: { allow: ['read'] } }))
  const fixture = await mountFixture(policies)
  try {
    const captain = fixture.createAgent('override-captain')
    const created = await fixture.executeTool(captain, 'agent_teams_create', { name: 'Override Lab', approval: 'required', plan: { members: [
      { name: 'owner-reviewer', role: 'reviewer' }, { name: 'built-in-tester', role: 'tester' },
    ], tasks: [] } })
    assert.equal(created.isError, false, JSON.stringify(created))
    const team = await readTeam(fixture.stateRoot, created.value.team_id)
    assertMember(memberOf(team, 'owner-reviewer'), 'reviewer', ['read'])
    assertMember(memberOf(team, 'built-in-tester'), 'tester', ['read', 'glob', 'grep', native, alternate])
  } finally { await fixture.dispose() }
})

for (const provider of ['spawn', 'fork']) {
  test(`${provider} member startup forwards the persisted role filter and respects optional-tool fallback`, async () => {
    const selected = resolveRoleToolPolicy(catalog, undefined, 'coder')
    const filter = resolveMemberToolFilter(selected.policy, { maxDepth: 0, knownTools: allHostTools })
    const relaxableDeny = memberSpawnRelaxableDeny(selected.policy, true)
    const relaxableAllow = memberSpawnRelaxableAllow(catalog, selected.id)
    const received = []
    let providerName
    let failOptional = true
    const ctx = { subagents: {
      getProvider: name => { providerName = name; return { prepareContinuable() {}, capabilities: { persona: true, toolFilter: true } } },
      startContinuable: async spec => {
        received.push(spec.request.toolFilter)
        if (failOptional && !spec.request.toolFilter.allow.includes('apply_patch')) failOptional = false
        if (failOptional) throw rejection(['apply_patch'])
        return { childId: 'child-' + provider }
      },
    } }
    const captain = { id: 'captain-' + provider }
    const team = { id: 'team', name: 'Team', captainSessionId: captain.id, members: [], tasks: [], createdAt: 1, taskSeq: 0 }
    const member = { id: '', name: 'worker', role: 'coder', toolPolicy: selected.id, toolFilter: filter, joinedAt: 1, status: 'idle' }
    await spawnMember(ctx, { provider, maxDepth: 0 }, { withPending: (_p, _l, _s, run) => run() }, { provider: 'chosen', model: 'model', reasoningEffort: 'high' }, captain, team, member, '.agent-teams', new AbortController().signal, undefined, filter, relaxableDeny, relaxableAllow)
    assert.equal(providerName, provider)
    assert.equal(member.id, 'child-' + provider)
    assert.equal(received.length >= 1, true)
    const accepted = received.at(-1)
    assert.ok(accepted.allow.includes('write') && accepted.allow.includes('edit') && accepted.allow.includes('read'))
    assert.ok(accepted.allow.includes(native) === false, 'tester shell is not granted to coder')
    assert.ok(BUILTIN_DENY_TOOLS.every(name => accepted.deny.includes(name)))
    for (const name of MEMBER_TOOL_NAMES) assert.ok(accepted.allow.includes(name))
    assert.equal(member.toolPolicy, 'coder')
    assert.deepEqual(member.toolFilter, accepted, 'persisted accepted filter matches runtime setup')
    const expectedAllow = filter.allow.includes('apply_patch') && failOptional === false ? filter.allow.filter(name => name !== 'apply_patch') : filter.allow
    assert.deepEqual(accepted.allow, expectedAllow)
  })
}
