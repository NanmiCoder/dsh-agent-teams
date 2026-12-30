// Reusable team template library (v0.3.0): persistence, validation, snapshotting,
// AI tools and authenticated web routes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir, stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { registerAgentTeamsTools } from '../lib/tools.js'
import { registerTemplateRoutes, TEMPLATE_ROUTES_PREFIX } from '../lib/template-routes.js'
import { authenticatedWebRoutes } from '../lib/web-routes.js'
import {
  MAX_CUSTOM_TEMPLATES,
  MAX_TEMPLATE_MEMBERS,
  TEMPLATE_SCHEMA_VERSION,
  TeamTemplateError,
  builtinTemplates,
  createTemplate,
  deleteTemplate,
  duplicateTemplate,
  getTemplate,
  listTemplates,
  snapshotTeamDefinition,
  updateTemplate,
} from '../lib/team-templates.js'
import { readTeam, writeTeam } from '../lib/state.js'

const requireTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href)
const noop = () => {}
const tempDir = prefix => mkdtemp(join(tmpdir(), prefix))

async function rejectsTemplate(promise, code, status, messagePart) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof TeamTemplateError, 'expected TeamTemplateError, got ' + String(error))
    assert.equal(error.code, code)
    assert.equal(error.status, status)
    if (messagePart !== undefined) assert.ok(error.message.includes(messagePart), 'unexpected message: ' + error.message)
    return true
  })
}

function sampleDefinition() {
  return {
    name: 'Feature Delivery',
    goal: 'Ship a bounded, verified feature.',
    description: 'Reusable requirements -> implementation -> review flow.',
    protocol: 'Report progress early; keep scope tight.',
    executionPrompt: 'Respect the assigned scope.',
    taskPlanning: 'seed',
    members: [
      { name: 'researcher', role: 'requirements analyst', provider: 'lab', model: 'reasoner', reasoning_effort: 'high', tool_policy: 'reviewer', executionPrompt: 'Write bounded acceptance criteria.' },
      { name: 'builder', role: 'implementer', provider: 'lab', model: 'coder', fallback: { provider: 'backup', model: 'alt' }, executionPrompt: 'Implement only the in-scope change.' },
      { name: 'checker', role: 'reviewer', executionPrompt: 'Review independently.' },
    ],
    tasks: [
      { id: 'requirements', subject: 'Define acceptance', assignee: 'researcher', kind: 'requirements', objective: 'Capture verifiable criteria', acceptance: ['criteria written'], deliverables: ['REQ.md'] },
      { id: 'implementation', subject: 'Build feature', assignee: 'builder', dependencies: ['requirements'], kind: 'implementation', objective: 'Implement the feature', inScope: ['src/'], verify: ['npm test'], acceptance: ['tests pass'] },
      { id: 'review', subject: 'Review implementation', assignee: 'checker', dependencies: ['implementation'], kind: 'review', reviewedTaskId: 'implementation', objective: 'Check independently', acceptance: ['verdict recorded'] },
    ],
  }
}

test('built-in templates are read-only, cannot be mutated, and can be duplicated', async () => {
  const dir = await tempDir('agentteams-tpl-builtin-')
  try {
    const path = join(dir, 'templates.json')
    const builtins = builtinTemplates()
    assert.deepEqual(builtins.map(item => item.id), ['builtin-research', 'builtin-code-delivery', 'builtin-qa-review'])
    assert.ok(builtins.every(item => item.builtin === true && item.readOnly === true && item.schemaVersion === TEMPLATE_SCHEMA_VERSION))
    const listed = await listTemplates({ path })
    assert.equal(listed.length, 3)
    assert.ok(listed.every(item => item.readOnly === true))
    const original = await getTemplate('builtin-research', { path })
    assert.equal(original.readOnly, true)
    assert.ok(original.definition.goal.length > 0)
    await rejectsTemplate(updateTemplate('builtin-research', { name: 'Hijacked', goal: 'Changed', members: [{ name: 'solo' }], tasks: [] }, { path }), 'immutable', 403, 'read-only')
    await rejectsTemplate(deleteTemplate('builtin-research', { path }), 'immutable', 403, 'read-only')
    const after = await getTemplate('builtin-research', { path })
    assert.deepEqual(after.definition, original.definition)
    const copy = await duplicateTemplate('builtin-research', { name: 'My Research' }, { path })
    assert.equal(copy.builtin, false)
    assert.equal(copy.readOnly, false)
    assert.equal(copy.version, 1)
    assert.equal(copy.name, 'My Research')
    assert.ok(copy.id !== 'builtin-research' && copy.id.startsWith('my-research'))
    assert.deepEqual(copy.definition, original.definition)
    await rejectsTemplate(createTemplate({ id: 'builtin-custom', name: 'Bad', goal: 'x', members: [{ name: 'a' }], tasks: [] }, { path }), 'invalid', 400, 'reserved')
    const copy2 = await duplicateTemplate('builtin-research', {}, { path })
    assert.equal(copy2.name, 'Research Team copy')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('custom templates persist across processes with versioning, duplicate and delete', async () => {
  const dir = await tempDir('agentteams-tpl-crud-')
  try {
    const path = join(dir, 'nested', 'templates.json')
    const created = await createTemplate(sampleDefinition(), { path })
    assert.match(created.id, /^[a-z0-9][a-z0-9-]{0,63}$/)
    assert.equal(created.builtin, false)
    assert.equal(created.readOnly, false)
    assert.equal(created.version, 1)
    assert.equal(created.source, 'manual')
    assert.equal(created.schemaVersion, TEMPLATE_SCHEMA_VERSION)
    assert.ok(created.createdAt && created.updatedAt)
    assert.equal(created.definition.goal, sampleDefinition().goal)
    assert.equal(created.definition.members.length, 3)
    assert.equal(created.definition.tasks.length, 3)

    // A fresh process reading the on-disk store sees the same template.
    const moduleUrl = new URL('../lib/team-templates.js', import.meta.url).href
    const script = 'const m = await import(' + JSON.stringify(moduleUrl) + '); const t = await m.getTemplate(' + JSON.stringify(created.id) + ', { path: ' + JSON.stringify(path) + ' }); process.stdout.write(JSON.stringify({ version: t.version, goal: t.definition.goal, members: t.definition.members.map(x => x.name), tasks: t.definition.tasks.length }));'
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    assert.deepEqual(JSON.parse(child.stdout), { version: 1, goal: sampleDefinition().goal, members: ['researcher', 'builder', 'checker'], tasks: 3 })

    // Missing store reads cleanly, and never creates files on read.
    const missing = join(dir, 'missing', 'templates.json')
    assert.equal((await listTemplates({ path: missing })).length, 3)
    await assert.rejects(stat(missing))

    const updated = await updateTemplate(created.id, {
      name: 'Feature Delivery v2',
      goal: 'Ship v2 with a smaller roster.',
      members: [{ name: 'solo', role: 'generalist' }],
      tasks: [{ id: 'work', subject: 'Do the work', assignee: 'solo', kind: 'work' }],
    }, { path })
    assert.equal(updated.id, created.id)
    assert.equal(updated.version, 2)
    assert.equal(updated.createdAt, created.createdAt)
    assert.equal(updated.source, 'manual')
    assert.equal(updated.name, 'Feature Delivery v2')
    assert.equal(updated.definition.members.length, 1)
    assert.equal(updated.definition.tasks.length, 1)
    assert.equal((await getTemplate(created.id, { path })).version, 2)

    const dup = await duplicateTemplate(created.id, {}, { path })
    assert.equal(dup.name, 'Feature Delivery v2 copy')
    assert.equal(dup.version, 1)
    assert.equal(dup.source, 'manual')
    assert.notEqual(dup.id, created.id)
    assert.equal(dup.id, 'feature-delivery-v2-copy')
    assert.deepEqual(dup.definition, updated.definition)

    let listed = await listTemplates({ path })
    assert.equal(listed.length, 5)
    assert.deepEqual(listed.slice(0, 3).map(item => item.id), ['builtin-research', 'builtin-code-delivery', 'builtin-qa-review'])
    assert.deepEqual(listed.slice(3).map(item => item.name), ['Feature Delivery v2', 'Feature Delivery v2 copy'])

    assert.deepEqual(await deleteTemplate(dup.id, { path }), { id: dup.id, deleted: true })
    assert.equal(await getTemplate(dup.id, { path }), undefined)
    await rejectsTemplate(deleteTemplate(dup.id, { path }), 'not_found', 404)
    await rejectsTemplate(updateTemplate(dup.id, { name: 'Ghost', goal: 'x', members: [{ name: 'a' }], tasks: [] }, { path }), 'not_found', 404)
    await rejectsTemplate(duplicateTemplate('does-not-exist', {}, { path }), 'not_found', 404)
    assert.equal(await getTemplate('../escape', { path }), undefined)
    await rejectsTemplate(deleteTemplate('../escape', { path }), 'not_found', 404)
    listed = await listTemplates({ path })
    assert.equal(listed.length, 4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid, cyclic and hostile template definitions are rejected without touching the store', async () => {
  const dir = await tempDir('agentteams-tpl-invalid-')
  try {
    const path = join(dir, 'templates.json')
    const valid = { name: 'Valid', goal: 'Do the work.', members: [{ name: 'worker' }], tasks: [] }
    const input = overrides => ({ ...valid, ...overrides })
    await rejectsTemplate(createTemplate(input({ name: undefined }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ name: '   ' }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ goal: undefined }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ goal: '   ' }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ members: [] }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ members: [{ name: 'captain' }] }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ members: [{ name: 'dup' }, { name: 'dup' }] }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ members: [{ name: 'p', provider: 'lab' }] }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ tasks: [{ id: 'a', subject: 'A', assignee: 'ghost' }] }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ tasks: [{ id: 'a', subject: 'A', assignee: 'worker', dependencies: ['missing'] }] }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ tasks: [{ id: 'a', subject: 'A', assignee: 'worker', dependencies: ['a'] }] }), { path }), 'invalid', 400, 'depend on itself')
    await rejectsTemplate(createTemplate(input({
      tasks: [
        { id: 'a', subject: 'A', assignee: 'worker', dependencies: ['b'] },
        { id: 'b', subject: 'B', assignee: 'worker', dependencies: ['a'] },
      ],
    }), { path }), 'invalid', 400, 'cycle')
    await rejectsTemplate(createTemplate(input({ name: 'x'.repeat(121) }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ goal: 'x'.repeat(4001) }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ name: 'bad' + String.fromCharCode(7) + 'name' }), { path }), 'invalid', 400, 'control characters')
    await rejectsTemplate(createTemplate({ ...valid, extra: 'not allowed' }, { path }), 'invalid', 400, 'not allowed')
    await rejectsTemplate(createTemplate(JSON.parse('{"__proto__":{"polluted":true},"name":"Pollute","goal":"g","members":[{"name":"a"}],"tasks":[]}'), { path }), 'invalid', 400)
    assert.equal({}.polluted, undefined)
    await rejectsTemplate(createTemplate(input({ members: Array.from({ length: MAX_TEMPLATE_MEMBERS + 1 }, (_, index) => ({ name: 'm' + index })) }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ members: [{ name: 'a' }, { name: 'b' }] }), { path, maxMembers: 1 }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ id: 'Bad_ID' }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(null, { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate('not-an-object', { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ tasks: 'not-an-array' }), { path }), 'invalid', 400)
    await rejectsTemplate(createTemplate(input({ tasks: [{ id: 'a', subject: 'A', assignee: 'worker', dependencies: 'nope' }] }), { path }), 'invalid', 400)
    // Nothing above wrote a store file.
    await assert.rejects(stat(path))
    const ok = await createTemplate(valid, { path })
    assert.equal(ok.version, 1)
    // Updating to an invalid definition leaves the stored record untouched.
    await rejectsTemplate(updateTemplate(ok.id, { name: 'Valid', goal: '', members: [{ name: 'worker' }], tasks: [] }, { path }), 'invalid', 400)
    assert.equal((await getTemplate(ok.id, { path })).version, 1)
    // Custom store limit (100) reports a limit error.
    for (let index = 1; index < MAX_CUSTOM_TEMPLATES; index += 1) {
      await createTemplate({ name: 'Bulk ' + index, goal: 'More work.', members: [{ name: 'worker' }], tasks: [] }, { path })
    }
    await rejectsTemplate(createTemplate({ name: 'Overflow', goal: 'More work.', members: [{ name: 'worker' }], tasks: [] }, { path }), 'limit', 409, 'limit reached')
    await rejectsTemplate(duplicateTemplate(ok.id, {}, { path }), 'limit', 409, 'limit reached')
    assert.equal(MAX_CUSTOM_TEMPLATES, 100)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent writes serialize, leaves no lock behind, and corrupt stores are quarantined', async () => {
  const dir = await tempDir('agentteams-tpl-concurrency-')
  try {
    const path = join(dir, 'templates.json')
    const created = await Promise.all(Array.from({ length: 12 }, (_, index) => createTemplate({
      name: 'Concurrent ' + index,
      goal: 'Parallel work ' + index,
      members: [{ name: 'worker' }],
      tasks: [],
    }, { path })))
    assert.equal(created.length, 12)
    assert.equal(new Set(created.map(item => item.id)).size, 12)
    const listed = await listTemplates({ path })
    assert.equal(listed.length, 15)
    const raw = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(raw.schemaVersion, TEMPLATE_SCHEMA_VERSION)
    assert.equal(raw.templates.length, 12)
    assert.deepEqual(raw.templates.map(item => item.name).sort(), Array.from({ length: 12 }, (_, index) => 'Concurrent ' + index).sort())
    assert.ok(!(await readdir(dirname(path))).some(name => name.endsWith('.lock')))

    // Concurrent updates serialize and increment the version once per writer.
    const target = created[0].id
    const updated = await Promise.all(Array.from({ length: 5 }, (_, index) => updateTemplate(target, {
      name: 'Concurrent ' + index,
      goal: 'Revised goal ' + index,
      members: [{ name: 'worker' }],
      tasks: [],
    }, { path })))
    assert.deepEqual(updated.map(item => item.version).sort((a, b) => a - b), [2, 3, 4, 5, 6])
    assert.equal((await getTemplate(target, { path })).version, 6)

    const corruptDir = join(dir, 'corrupt')
    const corruptPath = join(corruptDir, 'templates.json')
    await mkdir(corruptDir, { recursive: true })
    await writeFile(corruptPath, '{ definitely not json', 'utf8')
    const afterCorruption = await listTemplates({ path: corruptPath })
    assert.equal(afterCorruption.length, 3)
    assert.ok(afterCorruption.every(item => item.readOnly === true))
    assert.ok((await readdir(corruptDir)).some(name => name.startsWith('templates.json.corrupt-')))
    assert.equal(await getTemplate('some-custom-id', { path: corruptPath }), undefined)
    const recovered = await createTemplate({ name: 'Recovered', goal: 'Work after corruption.', members: [{ name: 'worker' }], tasks: [] }, { path: corruptPath })
    assert.equal(recovered.version, 1)
    assert.equal((await listTemplates({ path: corruptPath })).length, 4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('snapshotTeamDefinition strips runtime fields, maps local refs and redacts secrets', async () => {
  const dir = await tempDir('agentteams-tpl-snapshot-')
  try {
    const path = join(dir, 'templates.json')
    const secretBearer = 'Bearer abcdefghijklmnop12345'
    const team = {
      id: 'team-internal-9',
      name: 'Internal Team Name',
      description: 'Improve checkout; API_TOKEN=supersecret12345',
      profile: {
        name: 'inline-plan',
        description: 'Profile description; API_TOKEN=profileSecret98765',
        protocol: 'Ask before changing scope.',
        executionPrompt: 'Stay inside the assigned scope.',
        taskPlanning: 'seed',
      },
      captainSessionId: 'cap-session-secret',
      createdAt: 123,
      members: [
        { id: 'member-internal-1', name: 'analyst', role: 'analyst', provider: 'lab', model: 'reasoner', reasoningEffort: 'high', executionPrompt: 'Analyze. Authorization: ' + secretBearer, fallback: { provider: 'backup', model: 'alt' }, toolPolicy: 'reviewer', joinedAt: 123, status: 'working', activeProvider: 'lab', activeModel: 'reasoner', output: 'private result' },
        { id: 'member-internal-2', name: 'engineer', role: 'engineer', provider: 'lab', model: 'coder', executionPrompt: 'Build; PASSWORD=hunter2secret', joinedAt: 124, status: 'idle' },
        { id: 'member-removed', name: 'removed-one', role: 'x', provider: 'lab', model: 'coder', executionPrompt: 'gone', joinedAt: 125, status: 'removed' },
      ],
      tasks: [
        { id: 't-internal-1', profileSeedId: 'seed-a', subject: 'Write spec', description: 'Spec; token=abcdef123456', status: 'completed', assignee: 'analyst', dependencies: [], kind: 'requirements', objective: 'Clarify', acceptance: ['spec exists'], deliverables: ['SPEC.md'], attempt: 2, createdAt: 1, updatedAt: 2, output: 'done output', artifacts: [{ path: 'secret.txt' }], result: 'ok' },
        { id: 't-internal-2', profileSeedId: 'seed-b', subject: 'Implement', description: 'Build it', status: 'in_progress', assignee: 'engineer', dependencies: ['t-internal-1'], kind: 'implementation', objective: 'Build', inScope: ['src/'], verify: ['npm test'], acceptance: ['tests pass'], attempt: 1, createdAt: 3, updatedAt: 4, output: 'private output', artifacts: [] },
        { id: 't-internal-3', profileSeedId: 'seed-c', subject: 'Review', description: 'Review it', status: 'pending', assignee: 'analyst', dependencies: ['t-internal-2'], kind: 'review', reviewedTaskId: 't-internal-2', objective: 'Review', acceptance: ['verdict'], createdAt: 5, updatedAt: 6 },
      ],
      taskSeq: 3,
      phase: 'running',
    }
    const snapshot = snapshotTeamDefinition(team, { name: 'Checkout Blueprint' })
    assert.equal(snapshot.name, 'Checkout Blueprint')
    assert.ok(snapshot.goal.startsWith('Improve checkout;'))
    assert.ok(snapshot.goal.includes('[REDACTED]'))
    assert.ok(!snapshot.goal.includes('supersecret12345'))
    assert.equal(snapshot.taskPlanning, 'seed')
    assert.equal(snapshot.description, 'Profile description; API_TOKEN=[REDACTED]')
    assert.equal(snapshot.protocol, 'Ask before changing scope.')
    assert.equal(snapshot.executionPrompt, 'Stay inside the assigned scope.')
    assert.deepEqual(snapshot.members.map(member => member.name), ['analyst', 'engineer'])
    assert.ok(!('captain' in snapshot))
    for (const member of snapshot.members) {
      for (const key of ['id', 'status', 'output', 'joinedAt', 'activeProvider', 'activeModel', 'fallbackActive']) assert.ok(!(key in member), 'member leaks ' + key)
    }
    assert.equal(snapshot.members[0].reasoning_effort, 'high')
    assert.equal(snapshot.members[0].tool_policy, 'reviewer')
    assert.deepEqual(snapshot.members[0].fallback, { provider: 'backup', model: 'alt' })
    assert.ok(snapshot.members[0].executionPrompt.includes('Bearer [REDACTED]'))
    assert.ok(!snapshot.members[0].executionPrompt.includes('abcdefghijklmnop12345'))
    assert.ok(snapshot.members[1].executionPrompt.includes('PASSWORD=[REDACTED]'))
    assert.ok(!snapshot.members[1].executionPrompt.includes('hunter2secret'))
    assert.deepEqual(snapshot.tasks.map(task => task.id), ['t1', 't2', 't3'])
    const [spec, impl, review] = snapshot.tasks
    assert.equal(spec.assignee, 'analyst')
    assert.equal(spec.kind, 'requirements')
    assert.deepEqual(spec.acceptance, ['spec exists'])
    assert.deepEqual(spec.deliverables, ['SPEC.md'])
    assert.ok(spec.description.includes('token=[REDACTED]'))
    assert.ok(!spec.description.includes('abcdef123456'))
    assert.deepEqual(impl.dependencies, ['t1'])
    assert.deepEqual(impl.inScope, ['src/'])
    assert.deepEqual(impl.verify, ['npm test'])
    assert.deepEqual(review.dependencies, ['t2'])
    assert.equal(review.reviewedTaskId, 't2')
    for (const task of snapshot.tasks) {
      for (const key of ['status', 'attempt', 'createdAt', 'updatedAt', 'output', 'artifacts', 'result', 'profileSeedId']) assert.ok(!(key in task), 'task leaks ' + key)
    }
    const stored = await createTemplate(snapshot, { path, source: 'snapshot' })
    assert.equal(stored.source, 'snapshot')
    const rawText = await readFile(path, 'utf8')
    for (const leak of ['team-internal-9', 'member-internal-1', 't-internal-1', 'cap-session-secret', 'private result', 'private output', 'secret.txt', 'supersecret12345', 'abcdefghijklmnop12345', 'hunter2secret', 'abcdef123456', 'profileSecret98765', 'Internal Team Name', 'removed-one']) {
      assert.ok(!rawText.includes(leak), 'stored template leaks ' + leak)
    }
    // Goal override wins; team name is the default template name.
    const overridden = snapshotTeamDefinition(team, { goal: 'Plain override goal' })
    assert.equal(overridden.goal, 'Plain override goal')
    assert.equal(overridden.name, 'Internal Team Name')

    await assert.rejects(async () => snapshotTeamDefinition({ ...team, members: [] }, {}), /no (active )?members/i)
    await assert.rejects(async () => snapshotTeamDefinition({ ...team, members: [team.members[0]], tasks: [team.tasks[1]] }, {}), /assignee/i)
    await assert.rejects(async () => snapshotTeamDefinition({ ...team, name: '   ', description: '', profile: { name: 'inline-plan', taskPlanning: 'seed' }, members: [team.members[0]], tasks: [] }, { name: 'Named' }), /goal/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function mountFixture() {
  const workspace = await tempDir('agentteams-tpl-tools-')
  const host = new Context()
  const prompt = host.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await prompt.await()
  const runtime = host.plugin(ToolRuntime, { mode: 'native' })
  await runtime.await()
  const definitions = []
  const agents = []
  const followups = []
  const pluginCtx = {
    on: () => noop,
    effect: setup => setup(),
    logger: { warn: noop, debug: noop },
    tools: { register: definition => definitions.push(definition) },
    agents: { get: id => agents.find(agent => agent.id === id) },
    llm: { async resolveCallConfig(config) { return config }, async listModels() { return [] } },
    subagents: { followup: async (...args) => { followups.push(args) }, registerContinuableSetup: () => noop },
  }
  const teamsRuntime = registerAgentTeamsTools(pluginCtx, {
    stateDir: '.agent-teams',
    memberProvider: 'spawn',
    memberMaxDepth: 0,
    maxMembers: 8,
    templateStorePath: join(workspace, '.agent-teams', 'templates.json'),
  })
  let owned
  const business = host.plugin({
    inject: ['tools'],
    apply(ctx) {
      owned = ctx
      for (const definition of definitions) ctx.tools.register(definition)
      ctx.provide('agents', { list: () => agents })
    },
  })
  await business.await()
  let seq = 0
  const createAgent = (id, status = 'idle') => {
    const events = []
    const agent = {
      id,
      status,
      options: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'high' },
      session: {
        id,
        header: { cwd: workspace, seedLength: 0 },
        events,
        inheritedEventCount: 0,
        get seq() { return events.length },
        snapshotEvents: () => events.slice(),
        eventAt: index => events[index],
        requestHeader: () => ({ config: { provider: 'primary-provider', model: 'primary-model', reasoningEffort: 'high' } }),
        append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event },
      },
    }
    const scope = createScope(owned, agent)
    agent.ctx = scope.ctx
    agents.push(agent)
    return agent
  }
  const executeTool = (agent, name, args) => host.tools.execute({
    name,
    arguments: args,
    callId: 'tpl-' + name + '-' + (++seq),
    agent,
    signal: new AbortController().signal,
  })
  const stateRoot = join(workspace, '.agent-teams')
  return {
    workspace,
    stateRoot,
    createAgent,
    executeTool,
    followups,
    runtime: teamsRuntime,
    dispose: () => rm(workspace, { recursive: true, force: true }),
  }
}

test('AI template tools save, inspect, update, delete and stage teams without approving them', async () => {
  const fixture = await mountFixture()
  try {
    const captain = fixture.createAgent('template-captain')

    const listed = await fixture.executeTool(captain, 'agent_teams_list_templates', {})
    assert.equal(listed.isError, false, JSON.stringify(listed))
    assert.deepEqual(listed.value.templates.slice(0, 3).map(item => item.template_id), ['builtin-research', 'builtin-code-delivery', 'builtin-qa-review'])
    assert.ok(listed.value.templates.slice(0, 3).every(item => item.read_only === true && item.builtin === true))
    assert.equal(listed.value.templates.length, 3)

    const got = await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: 'builtin-code-delivery' })
    assert.equal(got.isError, false, JSON.stringify(got))
    assert.equal(got.value.read_only, true)
    const builtinDefinition = JSON.parse(got.value.definition_json)
    assert.ok(builtinDefinition.goal.length > 0)
    assert.ok(builtinDefinition.members.length >= 1)
    assert.ok(builtinDefinition.tasks.length >= 1)
    const absent = await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: 'no-such-template' })
    assert.equal(absent.isError, true)
    assert.ok(JSON.stringify(absent).includes('not found'))

    const unnamed = await fixture.executeTool(captain, 'agent_teams_save_template', { goal: 'x', members: [{ name: 'worker' }], tasks: [] })
    assert.equal(unnamed.isError, true)
    const ghostAssignee = await fixture.executeTool(captain, 'agent_teams_save_template', {
      name: 'Bad', goal: 'x', members: [{ name: 'worker' }], tasks: [{ id: 'a', subject: 'A', assignee: 'ghost' }],
    })
    assert.equal(ghostAssignee.isError, true)

    const definition = sampleDefinition()
    const saved = await fixture.executeTool(captain, 'agent_teams_save_template', definition)
    assert.equal(saved.isError, false, JSON.stringify(saved))
    assert.equal(saved.value.action, 'created')
    assert.equal(saved.value.source, 'manual')
    assert.equal(saved.value.version, 1)
    assert.equal(saved.value.member_count, 3)
    assert.equal(saved.value.task_count, 3)
    assert.equal(saved.value.read_only, false)
    assert.equal(saved.value.builtin, false)
    const templateId = saved.value.template_id

    const inlineGet = await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: templateId })
    assert.equal(inlineGet.isError, false, JSON.stringify(inlineGet))
    const parsed = JSON.parse(inlineGet.value.definition_json)
    assert.equal(parsed.goal, definition.goal)
    assert.equal(parsed.protocol, definition.protocol)
    assert.deepEqual(parsed.members.map(member => member.name), ['researcher', 'builder', 'checker'])
    assert.equal(parsed.members[0].reasoning_effort, 'high')
    assert.equal(parsed.members[0].tool_policy, 'reviewer')
    assert.deepEqual(parsed.members[1].fallback, { provider: 'backup', model: 'alt' })
    assert.deepEqual(parsed.tasks.map(task => task.id), ['requirements', 'implementation', 'review'])
    assert.deepEqual(parsed.tasks[1].dependencies, ['requirements'])
    assert.equal(parsed.tasks[2].reviewedTaskId, 'implementation')
    assert.deepEqual(parsed.tasks[1].verify, ['npm test'])
    assert.deepEqual(parsed.tasks[0].acceptance, ['criteria written'])

    // Automatic approval is refused outright; nothing is written to the workspace.
    const automatic = await fixture.executeTool(captain, 'agent_teams_create_from_template', { template_id: templateId, approval: 'automatic' })
    assert.equal(automatic.isError, true)
    assert.equal(automatic.isError, true)
    assert.ok(JSON.stringify(automatic).includes('approval'), JSON.stringify(automatic))
    assert.deepEqual((await readdir(fixture.stateRoot)).filter(name => !name.startsWith('templates.json')), [])

    const staged = await fixture.executeTool(captain, 'agent_teams_create_from_template', { template_id: templateId, approval: 'required', name: 'Staged Internal Team' })
    assert.equal(staged.isError, false, JSON.stringify(staged))
    assert.equal(staged.value.phase, 'staged')
    assert.equal(staged.value.template_id, templateId)
    assert.equal(staged.value.template_version, 1)
    assert.equal(staged.value.task_planning, 'seed')
    assert.equal(staged.value.members.length, 3)
    assert.equal(staged.value.tasks.length, 3)
    assert.ok(staged.value.members.every(member => member.status === 'idle' && member.member_id === ''))
    assert.equal(staged.value.members[0].provider, 'lab')
    assert.equal(staged.value.members[0].model, 'reasoner')
    assert.equal(staged.value.members[0].reasoning_effort, 'high')
    assert.equal(staged.value.members[1].provider, 'lab')
    assert.equal(staged.value.members[1].model, 'coder')
    assert.equal(staged.value.members[2].provider, 'primary-provider')
    assert.equal(staged.value.members[2].model, 'primary-model')
    assert.equal(staged.value.members[2].reasoning_effort, 'high')
    const team = await readTeam(fixture.stateRoot, staged.value.team_id)
    assert.ok(team !== undefined)
    assert.equal(team.phase, 'staged')
    assert.equal(team.planReviewState, 'awaiting_review')
    assert.equal(team.runtimeControl, undefined)
    assert.equal(team.captainSessionId, captain.id)
    assert.equal(team.profile.name, 'template:' + templateId)
    assert.equal(team.profile.protocol, definition.protocol)
    assert.equal(team.profile.taskPlanning, 'seed')
    assert.ok(team.members.every(member => member.id === '' && member.status === 'idle'))
    assert.ok(team.tasks.every(task => task.status === 'pending' && task.attempt === 0))
    const spec = team.tasks.find(task => task.profileSeedId === 'requirements')
    const impl = team.tasks.find(task => task.profileSeedId === 'implementation')
    const review = team.tasks.find(task => task.profileSeedId === 'review')
    assert.equal(spec.kind, 'requirements')
    assert.deepEqual(spec.acceptance, ['criteria written'])
    assert.deepEqual(spec.deliverables, ['REQ.md'])
    assert.equal(impl.kind, 'implementation')
    assert.deepEqual(impl.dependencies, [spec.id])
    assert.deepEqual(impl.inScope, ['src/'])
    assert.deepEqual(impl.verify, ['npm test'])
    assert.equal(review.kind, 'review')
    assert.deepEqual(review.dependencies, [impl.id])
    assert.equal(review.reviewedTaskId, impl.id)
    assert.equal(fixture.followups.length, 0)

    // Add runtime-only noise and secrets to the staged team, then snapshot it.
    team.members[0].id = 'live-member-id-1'
    team.members[0].status = 'working'
    team.members[0].executionPrompt = 'Analyze. Authorization: Bearer secretBearerToken123456789'
    team.members[0].output = 'private member output text'
    team.tasks[0].status = 'completed'
    team.tasks[0].attempt = 3
    team.tasks[0].output = 'private task output text'
    team.tasks[0].artifacts = [{ name: 'artifact-secret.txt', path: 'artifact-secret.txt' }]
    await writeTeam(fixture.stateRoot, team)

    const snapshotSave = await fixture.executeTool(captain, 'agent_teams_save_template', { team_id: staged.value.team_id, name: 'Snapshot Delivery Blueprint' })
    assert.equal(snapshotSave.isError, false, JSON.stringify(snapshotSave))
    assert.equal(snapshotSave.value.action, 'created')
    assert.equal(snapshotSave.value.source, 'snapshot')
    assert.equal(snapshotSave.value.name, 'Snapshot Delivery Blueprint')
    assert.equal(snapshotSave.value.member_count, 3)
    assert.equal(snapshotSave.value.task_count, 3)
    const snapshotGet = await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: snapshotSave.value.template_id })
    assert.equal(snapshotGet.isError, false, JSON.stringify(snapshotGet))
    const snap = JSON.parse(snapshotGet.value.definition_json)
    assert.equal(snap.goal, definition.goal)
    assert.equal(snap.description, definition.description)
    assert.equal(snap.protocol, definition.protocol)
    assert.equal(snap.executionPrompt, definition.executionPrompt)
    assert.equal(snap.taskPlanning, 'seed')
    assert.deepEqual(snap.members.map(member => member.name), ['researcher', 'builder', 'checker'])
    assert.ok(snap.members.every(member => !('id' in member) && !('status' in member) && !('output' in member)))
    assert.ok(snap.members[0].executionPrompt.includes('Bearer [REDACTED]'))
    assert.ok(!snap.members[0].executionPrompt.includes('secretBearerToken123456789'))
    assert.deepEqual(snap.tasks.map(task => task.id), ['t1', 't2', 't3'])
    assert.deepEqual(snap.tasks[1].dependencies, ['t1'])
    assert.deepEqual(snap.tasks[2].dependencies, ['t2'])
    assert.equal(snap.tasks[2].reviewedTaskId, 't2')
    assert.equal(snap.tasks[1].kind, 'implementation')
    assert.deepEqual(snap.tasks[1].inScope, ['src/'])
    assert.deepEqual(snap.tasks[0].acceptance, ['criteria written'])
    assert.ok(snap.tasks.every(task => !('status' in task) && !('attempt' in task) && !('output' in task) && !('artifacts' in task)))
    const rawSnapshotText = await readFile(join(fixture.workspace, '.agent-teams', 'templates.json'), 'utf8')
    for (const leak of ['live-member-id-1', 'private member output text', 'private task output text', 'secretBearerToken123456789', 'artifact-secret.txt', 'template-captain', staged.value.team_id]) {
      assert.ok(!rawSnapshotText.includes(leak), 'stored snapshot leaks ' + leak)
    }
    // The snapshot rule rejects mixing team_id with inline definitions.
    const mixed = await fixture.executeTool(captain, 'agent_teams_save_template', { team_id: staged.value.team_id, name: 'Mixed', goal: 'x', members: [{ name: 'a' }], tasks: [] })
    assert.equal(mixed.isError, true)
    const unknownTeam = await fixture.executeTool(captain, 'agent_teams_save_template', { team_id: 'no-such-team', name: 'Ghost' })
    assert.equal(unknownTeam.isError, true)

    // Inline update via template_id bumps version and keeps the id.
    const updated = await fixture.executeTool(captain, 'agent_teams_save_template', {
      template_id: templateId,
      name: 'Template Tool Team v2',
      goal: 'Updated inline goal',
      description: parsed.description,
      protocol: parsed.protocol,
      executionPrompt: parsed.executionPrompt,
      taskPlanning: parsed.taskPlanning,
      members: parsed.members,
      tasks: parsed.tasks,
    })
    assert.equal(updated.isError, false, JSON.stringify(updated))
    assert.equal(updated.value.action, 'updated')
    assert.equal(updated.value.template_id, templateId)
    assert.equal(updated.value.version, 2)
    assert.equal(updated.value.name, 'Template Tool Team v2')
    const updatedGet = await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: templateId })
    assert.equal(JSON.parse(updatedGet.value.definition_json).goal, 'Updated inline goal')

    // Built-ins cannot be overwritten or deleted through tools.
    const builtinUpdate = await fixture.executeTool(captain, 'agent_teams_save_template', { template_id: 'builtin-research', name: 'Hijack', goal: 'x', members: [{ name: 'a' }], tasks: [] })
    assert.equal(builtinUpdate.isError, true)
    assert.ok(JSON.stringify(builtinUpdate).includes('read-only'))
    const builtinDelete = await fixture.executeTool(captain, 'agent_teams_delete_template', { template_id: 'builtin-research' })
    assert.equal(builtinDelete.isError, true)
    assert.ok(JSON.stringify(builtinDelete).includes('read-only'))
    assert.equal((await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: 'builtin-research' })).value.version, 1)

    const temp = await fixture.executeTool(captain, 'agent_teams_save_template', { name: 'Temp To Delete', goal: 'Temporary work.', members: [{ name: 'a' }], tasks: [] })
    assert.equal(temp.isError, false, JSON.stringify(temp))
    const removed = await fixture.executeTool(captain, 'agent_teams_delete_template', { template_id: temp.value.template_id })
    assert.equal(removed.isError, false, JSON.stringify(removed))
    assert.deepEqual(removed.value, { template_id: temp.value.template_id, deleted: true })
    const gone = await fixture.executeTool(captain, 'agent_teams_get_template', { template_id: temp.value.template_id })
    assert.equal(gone.isError, true)
    const missingTemplate = await fixture.executeTool(captain, 'agent_teams_create_from_template', { template_id: 'no-such-template', approval: 'required' })
    assert.equal(missingTemplate.isError, true)
    assert.ok(JSON.stringify(missingTemplate).includes('not found'))
  } finally {
    await fixture.dispose()
  }
})

function createWebHarness(getGate, register) {
  const routes = []
  const raw = {
    register(route) {
      // DSH WebServer.register stores routes in separate exact/prefix tables and
      // throws on duplicate (kind, path) registrations.
      if (routes.some(item => item.kind === route.kind && item.path === route.path)) {
        throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
      }
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  const server = authenticatedWebRoutes(raw, getGate)
  const dispose = register(server)
  let seq = 0
  async function call(method, path, body) {
    // Mirror the shipped DSH 0.4.1-alpha.1 host (dsh-host-webserver WebServer.match):
    // exact pathname first, then longest prefix on a slash boundary —
    // `pathname === prefix || pathname.startsWith(prefix + '/')`.
    // A raw startsWith(item.path) fake hid the real-host trailing-slash bug.
    const pathname = new URL(path, 'http://x').pathname
    let route = routes.find(item => item.kind === 'exact' && item.path === pathname)
    if (route === undefined) {
      for (const item of routes) {
        if (item.kind !== 'prefix') continue
        if (pathname !== item.path && !pathname.startsWith(`${item.path}/`)) continue
        if (route === undefined || item.path.length > route.path.length) route = item
      }
    }
    if (route === undefined) return { status: 404, json: { error: 'no route' }, text: '' }
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const req = Readable.from(payload)
    req.method = method
    req.url = path
    req.headers = {}
    const chunks = []
    let status = 0
    let headers = {}
    const res = {
      writeHead(code, extra = {}) { status = code; headers = { ...headers, ...extra }; return res },
      end(data) { if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data))) },
    }
    await route.handler(req, res, undefined)
    const text = Buffer.concat(chunks).toString('utf8')
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status, headers, text, json, seq: ++seq }
  }
  return { routes, call, dispose }
}

test('fake web host mirrors real DSH prefix matching and reproduces the trailing-slash failure', async () => {
  const gate = { current: { requestRejection: () => undefined } }
  const prefix = TEMPLATE_ROUTES_PREFIX
  const brokenHits = []
  // A deliberately broken registration proves the harness rejects the old shape.
  const broken = createWebHarness(() => gate.current, server => server.register({
    kind: 'prefix',
    path: prefix + '/',
    handler: (_req, res) => {
      brokenHits.push('handler')
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end('{"broken":true}')
    },
  }))
  try {
    assert.equal((await broken.call('GET', prefix + '/rc-lab-template')).status, 404)
    assert.equal((await broken.call('GET', prefix + '/rc-lab-template?x=1')).status, 404)
    assert.equal((await broken.call('PUT', prefix + '/rc-lab-template')).status, 404)
    assert.equal((await broken.call('DELETE', prefix + '/rc-lab-template')).status, 404)
    assert.equal((await broken.call('POST', prefix + '/snapshot')).status, 404)
    assert.equal((await broken.call('POST', prefix + '/rc-lab-template/duplicate')).status, 404)
    assert.deepEqual(brokenHits, [])
    // Only the literal slash path or a double slash reaches the old registration.
    assert.equal((await broken.call('GET', prefix + '/')).status, 200)
    assert.equal((await broken.call('GET', prefix + '//rc-lab-template')).status, 200)
    assert.deepEqual(brokenHits, ['handler', 'handler'])
  } finally {
    broken.dispose()
  }

  const hits = []
  const correct = createWebHarness(() => gate.current, server => {
    const disposeExact = server.register({ kind: 'exact', path: prefix, handler: (_req, res) => {
      hits.push('exact')
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end('{"route":"exact"}')
    } })
    const disposePrefix = server.register({ kind: 'prefix', path: prefix, handler: (_req, res) => {
      hits.push('prefix')
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end('{"route":"prefix"}')
    } })
    return () => { disposePrefix(); disposeExact() }
  })
  try {
    // The collection path keeps precedence; item, query, and action paths reach the prefix handler.
    assert.equal((await correct.call('GET', prefix)).json.route, 'exact')
    assert.equal((await correct.call('POST', prefix)).json.route, 'exact')
    for (const [method, path] of [
      ['GET', prefix + '/rc-lab-template'],
      ['GET', prefix + '/rc-lab-template?x=1'],
      ['PUT', prefix + '/rc-lab-template'],
      ['DELETE', prefix + '/rc-lab-template'],
      ['POST', prefix + '/snapshot'],
      ['POST', prefix + '/rc-lab-template/duplicate'],
      ['POST', prefix + '/rc-lab-template/instantiate'],
    ]) {
      assert.equal((await correct.call(method, path)).json.route, 'prefix', `${method} ${path}`)
    }
    assert.equal(hits.filter(hit => hit === 'exact').length, 2)
  } finally {
    correct.dispose()
  }
})

test('authenticated template routes expose CRUD, snapshot and staged instantiation', async () => {
  const fixture = await mountFixture()
  const gate = { current: undefined }
  try {
    const captain = fixture.createAgent('route-captain')
    const harness = createWebHarness(() => gate.current, server => registerTemplateRoutes(server, fixture.runtime, {
      getCaptain: sessionId => sessionId === captain.id ? captain : undefined,
      store: { path: join(fixture.workspace, '.agent-teams', 'templates.json'), maxMembers: 8 },
    }))
    const call = harness.call
    const prefix = TEMPLATE_ROUTES_PREFIX
    // Both registrations use the bare path: exact serves the collection and the
    // prefix must cover single-slash item/action URLs on the real host.
    assert.deepEqual(harness.routes.map(route => [route.kind, route.path]), [['exact', prefix], ['prefix', prefix]])

    // No connection -> 503; rejected gates -> 401/403.
    let response = await call('GET', prefix)
    assert.equal(response.status, 503)
    gate.current = { requestRejection: () => 401 }
    response = await call('GET', prefix)
    assert.equal(response.status, 401)
    gate.current = { requestRejection: () => 403 }
    response = await call('POST', prefix, { name: 'Nope' })
    assert.equal(response.status, 403)
    assert.ok(harness.routes.length > 0)
    assert.ok(harness.routes.every(route => route.auth === 'required'))

    gate.current = { requestRejection: () => undefined }
    response = await call('GET', prefix)
    assert.equal(response.status, 200)
    assert.equal(response.json.templates.length, 3)
    assert.ok(response.json.templates.every(item => item.readOnly === true && item.builtin === true))
    assert.equal(response.headers['cache-control'], 'no-store')
    response = await call('GET', prefix + '/builtin-code-delivery')
    assert.equal(response.status, 200)
    assert.equal(response.json.template.id, 'builtin-code-delivery')
    assert.equal(response.json.template.readOnly, true)
    response = await call('GET', prefix + '/builtin-code-delivery')
    assert.equal(response.status, 200)
    response = await call('POST', prefix, { name: 'Missing goal' })
    assert.equal(response.status, 400)
    assert.equal(response.json.code, 'invalid')
    response = await call('POST', prefix, '{bad json')
    assert.equal(response.status, 400)
    assert.equal(response.json.code, 'invalid_body')
    response = await call('PATCH', prefix)
    assert.equal(response.status, 405)
    response = await call('GET', prefix)
    assert.equal(response.status, 200)

    response = await call('POST', prefix, sampleDefinition())
    assert.equal(response.status, 201, response.text)
    const template = response.json.template
    assert.equal(template.version, 1)
    assert.equal(template.source, 'manual')
    const id = template.id
    response = await call('GET', prefix + '/' + id)
    assert.equal(response.status, 200)
    assert.equal(response.json.template.definition.goal, sampleDefinition().goal)
    response = await call('GET', prefix + '/not-a-template')
    assert.equal(response.status, 404)
    assert.equal(response.json.code, 'not_found')

    const updateBody = {
      name: 'Route Delivery v2',
      goal: 'Route updated goal',
      members: [{ name: 'researcher', role: 'analyst' }, { name: 'builder', role: 'engineer' }, { name: 'checker', role: 'reviewer' }],
      tasks: sampleDefinition().tasks,
    }
    response = await call('PUT', prefix + '/' + id, updateBody)
    assert.equal(response.status, 200, response.text)
    assert.equal(response.json.template.version, 2)
    response = await call('PUT', prefix + '/builtin-research', { name: 'Hijack', goal: 'x', members: [{ name: 'a' }], tasks: [] })
    assert.equal(response.status, 403)
    assert.equal(response.json.code, 'immutable')
    response = await call('DELETE', prefix + '/builtin-research')
    assert.equal(response.status, 403)
    response = await call('POST', prefix + '/' + id + '/duplicate', { name: 'Route Copy' })
    assert.equal(response.status, 201, response.text)
    const copy = response.json.template
    assert.equal(copy.version, 1)
    assert.notEqual(copy.id, id)
    assert.equal(copy.name, 'Route Copy')
    response = await call('GET', prefix + '/builtin-research')
    assert.equal(response.status, 200)

    // Instantiation guard rails.
    response = await call('POST', prefix + '/' + id + '/instantiate', { sessionId: captain.id, approval: 'automatic' })
    assert.equal(response.status, 400)
    assert.equal(response.json.code, 'approval_required')
    response = await call('POST', prefix + '/' + id + '/instantiate', { approval: 'required' })
    assert.equal(response.status, 400)
    assert.equal(response.json.code, 'invalid')
    response = await call('POST', prefix + '/' + id + '/instantiate', { sessionId: 'unknown-captain', approval: 'required' })
    assert.equal(response.status, 409)
    assert.equal(response.json.code, 'captain_unavailable')
    response = await call('POST', prefix + '/not-a-template/instantiate', { sessionId: captain.id, approval: 'required' })
    assert.equal(response.status, 404, response.text)
    assert.equal(response.json.code, 'not_found')
    assert.deepEqual((await readdir(fixture.stateRoot)).filter(name => !name.startsWith('templates.json')), [])

    response = await call('POST', prefix + '/' + id + '/instantiate', { sessionId: captain.id, approval: 'required', name: 'Route Staged Team' })
    assert.equal(response.status, 201, response.text)
    assert.equal(response.json.phase, 'staged')
    assert.equal(response.json.approval, 'required')
    assert.equal(response.json.template_id, id)
    assert.equal(response.json.template_version, 2)
    assert.equal(response.json.team_name, 'Route Staged Team')
    assert.equal(response.json.members, 3)
    assert.equal(response.json.tasks, 3)
    const staged = await readTeam(fixture.stateRoot, response.json.team_id)
    assert.equal(staged.phase, 'staged')
    assert.equal(staged.planReviewState, 'awaiting_review')
    assert.equal(staged.runtimeControl, undefined)
    assert.equal(staged.captainSessionId, captain.id)
    assert.equal(fixture.followups.length, 0)
    assert.ok(staged.tasks.every(task => task.status === 'pending' && task.attempt === 0))
    assert.ok(staged.members.every(member => member.status === 'idle' && member.id === ''))
    // A second team for the same captain is a conflict while the first is owned.
    response = await call('POST', prefix + '/' + id + '/instantiate', { sessionId: captain.id, approval: 'required', name: 'Another Team' })
    assert.equal(response.status, 409)
    assert.equal(response.json.code, 'conflict')

    // Snapshot route saves the exact staged definition without runtime data.
    response = await call('POST', prefix + '/snapshot', { sessionId: captain.id, teamId: staged.id, name: 'Route Snapshot Blueprint' })
    assert.equal(response.status, 201, response.text)
    assert.equal(response.json.template.source, 'snapshot')
    assert.equal(response.json.template.name, 'Route Snapshot Blueprint')
    assert.equal(response.json.template.definition.goal, 'Route updated goal')
    assert.deepEqual(response.json.template.definition.tasks.map(task => task.id), ['t1', 't2', 't3'])
    assert.ok(!response.text.includes('route-captain'))
    assert.ok(!response.text.includes(staged.id))
    response = await call('POST', prefix + '/snapshot', { sessionId: captain.id, teamId: 'no-such-team' })
    assert.equal(response.status, 404)
    response = await call('POST', prefix + '/snapshot', { sessionId: captain.id })
    assert.equal(response.status, 400)

    response = await call('DELETE', prefix + '/' + copy.id)
    assert.equal(response.status, 200)
    assert.deepEqual(response.json, { id: copy.id, deleted: true })
    response = await call('DELETE', prefix + '/' + copy.id)
    assert.equal(response.status, 404)
    response = await call('GET', prefix + '/' + copy.id)
    assert.equal(response.status, 404)
    response = await call('GET', prefix)
    assert.equal(response.json.templates.length, 5)

    // Disposing the route registration removes every registered route.
    harness.dispose()
    assert.equal(harness.routes.length, 0)
  } finally {
    await fixture.dispose()
  }
})
