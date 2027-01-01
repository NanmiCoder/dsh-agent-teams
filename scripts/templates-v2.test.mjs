// Reusable team templates v0.5.0: variables, previews, revision history,
// rollback/clone/diff, portable export/import and planning-only dry runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, readdir, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  TEMPLATE_SCHEMA_VERSION,
  TEMPLATE_ESTIMATE_BASIS,
  TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS,
  TeamTemplateError,
  builtinTemplates,
  cloneTemplate,
  createTemplate,
  diffTemplateDefinitions,
  diffTemplateRevisions,
  dryRunTemplate,
  duplicateTemplate,
  estimateTemplateDryRun,
  exportTemplatePackage,
  getTemplate,
  getTemplateRevision,
  importTemplatePackage,
  listTemplateRevisions,
  listTemplates,
  normalizeTemplateDefinition,
  previewTemplate,
  previewTemplateDefinition,
  resolveTemplateDefinition,
  rollbackTemplate,
  snapshotTeamDefinition,
  templateRevisionDigest,
  templateToProfileConfig,
  updateTemplate,
} from '../lib/team-templates.js'

const tempDir = prefix => mkdtemp(join(tmpdir(), prefix))
const clone = value => JSON.parse(JSON.stringify(value))
// Stored/created inputs carry a template name; a bare definition never does.
const asDefinition = input => { const copy = { ...input }; delete copy.name; return copy }

async function rejectsTemplate(promise, code, status, messagePart) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof TeamTemplateError, 'expected TeamTemplateError, got ' + String(error))
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    if (messagePart !== undefined) assert.ok(error.message.includes(messagePart), 'unexpected message: ' + error.message)
    return true
  })
}

function throwsTemplate(fn, code, messagePart) {
  assert.throws(fn, error => {
    assert.ok(error instanceof TeamTemplateError, 'expected TeamTemplateError, got ' + String(error))
    assert.equal(error.code, code)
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

function variableDefinition() {
  return {
    name: 'Variable Flow',
    goal: 'Ship {{deliverable}} for {{audience}}.',
    description: 'Deliver {{deliverable}} to {{audience}}.',
    protocol: 'Keep {{deliverable}} small.',
    taskPlanning: 'seed',
    members: [
      { name: 'builder', role: '{{role}}', provider: 'lab', model: 'coder', reasoning_effort: 'high', tool_policy: 'coder', executionPrompt: 'Implement {{deliverable}}.' },
      { name: 'checker', role: 'reviewer', executionPrompt: 'Review.' },
    ],
    tasks: [
      { id: 'impl', subject: 'Build {{deliverable}}', assignee: 'builder', kind: 'implementation', objective: 'Objective {{audience}}', inScope: ['src/'], verify: ['npm test'], acceptance: ['tests pass'] },
      { id: 'review', subject: 'Review', assignee: 'checker', dependencies: ['impl'], kind: 'review', reviewedTaskId: 'impl', objective: 'Check independently', acceptance: ['verdict recorded'] },
    ],
    variables: [
      { name: 'deliverable', type: 'string', description: 'What to deliver', required: true, minLength: 2, maxLength: 40 },
      { name: 'audience', type: 'enum', required: false, options: ['internal', 'external'], default: 'internal' },
      { name: 'role', type: 'string', required: false, default: 'builder' },
    ],
  }
}

test('v2 definitions declare typed variables only in free-text fields', () => {
  const normalized = normalizeTemplateDefinition(asDefinition(variableDefinition()))
  assert.equal(TEMPLATE_SCHEMA_VERSION, 2)
  assert.ok(!('name' in normalized))
  assert.deepEqual(normalized.variables, [
    { name: 'deliverable', type: 'string', description: 'What to deliver', required: true, minLength: 2, maxLength: 40 },
    { name: 'audience', type: 'enum', options: ['internal', 'external'], required: false, default: 'internal' },
    { name: 'role', type: 'string', required: false, default: 'builder' },
  ])
  // v1 definitions without variables keep literal braces untouched.
  const plain = asDefinition(variableDefinition())
  delete plain.variables
  const literal = normalizeTemplateDefinition(plain)
  assert.ok(!('variables' in literal))
  const literalPreview = previewTemplateDefinition(literal, {})
  assert.equal(literalPreview.ready, true)
  assert.deepEqual(literalPreview.issues, [])
  assert.equal(literalPreview.definition.goal, 'Ship {{deliverable}} for {{audience}}.')
})

test('variable declarations are validated strictly', () => {
  const withVariables = variables => ({ ...asDefinition(variableDefinition()), variables })
  throwsTemplate(() => normalizeTemplateDefinition(withVariables('nope')), 'invalid', 'template.variables must be an array')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'x', type: 'string', required: true, default: 'x' }])), 'invalid', 'a required variable must not declare a default')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'x', type: 'enum', required: false }])), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'x', type: 'string', required: false, pattern: '[' }])), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'x', type: 'number', required: false, min: 5, max: 1 }])), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'x', type: 'string', required: false }, { name: 'x', type: 'string', required: false }])), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'bad-name', type: 'string', required: false }])), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables([{ name: 'x', type: 'mystery', required: false }])), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition(withVariables(Array.from({ length: 33 }, (_, index) => ({ name: 'v' + index, type: 'string', required: false })))), 'invalid')
  throwsTemplate(() => normalizeTemplateDefinition({ ...asDefinition(variableDefinition()), goal: 'Ship {{undeclared}}.' }), 'invalid', 'template.goal references undeclared template variable "undeclared"')
  const structural = fields => normalizeTemplateDefinition({ ...asDefinition(variableDefinition()), ...fields })
  // Isolate the member field under test so no task points at a removed member.
  throwsTemplate(() => structural({ taskPlanning: 'captain', tasks: [], members: [{ name: 'builder', model: '{{role}}' }] }), 'invalid', 'template.members[0].model cannot use template variable "role"; variables apply only to goal, descriptions, roles and task text fields')
  throwsTemplate(() => structural({ taskPlanning: 'captain', tasks: [], members: [{ name: '{{role}}' }] }), 'invalid', 'template.members[0].name cannot use template variable')
  throwsTemplate(() => structural({ tasks: [{ id: '{{role}}', subject: 'Do it', assignee: 'builder' }] }), 'invalid', 'template.tasks[0].id cannot use template variable')
  throwsTemplate(() => structural({ fallback: { provider: '{{role}}', model: 'm' } }), 'invalid', 'template.fallback.provider cannot use template variable')
  throwsTemplate(() => structural({ fallback: { provider: 'lab', model: '{{role}}' } }), 'invalid', 'template.fallback.model cannot use template variable')
})

test('previews substitute typed variables in one pass without rescanning injected text', () => {
  const rendered = previewTemplateDefinition(asDefinition(variableDefinition()), { deliverable: 'the portal' })
  assert.equal(rendered.ready, true)
  assert.deepEqual(rendered.issues, [])
  assert.deepEqual(rendered.unresolved, [])
  assert.deepEqual(rendered.warnings, [])
  assert.equal(rendered.definition.goal, 'Ship the portal for internal.')
  assert.equal(rendered.definition.description, 'Deliver the portal to internal.')
  assert.equal(rendered.definition.protocol, 'Keep the portal small.')
  assert.equal(rendered.definition.members[0].role, 'builder')
  assert.equal(rendered.definition.members[0].executionPrompt, 'Implement the portal.')
  assert.equal(rendered.definition.members[0].reasoning_effort, 'high')
  assert.equal(rendered.definition.members[0].tool_policy, 'coder')
  assert.equal(rendered.definition.tasks[0].subject, 'Build the portal')
  assert.equal(rendered.definition.tasks[0].objective, 'Objective internal')
  assert.ok(!('variables' in rendered.definition))
  const deliverableState = rendered.variables.find(item => item.name === 'deliverable')
  assert.equal(deliverableState.provided, true)
  assert.equal(deliverableState.resolved, true)
  assert.equal(deliverableState.source, 'value')
  assert.equal(deliverableState.value, 'the portal')
  const audienceState = rendered.variables.find(item => item.name === 'audience')
  assert.equal(audienceState.provided, false)
  assert.equal(audienceState.resolved, true)
  assert.equal(audienceState.source, 'default')
  assert.equal(audienceState.value, 'internal')
  // The original definition is never mutated.
  assert.equal(variableDefinition().goal, 'Ship {{deliverable}} for {{audience}}.')
  // Injected text is never rescanned for placeholders.
  const injected = previewTemplateDefinition(asDefinition(variableDefinition()), { deliverable: '{{audience}}', audience: 'external' })
  assert.equal(injected.ready, true)
  assert.deepEqual(injected.issues, [])
  assert.equal(injected.definition.goal, 'Ship {{audience}} for external.')
})

test('previews report missing, invalid and unknown values without throwing', () => {
  const missing = previewTemplateDefinition(asDefinition(variableDefinition()), {})
  assert.equal(missing.ready, false)
  assert.deepEqual(missing.unresolved, ['deliverable'])
  assert.deepEqual(missing.issues, [{ code: 'missing_required', variable: 'deliverable', message: 'required template variable "deliverable" was not provided' }])
  assert.equal(missing.definition.goal, 'Ship {{deliverable}} for internal.')
  assert.equal(missing.variables.find(item => item.name === 'deliverable').source, 'missing')
  assert.equal(missing.variables.find(item => item.name === 'deliverable').resolved, false)

  const invalid = previewTemplateDefinition(asDefinition(variableDefinition()), { deliverable: 'the portal', audience: 5 })
  assert.equal(invalid.ready, false)
  assert.deepEqual(invalid.unresolved, ['audience'])
  assert.equal(invalid.definition.goal, 'Ship the portal for {{audience}}.')
  const audienceState = invalid.variables.find(item => item.name === 'audience')
  assert.equal(audienceState.provided, true)
  assert.equal(audienceState.resolved, false)
  assert.equal(audienceState.source, 'invalid')
  assert.ok(audienceState.error.length > 0)
  // An invalid supplied value never falls back to the declared default.
  assert.ok(!invalid.definition.goal.includes('internal'))
  assert.ok(invalid.issues.some(issue => issue.code === 'invalid_value' && issue.variable === 'audience'))
  assert.ok(invalid.issues.some(issue => issue.code === 'unresolved_placeholder' && issue.variable === 'audience'))

  const unknown = previewTemplateDefinition(asDefinition(variableDefinition()), { deliverable: 'the portal', extra: 'x' })
  assert.equal(unknown.ready, false)
  assert.deepEqual(unknown.unresolved, [])
  assert.ok(unknown.issues.some(issue => issue.code === 'unknown_variable' && issue.variable === 'extra' && issue.message === 'value "extra" does not match any declared template variable'))
  assert.equal(unknown.definition.goal, 'Ship the portal for internal.')

  throwsTemplate(() => previewTemplateDefinition(asDefinition(variableDefinition()), ['the portal']), 'invalid', 'template variables must be an object mapping variable names to values')
})

test('typed variable values are canonicalized and validated', () => {
  const typed = {
    goal: 'N={{n}} I={{i}} B={{b}} E={{e}} S={{s}} T={{t}} R={{r}}|',
    taskPlanning: 'captain',
    members: [{ name: 'w', model: 'm' }],
    tasks: [],
    variables: [
      { name: 'n', type: 'number', required: true, min: 0, max: 100 },
      { name: 'i', type: 'integer', required: true },
      { name: 'b', type: 'boolean', required: true },
      { name: 'e', type: 'enum', required: true, options: ['red', 'green'] },
      { name: 's', type: 'string', required: true, pattern: '^[a-z]{2,4}$', maxLength: 4 },
      { name: 't', type: 'string', required: true, minLength: 3 },
      { name: 'r', type: 'string', required: false },
    ],
  }
  const valid = previewTemplateDefinition(typed, { n: '2.5e1', i: '7', b: 'TRUE', e: 'green', s: 'abc', t: ' xyz ', r: 'ok' })
  assert.equal(valid.ready, true)
  assert.equal(valid.definition.goal, 'N=25 I=7 B=true E=green S=abc T=xyz R=ok|')
  const numeric = previewTemplateDefinition(typed, { n: 12.5, i: 9, b: true, e: 'red', s: 'ab', t: 'abc' })
  assert.equal(numeric.ready, true)
  assert.equal(numeric.definition.goal, 'N=12.5 I=9 B=true E=red S=ab T=abc R=|')
  assert.equal(numeric.variables.find(item => item.name === 'r').source, 'empty')
  assert.equal(numeric.variables.find(item => item.name === 'r').value, '')
  const cases = [
    [{ n: 101 }, 'variable "n" must be at most 100'],
    [{ n: 'abc' }, 'variable "n" must be a number'],
    [{ i: 3.5 }, 'variable "i" must be a safe integer'],
    [{ i: '3.5' }, 'variable "i" must be an integer'],
    [{ b: 'yes' }, 'variable "b" must be true or false'],
    [{ e: 'RED' }, 'variable "e" must be one of: red, green'],
    [{ s: 'ABC' }, 'variable "s" does not match the required pattern ^[a-z]{2,4}$'],
    [{ s: 'abcdef' }, 'variable "s" exceeds the 4-character limit'],
    [{ t: 'ab' }, 'variable "t" must be at least 3 characters'],
  ]
  const base = { n: 2, i: 3, b: true, e: 'red', s: 'abc', t: 'abc' }
  for (const [patch, message] of cases) {
    const result = previewTemplateDefinition(typed, { ...base, ...patch })
    assert.equal(result.ready, false)
    const offending = Object.keys(patch)[0]
    const state = result.variables.find(item => item.name === offending)
    assert.equal(state.source, 'invalid')
    assert.equal(state.error, message)
    assert.ok(result.issues.some(issue => issue.code === 'invalid_value' && issue.message === message))
  }
  // Empty-after-trim input is treated as absent, not as zero or false.
  const blank = previewTemplateDefinition(typed, { ...base, n: '  ' })
  assert.equal(blank.ready, false)
  assert.equal(blank.variables.find(item => item.name === 'n').source, 'missing')
  assert.equal(blank.variables.find(item => item.name === 'n').provided, false)
})

test('strict resolution feeds profile conversion; stored previews cover built-ins', async () => {
  const dir = await tempDir('agentteams-tpl-vars-')
  try {
    const path = join(dir, 'templates.json')
    const definition = normalizeTemplateDefinition(asDefinition(variableDefinition()))
    assert.equal(resolveTemplateDefinition(definition, { deliverable: 'the portal' }).goal, 'Ship the portal for internal.')
    throwsTemplate(() => resolveTemplateDefinition(definition, {}), 'invalid', 'unresolved required template variables: deliverable')
    throwsTemplate(() => resolveTemplateDefinition(definition, { deliverable: 'the portal', audience: 5 }), 'invalid', 'audience')

    const profile = templateToProfileConfig(asDefinition(variableDefinition()), { deliverable: 'the portal', audience: 'external', role: 'maintainer' })
    assert.equal(profile.description, 'Deliver the portal to external.')
    assert.equal(profile.taskPlanning, 'seed')
    assert.equal(profile.members.find(member => member.name === 'builder').role, 'maintainer')
    assert.equal(profile.members.find(member => member.name === 'builder').executionPrompt, 'Implement the portal.')
    assert.equal(profile.members.find(member => member.name === 'builder').reasoning_effort, 'high')
    assert.equal(profile.members.find(member => member.name === 'builder').tool_policy, 'coder')
    assert.equal(profile.tasks.find(task => task.id === 'impl').subject, 'Build the portal')
    assert.equal(profile.tasks.find(task => task.id === 'impl').objective, 'Objective external')
    assert.ok(!('variables' in profile))
    throwsTemplate(() => templateToProfileConfig(definition, {}), 'invalid', 'unresolved required template variables: deliverable')
    assert.equal(templateToProfileConfig(definition, { deliverable: 'the portal' }).description, 'Deliver the portal to internal.')

    const created = await createTemplate(variableDefinition(), { path })
    assert.equal(created.schemaVersion, 2)
    assert.equal(created.version, 1)
    const preview = await previewTemplate(created.id, { deliverable: 'the portal' }, { path })
    assert.equal(preview.templateId, created.id)
    assert.equal(preview.name, 'Variable Flow')
    assert.equal(preview.builtin, false)
    assert.equal(preview.readOnly, false)
    assert.equal(preview.version, 1)
    assert.equal(preview.ready, true)
    assert.equal(preview.definition.goal, 'Ship the portal for internal.')
    assert.ok(!('variables' in preview.definition))
    const incomplete = await previewTemplate(created.id, {}, { path })
    assert.equal(incomplete.ready, false)
    assert.deepEqual(incomplete.unresolved, ['deliverable'])
    const builtin = await previewTemplate('builtin-research', {}, { path })
    assert.equal(builtin.templateId, 'builtin-research')
    assert.equal(builtin.builtin, true)
    assert.equal(builtin.readOnly, true)
    assert.equal(builtin.version, 1)
    assert.equal(builtin.ready, true)
    assert.deepEqual(builtin.issues, [])
    await rejectsTemplate(previewTemplate('no-such-template', {}, { path }), 'not_found', 404, 'not found')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('custom templates keep append-only revision history with digests; built-ins expose one synthetic revision', async () => {
  const dir = await tempDir('agentteams-tpl-revisions-')
  try {
    const path = join(dir, 'templates.json')
    const created = await createTemplate(sampleDefinition(), { path })
    assert.equal(created.schemaVersion, 2)
    assert.equal(created.version, 1)
    const first = await listTemplateRevisions(created.id, { path })
    assert.equal(first.length, 1)
    assert.equal(first[0].version, 1)
    assert.equal(first[0].action, 'create')
    assert.equal(first[0].name, 'Feature Delivery')
    assert.equal(first[0].createdAt, created.createdAt)
    assert.equal(first[0].digest, templateRevisionDigest(created.name, created.definition))
    assert.match(first[0].digest, /^[0-9a-f]{64}$/)
    assert.deepEqual(first[0].definition, created.definition)
    const raw = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(raw.schemaVersion, 2)
    assert.equal(raw.templates.length, 1)
    assert.equal(raw.templates[0].schemaVersion, 2)
    assert.equal(raw.templates[0].revisions.length, 1)
    assert.equal(raw.templates[0].revisions[0].digest, first[0].digest)
    assert.ok(!('builtin' in raw.templates[0].revisions[0]))

    const v2 = await updateTemplate(created.id, { ...sampleDefinition(), goal: 'Ship a verified feature v2.' }, { path })
    assert.equal(v2.version, 2)
    assert.equal(v2.name, 'Feature Delivery')
    assert.equal(v2.definition.goal, 'Ship a verified feature v2.')
    const v3 = await updateTemplate(created.id, { ...sampleDefinition(), name: 'Feature Delivery v3', goal: 'Ship v3.' }, { path })
    assert.equal(v3.version, 3)
    assert.equal(v3.name, 'Feature Delivery v3')
    const revisions = await listTemplateRevisions(created.id, { path })
    assert.deepEqual(revisions.map(item => item.version), [1, 2, 3])
    assert.deepEqual(revisions.map(item => item.action), ['create', 'update', 'update'])
    assert.deepEqual(revisions.map(item => item.name), ['Feature Delivery', 'Feature Delivery', 'Feature Delivery v3'])
    assert.deepEqual(revisions[0].definition, first[0].definition)
    assert.equal(revisions[0].digest, first[0].digest)
    assert.equal(revisions[1].definition.goal, 'Ship a verified feature v2.')
    assert.deepEqual(revisions[2].definition, v3.definition)
    assert.equal(new Set(revisions.map(item => item.digest)).size, 3)
    assert.deepEqual(await getTemplateRevision(created.id, 1, { path }), revisions[0])
    assert.equal((await getTemplateRevision(created.id, 2, { path })).definition.goal, 'Ship a verified feature v2.')
    assert.equal(await getTemplateRevision(created.id, 99, { path }), undefined)
    assert.equal(await getTemplateRevision(created.id, 0, { path }), undefined)
    assert.equal(await getTemplateRevision(created.id, 1.5, { path }), undefined)
    assert.equal(await getTemplateRevision('missing-template', 1, { path }), undefined)

    const builtin = await listTemplateRevisions('builtin-research', { path })
    assert.equal(builtin.length, 1)
    assert.equal(builtin[0].version, 1)
    assert.equal(builtin[0].action, 'create')
    assert.equal(builtin[0].builtin, true)
    assert.equal(builtin[0].digest, templateRevisionDigest(builtin[0].name, builtin[0].definition))
    assert.ok(!('createdAt' in builtin[0]))
    assert.deepEqual(await getTemplateRevision('builtin-research', 1, { path }), builtin[0])
    assert.equal(await getTemplateRevision('builtin-research', 2, { path }), undefined)
    await rejectsTemplate(listTemplateRevisions('missing-template', { path }), 'not_found', 404, 'not found')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('rollback appends a new version; clone can start from an earlier revision; diffs are structural', async () => {
  const dir = await tempDir('agentteams-tpl-rollback-')
  try {
    const path = join(dir, 'templates.json')
    const created = await createTemplate(sampleDefinition(), { path })
    const id = created.id
    const originalGoal = created.definition.goal
    const v2 = await updateTemplate(id, { ...sampleDefinition(), goal: 'Ship a verified feature v2.' }, { path })
    const v3 = await updateTemplate(id, { ...sampleDefinition(), name: 'Feature Delivery v3', goal: 'Ship v3.' }, { path })
    const before = await listTemplateRevisions(id, { path })

    const rolled = await rollbackTemplate(id, { version: 1, note: 'Restore v1' }, { path })
    assert.equal(rolled.version, 4)
    assert.equal(rolled.name, 'Feature Delivery')
    assert.equal(rolled.definition.goal, originalGoal)
    assert.deepEqual(rolled.definition, before[0].definition)
    const history = await listTemplateRevisions(id, { path })
    assert.deepEqual(history.map(item => item.version), [1, 2, 3, 4])
    assert.deepEqual(history.map(item => item.action), ['create', 'update', 'update', 'rollback'])
    assert.equal(history[3].rollbackOf, 1)
    assert.equal(history[3].note, 'Restore v1')
    assert.equal(history[3].name, 'Feature Delivery')
    assert.deepEqual(history[3].definition, before[0].definition)
    // Earlier entries are immutable history, never rewritten.
    assert.deepEqual(history.slice(0, 3), before)
    assert.equal((await getTemplate(id, { path })).version, 4)

    await rejectsTemplate(rollbackTemplate(id, { version: 4 }, { path }), 'conflict', 409, 'already at version 4')
    await rejectsTemplate(rollbackTemplate(id, { version: 99 }, { path }), 'not_found', 404, 'no revision 99')
    await rejectsTemplate(rollbackTemplate(id, { version: 0 }, { path }), 'invalid', 400, 'positive integer')
    await rejectsTemplate(rollbackTemplate(id, { version: 1, bogus: true }, { path }), 'invalid', 400)
    await rejectsTemplate(rollbackTemplate('missing-template', { version: 1 }, { path }), 'not_found', 404, 'not found')
    await rejectsTemplate(rollbackTemplate('builtin-research', { version: 1 }, { path }), 'immutable', 403, 'read-only')

    const earlier = await cloneTemplate(id, { name: 'Earlier Delivery', version: 1 }, { path })
    assert.notEqual(earlier.id, id)
    assert.equal(earlier.version, 1)
    assert.equal(earlier.name, 'Earlier Delivery')
    assert.equal(earlier.source, 'manual')
    assert.deepEqual(earlier.definition, before[0].definition)
    const earlierHistory = await listTemplateRevisions(earlier.id, { path })
    assert.equal(earlierHistory.length, 1)
    assert.equal(earlierHistory[0].version, 1)
    assert.equal(earlierHistory[0].action, 'clone')
    assert.deepEqual(earlierHistory[0].clonedFrom, { templateId: id, version: 1 })
    await rejectsTemplate(cloneTemplate(id, { version: 99 }, { path }), 'not_found', 404, 'no revision 99')
    await rejectsTemplate(cloneTemplate('missing-template', {}, { path }), 'not_found', 404, 'not found')
    await rejectsTemplate(cloneTemplate('builtin-research', { version: 2 }, { path }), 'not_found', 404, 'no revision 2')
    const builtinCopy = await duplicateTemplate('builtin-research', { name: 'Research Copy' }, { path })
    const builtinHistory = await listTemplateRevisions(builtinCopy.id, { path })
    assert.equal(builtinHistory[0].action, 'clone')
    assert.deepEqual(builtinHistory[0].clonedFrom, { templateId: 'builtin-research', version: 1 })

    const diff12 = await diffTemplateRevisions(id, 1, 2, { path })
    assert.equal(diff12.templateId, id)
    assert.equal(diff12.fromVersion, 1)
    assert.equal(diff12.toVersion, 2)
    assert.equal(diff12.identical, false)
    assert.deepEqual(diff12.changes, [{ path: '/goal', kind: 'changed', before: originalGoal, after: 'Ship a verified feature v2.' }])
    assert.deepEqual(diff12.summary, { total: 1, added: 0, removed: 0, changed: 1 })
    assert.equal(diff12.from.version, 1)
    assert.equal(diff12.to.version, 2)
    const diff13 = await diffTemplateRevisions(id, 1, 3, { path })
    assert.deepEqual(diff13.changes.map(change => change.path), ['/name', '/goal'])
    assert.deepEqual(diff13.changes[0], { path: '/name', kind: 'changed', before: 'Feature Delivery', after: 'Feature Delivery v3' })
    assert.deepEqual(diff13.summary, { total: 2, added: 0, removed: 0, changed: 2 })
    const same = await diffTemplateRevisions(id, 2, 2, { path })
    assert.equal(same.identical, true)
    assert.deepEqual(same.changes, [])
    assert.deepEqual(same.summary, { total: 0, added: 0, removed: 0, changed: 0 })
    await rejectsTemplate(diffTemplateRevisions(id, 0, 1, { path }), 'invalid', 400, 'fromVersion must be a positive integer')
    await rejectsTemplate(diffTemplateRevisions('missing-template', 1, 1, { path }), 'not_found', 404, 'not found')
    await rejectsTemplate(diffTemplateRevisions(id, 1, 99, { path }), 'not_found', 404, 'no revision 99')
    void v2; void v3;
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('definition diffs key members by name, tasks by id and variables by name', () => {
  const before = normalizeTemplateDefinition(asDefinition(sampleDefinition()))
  const after = clone(before)
  after.goal = 'Changed goal.'
  after.members = after.members.map(member => member.name === 'researcher' ? { ...member, role: 'lead analyst' } : member).filter(member => member.name !== 'checker')
  after.members.push({ name: 'scribe', role: 'scribe' })
  after.tasks = after.tasks.filter(task => task.id !== 'review').map(task => task.id === 'implementation' ? { ...task, subject: 'Build changed feature' } : task)
  after.tasks.push({ id: 'docs', subject: 'Document feature', assignee: 'builder' })
  const changes = diffTemplateDefinitions(before, after)
  assert.deepEqual(changes.map(change => change.path + ':' + change.kind), [
    '/goal:changed',
    '/members/researcher/role:changed',
    '/members/scribe:added',
    '/members/checker:removed',
    '/tasks/implementation/subject:changed',
    '/tasks/docs:added',
    '/tasks/review:removed',
  ])
  const byPath = new Map(changes.map(change => [change.path, change]))
  assert.equal(byPath.get('/goal').before, 'Ship a bounded, verified feature.')
  assert.equal(byPath.get('/goal').after, 'Changed goal.')
  assert.deepEqual(byPath.get('/members/researcher/role'), { path: '/members/researcher/role', kind: 'changed', before: 'requirements analyst', after: 'lead analyst' })
  assert.deepEqual(byPath.get('/members/scribe'), { path: '/members/scribe', kind: 'added', after: { name: 'scribe', role: 'scribe' } })
  assert.deepEqual(byPath.get('/members/checker'), { path: '/members/checker', kind: 'removed', before: before.members.find(member => member.name === 'checker') })
  assert.equal(byPath.get('/tasks/implementation/subject').after, 'Build changed feature')
  assert.deepEqual(byPath.get('/tasks/docs'), { path: '/tasks/docs', kind: 'added', after: { id: 'docs', subject: 'Document feature', assignee: 'builder', dependencies: [] } })
  assert.equal(byPath.get('/tasks/review').before.subject, 'Review implementation')
  assert.deepEqual(diffTemplateDefinitions(before, after), changes)
  assert.deepEqual(diffTemplateDefinitions(before, before), [])

  const varBefore = normalizeTemplateDefinition({ goal: 'Ship {{x}} {{y}}.', taskPlanning: 'captain', members: [{ name: 'w' }], tasks: [], variables: [{ name: 'x', type: 'string', description: 'old' }, { name: 'y', type: 'string', description: 'gone' }] })
  const varAfter = normalizeTemplateDefinition({ goal: 'Ship {{x}} {{z}}.', taskPlanning: 'captain', members: [{ name: 'w' }], tasks: [], variables: [{ name: 'x', type: 'string', description: 'new' }, { name: 'z', type: 'integer', description: 'added' }] })
  const variableChanges = diffTemplateDefinitions(varBefore, varAfter)
  assert.deepEqual(variableChanges.map(change => change.path + ':' + change.kind), ['/goal:changed', '/variables/x:changed', '/variables/z:added', '/variables/y:removed'])
  assert.deepEqual(variableChanges[1], { path: '/variables/x', kind: 'changed', before: varBefore.variables[0], after: varAfter.variables[0] })
  assert.deepEqual(variableChanges[2], { path: '/variables/z', kind: 'added', after: varAfter.variables[1] })
  assert.deepEqual(variableChanges[3], { path: '/variables/y', kind: 'removed', before: varBefore.variables[1] })
})

test('revision history is capped at 100 entries; cloning starts a fresh history', async () => {
  const dir = await tempDir('agentteams-tpl-cap-')
  try {
    const path = join(dir, 'templates.json')
    const body = (goal) => ({ name: 'Cap Flow', goal, taskPlanning: 'captain', members: [{ name: 'w' }], tasks: [] })
    const created = await createTemplate(body('Goal 1'), { path })
    for (let version = 2; version <= 100; version++) {
      const updated = await updateTemplate(created.id, body('Goal ' + version), { path })
      assert.equal(updated.version, version)
    }
    const full = await listTemplateRevisions(created.id, { path })
    assert.equal(full.length, 100)
    assert.equal(full[99].version, 100)
    assert.equal(full[99].definition.goal, 'Goal 100')
    await rejectsTemplate(updateTemplate(created.id, body('Goal 101'), { path }), 'limit', 409, 'revision history limit reached (100)')
    await rejectsTemplate(rollbackTemplate(created.id, { version: 1 }, { path }), 'limit', 409, 'revision history limit reached (100)')
    assert.equal((await getTemplate(created.id, { path })).version, 100)
    const fresh = await cloneTemplate(created.id, { name: 'Cap Flow Fresh' }, { path })
    assert.equal(fresh.version, 1)
    assert.equal(fresh.definition.goal, 'Goal 100')
    assert.equal((await listTemplateRevisions(fresh.id, { path })).length, 1)
    const updatedFresh = await updateTemplate(fresh.id, { ...body('Goal fresh 2'), name: 'Cap Flow Fresh' }, { path })
    assert.equal(updatedFresh.version, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1 template stores migrate in memory; v2 writes gain revisions; tampered digests are quarantined', async () => {
  const dir = await tempDir('agentteams-tpl-migrate-')
  try {
    const path = join(dir, 'templates.json')
    const legacyDefinition = { goal: 'Legacy goal', taskPlanning: 'captain', members: [{ name: 'w', model: 'm' }], tasks: [] }
    const legacyNormalized = normalizeTemplateDefinition(legacyDefinition)
    const legacyStore = {
      schemaVersion: 1,
      templates: [
        { schemaVersion: 1, id: 'legacy-flow', name: 'Legacy Flow', version: 3, createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-02-01T00:00:00.000Z', source: 'manual', definition: legacyDefinition },
        { schemaVersion: 1, id: 'legacy-new', name: 'Legacy New', version: 1, createdAt: '2025-03-01T00:00:00.000Z', updatedAt: '2025-03-01T00:00:00.000Z', source: 'snapshot', definition: { goal: 'New legacy goal', taskPlanning: 'captain', members: [{ name: 'solo' }], tasks: [] } },
      ],
    }
    await writeFile(path, JSON.stringify(legacyStore), 'utf8')
    const legacy = await getTemplate('legacy-flow', { path })
    assert.equal(legacy.version, 3)
    assert.equal(legacy.schemaVersion, 2)
    assert.equal(legacy.createdAt, '2025-01-01T00:00:00.000Z')
    assert.equal(legacy.updatedAt, '2025-02-01T00:00:00.000Z')
    assert.deepEqual(legacy.definition, legacyNormalized)
    const legacyRevisions = await listTemplateRevisions('legacy-flow', { path })
    assert.deepEqual(legacyRevisions, [{
      version: 3,
      createdAt: '2025-02-01T00:00:00.000Z',
      action: 'update',
      name: 'Legacy Flow',
      definition: legacyNormalized,
      digest: templateRevisionDigest('Legacy Flow', legacyNormalized),
    }])
    const legacyNewRevisions = await listTemplateRevisions('legacy-new', { path })
    assert.equal(legacyNewRevisions.length, 1)
    assert.equal(legacyNewRevisions[0].version, 1)
    assert.equal(legacyNewRevisions[0].action, 'create')
    // Read-only migration did not rewrite the file.
    assert.equal(JSON.parse(await readFile(path, 'utf8')).schemaVersion, 1)

    const updated = await updateTemplate('legacy-flow', { name: 'Legacy Flow v4', goal: 'Updated legacy goal', taskPlanning: 'captain', members: [{ name: 'w', model: 'm' }], tasks: [] }, { path })
    assert.equal(updated.version, 4)
    assert.equal(updated.name, 'Legacy Flow v4')
    assert.equal(updated.definition.goal, 'Updated legacy goal')
    const raw = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(raw.schemaVersion, 2)
    assert.ok(raw.templates.every(entry => entry.schemaVersion === 2 && Array.isArray(entry.revisions)))
    const rawFlow = raw.templates.find(entry => entry.id === 'legacy-flow')
    assert.deepEqual(rawFlow.revisions.map(entry => entry.version), [3, 4])
    assert.deepEqual(rawFlow.revisions.map(entry => entry.action), ['update', 'update'])
    assert.equal(rawFlow.revisions[0].createdAt, '2025-02-01T00:00:00.000Z')
    assert.equal(rawFlow.revisions[0].digest, legacyRevisions[0].digest)
    assert.equal(raw.templates.find(entry => entry.id === 'legacy-new').revisions.length, 1)
    const afterUpgrade = await listTemplateRevisions('legacy-flow', { path })
    assert.equal(afterUpgrade.length, 2)
    assert.deepEqual(afterUpgrade[0].definition, legacyNormalized)
    assert.equal(afterUpgrade[1].definition.goal, 'Updated legacy goal')

    // A digest that no longer matches its definition marks the store corrupt.
    const tampered = clone(raw)
    tampered.templates.find(entry => entry.id === 'legacy-flow').revisions[0].digest = '0'.repeat(64)
    await writeFile(path, JSON.stringify(tampered), 'utf8')
    assert.equal(await getTemplate('legacy-flow', { path }), undefined)
    assert.equal(await getTemplate('legacy-new', { path }), undefined)
    const listed = await listTemplates({ path })
    assert.equal(listed.length, builtinTemplates().length)
    assert.ok(listed.every(item => item.builtin === true))
    const entries = await readdir(dirname(path))
    assert.ok(entries.some(name => name.startsWith('templates.json.corrupt-')), 'corrupt store was not quarantined: ' + entries.join(', '))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('snapshots drop cancelled tasks, their assignees and references without reindex collisions', async () => {
  const dir = await tempDir('agentteams-tpl-cancel-')
  try {
    const path = join(dir, 'templates.json')
    const team = {
      id: 'team-cancel-1',
      name: 'Internal Cancel Team',
      description: 'Deliver clean snapshot',
      profile: { name: 'inline-plan', description: 'Profile desc', taskPlanning: 'seed' },
      captainSessionId: 'cap',
      createdAt: 1,
      members: [
        { id: 'm1', name: 'analyst', role: 'analyst', provider: 'lab', model: 'reasoner', joinedAt: 1, status: 'working' },
        { id: 'm2', name: 'engineer', role: 'engineer', provider: 'lab', model: 'coder', joinedAt: 2, status: 'idle' },
      ],
      tasks: [
        { id: 't-internal-1', profileSeedId: 'seed-a', subject: 'Write spec', status: 'completed', assignee: 'analyst', dependencies: [], kind: 'requirements', objective: 'Clarify', acceptance: ['spec exists'], deliverables: ['SPEC.md'], attempt: 2, createdAt: 1, updatedAt: 2, artifacts: [], output: 'done' },
        { id: 't-internal-1b', profileSeedId: 'seed-x', subject: 'Cancelled exploration', status: 'cancelled', assignee: 'ghost-removed', dependencies: ['t-internal-1'], kind: 'requirements', attempt: 1, createdAt: 3, updatedAt: 4 },
        { id: 't-internal-2', profileSeedId: 'seed-b', subject: 'Implement', status: 'in_progress', assignee: 'engineer', dependencies: ['t-internal-1', 't-internal-1b'], kind: 'implementation', objective: 'Build', inScope: ['src/'], verify: ['npm test'], acceptance: ['tests pass'], attempt: 1, createdAt: 5, updatedAt: 6, artifacts: [] },
        { id: 't-internal-2b', profileSeedId: 'seed-y', subject: 'Cancelled review', status: 'cancelled', assignee: 'engineer', dependencies: ['t-internal-2'], kind: 'review', reviewedTaskId: 't-internal-2', objective: 'Review', createdAt: 7, updatedAt: 8 },
        { id: 't-internal-3', profileSeedId: 'seed-c', subject: 'Review', status: 'pending', assignee: 'analyst', dependencies: ['t-internal-2', 't-internal-2b'], kind: 'review', reviewedTaskId: 't-internal-2b', sourceTaskId: 't-internal-2b', objective: 'Review kept', acceptance: ['verdict recorded'], coverageOf: ['t-internal-2b', 't-internal-1', 'keep-ref'], createdAt: 9, updatedAt: 10 },
        { id: 't-internal-4', profileSeedId: 'seed-d', subject: 'Follow-up review', status: 'pending', assignee: 'analyst', dependencies: ['t-internal-3'], kind: 'review', reviewedTaskId: 't-internal-2', sourceTaskId: 't-internal-1', objective: 'Follow up', acceptance: ['done'], coverageOf: ['t-internal-1', 't-internal-2b'], createdAt: 11, updatedAt: 12 },
      ],
      taskSeq: 6,
      phase: 'running',
    }
    const snapshot = snapshotTeamDefinition(team, { name: 'Cancelled Snapshot' })
    assert.equal(snapshot.name, 'Cancelled Snapshot')
    assert.equal(snapshot.goal, 'Deliver clean snapshot')
    assert.equal(snapshot.taskPlanning, 'seed')
    assert.deepEqual(snapshot.members.map(member => member.name), ['analyst', 'engineer'])
    assert.deepEqual(snapshot.tasks.map(task => task.id), ['t1', 't2', 't3', 't4'])
    const [spec, impl, review, followUp] = snapshot.tasks
    assert.equal(spec.subject, 'Write spec')
    assert.equal(spec.assignee, 'analyst')
    assert.equal(impl.subject, 'Implement')
    assert.deepEqual(impl.dependencies, ['t1'])
    assert.equal(review.assignee, 'analyst')
    assert.deepEqual(review.dependencies, ['t2'])
    assert.ok(!('reviewedTaskId' in review), 'reference to a cancelled reviewed task must be dropped')
    assert.ok(!('sourceTaskId' in review), 'reference to a cancelled source task must be dropped')
    assert.deepEqual(review.coverageOf, ['t-internal-1', 'keep-ref'])
    assert.deepEqual(followUp.dependencies, ['t3'])
    assert.equal(followUp.reviewedTaskId, 't2')
    assert.equal(followUp.sourceTaskId, 't1')
    assert.deepEqual(followUp.coverageOf, ['t-internal-1'])
    for (const task of snapshot.tasks) assert.ok(!('status' in task) && !('artifacts' in task) && !('output' in task))
    const serialized = JSON.stringify(snapshot)
    for (const gone of ['Cancelled exploration', 'Cancelled review', 'ghost-removed', 't-internal-1b', 't-internal-2b']) {
      assert.ok(!serialized.includes(gone), 'snapshot still contains cancelled material: ' + gone)
    }
    // The snapshot is a valid template, including when stored.
    const created = await createTemplate(snapshot, { path, source: 'snapshot' })
    assert.equal(created.source, 'snapshot')
    assert.deepEqual(created.definition.tasks.map(task => task.id), ['t1', 't2', 't3', 't4'])
    assert.ok((await listTemplateRevisions(created.id, { path }))[0].digest.length === 64)

    // Unknown dependencies are still rejected; cancelled tasks with removed assignees are not.
    const base = { ...team, members: team.members.slice(0, 1), tasks: team.tasks.slice(1) }
    const unknownDep = clone(base)
    unknownDep.tasks = [{ id: 'solo', subject: 'Solo', status: 'pending', assignee: 'analyst', dependencies: ['does-not-exist'], kind: 'requirements', objective: 'Do', acceptance: ['ok'], createdAt: 1, updatedAt: 2 }]
    assert.throws(() => snapshotTeamDefinition(unknownDep, { name: 'Unknown Dependency' }), /not in the team|depends on|unknown/i)
    const keptOnCancelledRoster = clone(base)
    keptOnCancelledRoster.tasks = [{ id: 'solo', subject: 'Solo', status: 'pending', assignee: 'analyst', dependencies: [], kind: 'requirements', objective: 'Do', acceptance: ['ok'], createdAt: 1, updatedAt: 2 }]
    assert.doesNotThrow(() => snapshotTeamDefinition(keptOnCancelledRoster, { name: 'Only Kept Assignees' }))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('exports redact credential-like material from free text and reject secret variable defaults', async () => {
  const dir = await tempDir('agentteams-tpl-export-')
  try {
    const path = join(dir, 'templates.json')
    const secretDefinition = {
      name: 'Secret Flow',
      goal: 'Ship API_TOKEN=supersecret12345 for {{aud}}',
      description: 'Bearer abcdefghijklmnop12345',
      taskPlanning: 'captain',
      members: [{ name: 'w', role: 'worker; PASSWORD=hunter2secret', model: 'm', executionPrompt: 'Use token=abcdef123456' }],
      tasks: [],
      variables: [{ name: 'aud', type: 'string', description: 'Audience token=descsecret12345', required: false, default: 'all' }],
    }
    const created = await createTemplate(secretDefinition, { path })
    const pkg = await exportTemplatePackage(created.id, { path })
    assert.equal(pkg.kind, 'agent-teams-template')
    assert.equal(pkg.packageVersion, 1)
    assert.ok(Number.isFinite(Date.parse(pkg.exportedAt)))
    assert.equal(pkg.template.schemaVersion, 2)
    assert.equal(pkg.template.id, created.id)
    assert.equal(pkg.template.name, 'Secret Flow')
    assert.equal(pkg.template.version, 1)
    assert.equal(pkg.template.definition.goal, 'Ship API_TOKEN=[REDACTED] for {{aud}}')
    assert.equal(pkg.template.definition.description, 'Bearer [REDACTED]')
    assert.equal(pkg.template.definition.members[0].role, 'worker; PASSWORD=[REDACTED]')
    assert.equal(pkg.template.definition.members[0].executionPrompt, 'Use token=[REDACTED]')
    assert.equal(pkg.template.definition.variables[0].description, 'Audience token=[REDACTED]')
    assert.equal(pkg.template.definition.variables[0].default, 'all')
    const fields = ['/goal', '/description', '/members/0/role', '/members/0/executionPrompt', '/variables/aud/description']
    assert.equal(pkg.redaction.applied, true)
    assert.deepEqual(pkg.redaction.fields, fields)
    const warning = 'credential-like material was redacted before export: ' + fields.join(', ')
    assert.equal(pkg.redaction.warning, warning)
    assert.deepEqual(pkg.warnings, [{ code: 'secrets_redacted', message: warning }])
    const serialized = JSON.stringify(pkg)
    for (const secret of ['supersecret12345', 'abcdefghijklmnop12345', 'hunter2secret', 'abcdef123456', 'descsecret12345']) {
      assert.ok(!serialized.includes(secret), 'export leaked ' + secret)
    }
    // Export is a redacted copy; the owner's stored template is untouched.
    assert.ok((await getTemplate(created.id, { path })).definition.goal.includes('API_TOKEN=supersecret12345'))
    // The redacted package is structurally importable.
    assert.doesNotThrow(() => normalizeTemplateDefinition(pkg.template.definition))

    const clean = await exportTemplatePackage('builtin-research', { path })
    assert.equal(clean.template.id, 'builtin-research')
    assert.equal(clean.template.version, 1)
    assert.deepEqual(clean.redaction, { applied: false, fields: [], warning: null })
    assert.deepEqual(clean.warnings, [])
    await rejectsTemplate(exportTemplatePackage('missing-template', { path }), 'not_found', 404, 'not found')

    const badDefault = await createTemplate({ name: 'Bad Default', goal: 'Use {{k}}', taskPlanning: 'captain', members: [{ name: 'w' }], tasks: [], variables: [{ name: 'k', type: 'string', required: false, default: 'API_TOKEN=supersecret12345' }] }, { path })
    await rejectsTemplate(exportTemplatePackage(badDefault.id, { path }), 'invalid', 400, 'variable "k" default contains credential-like material; remove it from the template before sharing it')
    assert.ok((await getTemplate(badDefault.id, { path })).definition.variables[0].default.includes('supersecret12345'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('imports handle collisions deterministically, redact incoming secrets and preserve built-ins', async () => {
  const dir = await tempDir('agentteams-tpl-import-')
  try {
    const sourcePath = join(dir, 'source', 'templates.json')
    const importPath = join(dir, 'imports', 'templates.json')
    const clean = await createTemplate(sampleDefinition(), { path: sourcePath })
    const exported = await exportTemplatePackage(clean.id, { path: sourcePath })
    const id = exported.template.id

    const created = await importTemplatePackage(exported, { path: importPath })
    assert.equal(created.action, 'created')
    assert.equal(created.collision, false)
    assert.equal(created.template.id, id)
    assert.equal(created.template.name, 'Feature Delivery')
    assert.equal(created.template.version, 1)
    assert.deepEqual(created.warnings, [])
    assert.deepEqual((await listTemplateRevisions(id, { path: importPath })).map(item => item.action), ['import'])
    assert.deepEqual(created.template.definition, clean.definition)

    await rejectsTemplate(importTemplatePackage(JSON.stringify(exported), { path: importPath }), 'conflict', 409, 'template "' + id + '" already exists; import with onCollision rename, overwrite or skip')
    const skipped = await importTemplatePackage(JSON.stringify(exported), { path: importPath, onCollision: 'skip' })
    assert.equal(skipped.action, 'skipped')
    assert.equal(skipped.collision, true)
    assert.equal(skipped.template.id, id)
    assert.equal(skipped.template.version, 1)
    assert.ok(skipped.warnings.some(message => message.includes('already exists; import skipped')))
    assert.equal((await getTemplate(id, { path: importPath })).version, 1)

    const overwritten = await importTemplatePackage(exported, { path: importPath, onCollision: 'overwrite' })
    assert.equal(overwritten.action, 'updated')
    assert.equal(overwritten.collision, true)
    assert.equal(overwritten.template.id, id)
    assert.equal(overwritten.template.version, 2)
    assert.ok(overwritten.warnings.some(message => message.includes('already existed; imported as revision 2')))
    const history = await listTemplateRevisions(id, { path: importPath })
    assert.deepEqual(history.map(item => item.version), [1, 2])
    // Both the overwrite and the original creation were imports; no synthetic 'create' entry is invented.
    assert.deepEqual(history.map(item => item.action), ['import', 'import'])

    const renamed = await importTemplatePackage(exported, { path: importPath, onCollision: 'rename' })
    assert.equal(renamed.action, 'renamed')
    assert.equal(renamed.collision, true)
    assert.equal(renamed.template.id, id + '-imported')
    assert.equal(renamed.template.name, 'Feature Delivery (imported)')
    assert.deepEqual(renamed.renamedFrom, { name: 'Feature Delivery', id })
    assert.ok(renamed.warnings.length > 0)
    assert.equal((await listTemplates({ path: importPath })).filter(item => item.builtin === false).length, 2)

    // A hand-edited package with raw secrets is redacted on the way in.
    const dirty = clone(exported)
    dirty.template.id = 'dirty-flow'
    dirty.template.name = 'Dirty Flow'
    dirty.template.definition.goal = 'Ship API_TOKEN=supersecret12345 now'
    dirty.template.definition.members[1].executionPrompt = 'Use token=abcdef123456'
    const dirtyPath = join(dir, 'dirty', 'templates.json')
    const importedDirty = await importTemplatePackage(dirty, { path: dirtyPath })
    assert.equal(importedDirty.action, 'created')
    assert.equal(importedDirty.collision, false)
    assert.ok(importedDirty.warnings.length > 0)
    assert.ok(importedDirty.warnings[0].includes('redacted'))
    assert.ok(importedDirty.template.definition.goal.includes('[REDACTED]'))
    assert.ok(!importedDirty.template.definition.goal.includes('supersecret12345'))
    const dirtyBuilder = importedDirty.template.definition.members.find(member => member.name === 'builder')
    assert.ok(dirtyBuilder.executionPrompt.includes('[REDACTED]'))
    const rawDirty = await readFile(dirtyPath, 'utf8')
    assert.ok(!rawDirty.includes('supersecret12345'))
    assert.ok(!rawDirty.includes('abcdef123456'))

    const builtinPkg = await exportTemplatePackage('builtin-research', { path: dirtyPath })
    const builtinBefore = await getTemplate('builtin-research', { path: dirtyPath })
    await rejectsTemplate(importTemplatePackage(builtinPkg, { path: dirtyPath, onCollision: 'overwrite' }), 'immutable', 403, 'read-only')
    const builtinSkipped = await importTemplatePackage(builtinPkg, { path: dirtyPath, onCollision: 'skip' })
    assert.equal(builtinSkipped.action, 'skipped')
    assert.equal(builtinSkipped.collision, true)
    assert.equal(builtinSkipped.template.id, 'builtin-research')
    assert.equal(builtinSkipped.template.builtin, true)
    assert.deepEqual(await getTemplate('builtin-research', { path: dirtyPath }), builtinBefore)

    // Malformed packages and options fail closed with typed invalid errors.
    await rejectsTemplate(importTemplatePackage('{not json', { path: dirtyPath }), 'invalid', 400)
    const wrongKind = clone(exported); wrongKind.kind = 'other-tool'
    await rejectsTemplate(importTemplatePackage(wrongKind, { path: dirtyPath }), 'invalid', 400)
    const wrongVersion = clone(exported); wrongVersion.packageVersion = 2
    await rejectsTemplate(importTemplatePackage(wrongVersion, { path: dirtyPath }), 'invalid', 400)
    // Legacy v1 packages remain importable and land as a v2 template with history.
    const legacyPackage = clone(exported); legacyPackage.template.schemaVersion = 1; legacyPackage.template.id = 'legacy-package'
    const importedLegacy = await importTemplatePackage(legacyPackage, { path: dirtyPath })
    assert.equal(importedLegacy.action, 'created')
    assert.equal(importedLegacy.template.id, 'legacy-package')
    assert.equal(importedLegacy.template.schemaVersion, 2)
    assert.equal(importedLegacy.template.version, 1)
    assert.deepEqual((await listTemplateRevisions('legacy-package', { path: dirtyPath })).map(item => item.action), ['import'])
    const wrongSchema = clone(exported); wrongSchema.template.schemaVersion = 3
    await rejectsTemplate(importTemplatePackage(wrongSchema, { path: dirtyPath }), 'invalid', 400)
    const noTemplate = clone(exported); delete noTemplate.template
    await rejectsTemplate(importTemplatePackage(noTemplate, { path: dirtyPath }), 'invalid', 400)
    const extraKey = clone(exported); extraKey.extra = true
    await rejectsTemplate(importTemplatePackage(extraKey, { path: dirtyPath }), 'invalid', 400)
    await rejectsTemplate(importTemplatePackage(exported, { path: dirtyPath, onCollision: 'merge' }), 'invalid', 400)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function estimateDefinition() {
  return {
    goal: 'Estimate {{what}}',
    description: 'Work',
    taskPlanning: 'seed',
    members: [
      { name: 'a1', provider: 'lab', model: 'alpha' },
      { name: 'a2', provider: 'lab', model: 'alpha' },
      { name: 'a3', provider: 'lab', model: 'beta' },
    ],
    tasks: [
      { id: 'a', subject: 'A', assignee: 'a1' },
      { id: 'b', subject: 'B', assignee: 'a2' },
      { id: 'f', subject: 'F', assignee: 'a1' },
      { id: 'c', subject: 'C', assignee: 'a1', dependencies: ['a'] },
      { id: 'd', subject: 'D', assignee: 'a3', dependencies: ['a'] },
      { id: 'e', subject: 'E', assignee: 'a2', dependencies: ['c', 'd'] },
    ],
    variables: [{ name: 'what', type: 'string', required: true }],
  }
}

const estimatorRates = {
  alpha: { inputUsdPerMillion: 10, outputUsdPerMillion: 20 },
  'lab/beta': { inputUsdPerMillion: 5, outputUsdPerMillion: 10 },
  // Exact model ids win over provider/model composites.
  'lab/alpha': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
}

const fastAssumptions = { minutesPerTaskLow: 2, minutesPerTaskHigh: 6 }

test('seed dry-run estimates waves, time and cost from declared rates and assumptions', () => {
  const result = estimateTemplateDryRun(estimateDefinition(), { variables: { what: 'x' }, modelRates: estimatorRates, assumptions: fastAssumptions })
  assert.equal(result.estimate, true)
  assert.equal(result.label, 'estimate')
  assert.equal(result.basis, 'Planning estimates only: not a quote, invoice or measured usage.')
  assert.equal(result.basis, TEMPLATE_ESTIMATE_BASIS)
  assert.equal(result.ready, true)
  assert.deepEqual(result.issues, [])
  assert.equal(result.definition.goal, 'Estimate x')
  assert.deepEqual(result.assumptions, {
    inputTokensPerTaskLow: 20000,
    inputTokensPerTaskHigh: 60000,
    outputTokensPerTaskLow: 4000,
    outputTokensPerTaskHigh: 12000,
    minutesPerTaskLow: 2,
    minutesPerTaskHigh: 6,
  })
  assert.deepEqual(TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS, {
    inputTokensPerTaskLow: 20000,
    inputTokensPerTaskHigh: 60000,
    outputTokensPerTaskLow: 4000,
    outputTokensPerTaskHigh: 12000,
    minutesPerTaskLow: 5,
    minutesPerTaskHigh: 20,
  })
  const roles = [
    { name: 'a1', role: null, model: 'alpha', provider: 'lab' },
    { name: 'a2', role: null, model: 'alpha', provider: 'lab' },
    { name: 'a3', role: null, model: 'beta', provider: 'lab' },
  ]
  assert.deepEqual(result.roles, roles)
  assert.deepEqual(result.agents, { count: 3, members: roles })
  assert.deepEqual(result.models, [
    { model: 'alpha', provider: 'lab', count: 2 },
    { model: 'beta', provider: 'lab', count: 1 },
  ])
  assert.deepEqual(result.tasks, { count: 6, exact: true, byAssignee: { a1: 3, a2: 2, a3: 1 }, byKind: { work: 6 } })
  const waves = [
    { index: 1, taskIds: ['a', 'b', 'f'], assignees: ['a1', 'a2'], lowMinutes: 4, highMinutes: 12 },
    { index: 2, taskIds: ['c', 'd'], assignees: ['a1', 'a3'], lowMinutes: 2, highMinutes: 6 },
    { index: 3, taskIds: ['e'], assignees: ['a2'], lowMinutes: 2, highMinutes: 6 },
  ]
  assert.deepEqual(result.waves, waves)
  assert.deepEqual(result.time, {
    lowMinutes: 8,
    highMinutes: 24,
    byWave: waves,
    note: 'Planning estimate: each dependency wave lasts as long as its busiest assignee queue (tasks per assignee x minutes per task); wave durations are summed.',
  })
  assert.deepEqual(result.cost, {
    currency: 'USD',
    complete: true,
    lowUsd: 1.54,
    highUsd: 4.62,
    pricedSubtotalUsd: { lowUsd: 1.54, highUsd: 4.62 },
    byModel: [
      { model: 'alpha', provider: 'lab', rateKey: 'alpha', tasks: 5, priced: true, inputUsdPerMillion: 10, outputUsdPerMillion: 20, lowUsd: 1.4, highUsd: 4.2 },
      { model: 'beta', provider: 'lab', rateKey: 'lab/beta', tasks: 1, priced: true, inputUsdPerMillion: 5, outputUsdPerMillion: 10, lowUsd: 0.14, highUsd: 0.42 },
    ],
    unpricedModels: [],
    note: 'Planning estimate from configured model rates for 6 task(s); excludes cache discounts, retries, tool calls and provider minimums.',
  })

  // Default per-task durations (5/20 minutes) are used when assumptions are omitted.
  const defaults = estimateTemplateDryRun(estimateDefinition(), { variables: { what: 'x' }, modelRates: estimatorRates })
  assert.deepEqual(defaults.assumptions, TEMPLATE_ESTIMATE_DEFAULT_ASSUMPTIONS)
  assert.equal(defaults.time.lowMinutes, 20)
  assert.equal(defaults.time.highMinutes, 80)
  assert.deepEqual(defaults.time.byWave.map(wave => [wave.lowMinutes, wave.highMinutes]), [[10, 40], [5, 20], [5, 20]])
  // Same tokens, so cost is independent of the duration assumption.
  assert.equal(defaults.cost.lowUsd, 1.54)
  assert.equal(defaults.cost.highUsd, 4.62)
})

test('unpriced models withhold totals while reporting priced subtotals', () => {
  const partial = estimateTemplateDryRun(estimateDefinition(), { variables: { what: 'x' }, modelRates: { alpha: estimatorRates.alpha }, assumptions: fastAssumptions })
  assert.equal(partial.cost.complete, false)
  assert.equal(partial.cost.lowUsd, null)
  assert.equal(partial.cost.highUsd, null)
  assert.deepEqual(partial.cost.pricedSubtotalUsd, { lowUsd: 1.4, highUsd: 4.2 })
  assert.deepEqual(partial.cost.unpricedModels, ['beta'])
  assert.deepEqual(partial.cost.byModel, [
    { model: 'alpha', provider: 'lab', rateKey: 'alpha', tasks: 5, priced: true, inputUsdPerMillion: 10, outputUsdPerMillion: 20, lowUsd: 1.4, highUsd: 4.2 },
    { model: 'beta', provider: 'lab', rateKey: null, tasks: 1, priced: false, inputUsdPerMillion: null, outputUsdPerMillion: null, lowUsd: null, highUsd: null },
  ])
  assert.ok(partial.cost.note.includes('no configured rate for beta'))
  assert.ok(partial.cost.note.includes('pricedSubtotalUsd'))
  assert.ok(!('reason' in partial.cost))
  // No rates at all: nothing is priced and no subtotal is invented.
  const none = estimateTemplateDryRun(estimateDefinition(), { variables: { what: 'x' }, assumptions: fastAssumptions })
  assert.equal(none.cost.complete, false)
  assert.equal(none.cost.lowUsd, null)
  assert.equal(none.cost.highUsd, null)
  assert.equal(none.cost.pricedSubtotalUsd, null)
  assert.deepEqual(none.cost.unpricedModels, ['alpha', 'beta'])
  assert.ok(none.cost.byModel.every(line => line.priced === false && line.lowUsd === null && line.highUsd === null && line.rateKey === null))
  // Time is still estimated when rates are missing.
  assert.equal(none.time.lowMinutes, 8)
  assert.equal(none.time.highMinutes, 24)
})

test('captain-planned and empty seed templates refuse to invent tasks, time or cost', () => {
  const emptyReason = 'This template defines no seed tasks, so waves, duration and cost cannot be estimated.'
  const empty = estimateTemplateDryRun({ goal: 'Empty', taskPlanning: 'seed', members: [{ name: 'w', model: 'x' }], tasks: [] })
  assert.equal(empty.estimate, true)
  assert.equal(empty.ready, true)
  assert.deepEqual(empty.tasks, { count: 0, exact: true, byAssignee: {}, byKind: {} })
  assert.deepEqual(empty.waves, [])
  assert.deepEqual(empty.time, { lowMinutes: null, highMinutes: null, byWave: [], note: 'Duration is not estimated.', reason: emptyReason })
  assert.deepEqual(empty.cost, {
    currency: 'USD',
    complete: false,
    lowUsd: null,
    highUsd: null,
    pricedSubtotalUsd: null,
    byModel: [{ model: 'x', provider: null, rateKey: null, tasks: 0, priced: false, inputUsdPerMillion: null, outputUsdPerMillion: null, lowUsd: null, highUsd: null }],
    unpricedModels: [],
    note: 'Cost is not estimated.',
    reason: emptyReason,
  })
  assert.deepEqual(empty.agents, { count: 1, members: [{ name: 'w', role: null, model: 'x', provider: null }] })
  assert.deepEqual(empty.models, [{ model: 'x', provider: null, count: 1 }])

  const captainReason = 'This template is captain-planned: the captain creates tasks after staging, so task count, waves, duration and cost cannot be derived from the template.'
  const captain = estimateTemplateDryRun({ goal: 'Captain plan', taskPlanning: 'captain', members: [{ name: 'lead', role: 'captain', model: 'm' }], tasks: [] }, { modelRates: { m: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } } })
  assert.equal(captain.estimate, true)
  assert.equal(captain.ready, true)
  assert.deepEqual(captain.tasks, { count: 0, exact: false, byAssignee: {}, byKind: {}, reason: captainReason })
  assert.deepEqual(captain.waves, [])
  assert.deepEqual(captain.time, { lowMinutes: null, highMinutes: null, byWave: [], note: 'Duration is not estimated.', reason: captainReason })
  assert.equal(captain.cost.complete, false)
  assert.equal(captain.cost.lowUsd, null)
  assert.equal(captain.cost.highUsd, null)
  assert.equal(captain.cost.pricedSubtotalUsd, null)
  assert.equal(captain.cost.note, 'Cost is not estimated.')
  assert.equal(captain.cost.reason, captainReason)
  assert.deepEqual(captain.cost.unpricedModels, [])
  assert.deepEqual(captain.cost.byModel, [{ model: 'm', provider: null, rateKey: 'm', tasks: 0, priced: true, inputUsdPerMillion: 1, outputUsdPerMillion: 2, lowUsd: null, highUsd: null }])
})

test('estimator inputs are validated strictly, including hostile keys', () => {
  const run = (input) => estimateTemplateDryRun(estimateDefinition(), { variables: { what: 'x' }, ...input })
  throwsTemplate(() => run({ assumptions: { minutesPerTaskLow: 30, minutesPerTaskHigh: 10 } }), 'invalid', 'estimate.assumptions.minutesPerTaskLow must not exceed minutesPerTaskHigh')
  throwsTemplate(() => run({ assumptions: { minutesPerTaskLow: 0 } }), 'invalid', 'estimate.assumptions.minutesPerTaskLow must be a positive finite number')
  throwsTemplate(() => run({ assumptions: { bogus: 1 } }), 'invalid', 'estimate.assumptions.bogus is not allowed')
  throwsTemplate(() => run({ modelRates: { alpha: { inputUsdPerMillion: -1, outputUsdPerMillion: 2 } } }), 'invalid', 'estimate.modelRates["alpha"].inputUsdPerMillion must be a positive finite number')
  throwsTemplate(() => run({ modelRates: { alpha: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, mystery: 3 } } }), 'invalid')
  throwsTemplate(() => run({ modelRates: [] }), 'invalid')
  throwsTemplate(() => run({ bogus: true }), 'invalid')
  const hostileAssumptions = JSON.parse('{"__proto__":{"minutesPerTaskLow":1}}')
  throwsTemplate(() => run({ assumptions: hostileAssumptions }), 'invalid')
  const hostileRates = JSON.parse('{"__proto__":{"inputUsdPerMillion":1,"outputUsdPerMillion":1}}')
  throwsTemplate(() => run({ modelRates: hostileRates }), 'invalid')
  // Structural template errors still surface as invalid definitions.
  const cyclic = estimateDefinition()
  cyclic.tasks[0].dependencies = ['e']
  throwsTemplate(() => estimateTemplateDryRun(cyclic, { variables: { what: 'x' } }), 'invalid')
  // Missing variables are a preview problem, never a silent estimate of placeholder text.
  const missing = estimateTemplateDryRun(estimateDefinition(), { assumptions: fastAssumptions })
  assert.equal(missing.ready, false)
  assert.deepEqual(missing.unresolved, ['what'])
  assert.equal(missing.issues[0].code, 'missing_required')
})

test('dryRunTemplate reads stored and built-in templates without staging a team', async () => {
  const dir = await tempDir('agentteams-tpl-dryrun-')
  try {
    const path = join(dir, 'templates.json')
    const created = await createTemplate({ ...estimateDefinition(), name: 'Estimate Flow' }, { path })
    assert.equal((await listTemplates({ path })).filter(item => item.builtin === false).length, 1)
    const estimate = await dryRunTemplate(created.id, { variables: { what: 'x' }, modelRates: estimatorRates, assumptions: fastAssumptions }, { path })
    assert.equal(estimate.estimate, true)
    assert.equal(estimate.label, 'estimate')
    assert.equal(estimate.templateId, created.id)
    assert.equal(estimate.name, 'Estimate Flow')
    assert.equal(estimate.version, 1)
    assert.equal(estimate.ready, true)
    assert.ok(!('builtin' in estimate))
    assert.equal(estimate.tasks.count, 6)
    assert.equal(estimate.time.lowMinutes, 8)
    assert.equal(estimate.time.highMinutes, 24)
    assert.equal(estimate.cost.complete, true)
    assert.equal(estimate.cost.lowUsd, 1.54)
    assert.equal(estimate.cost.highUsd, 4.62)
    assert.equal(estimate.basis, TEMPLATE_ESTIMATE_BASIS)
    // Dry-running never changes the stored template or its history.
    const after = await getTemplate(created.id, { path })
    assert.equal(after.version, 1)
    assert.equal(after.definition.goal, 'Estimate {{what}}')
    assert.ok(after.definition.variables.length === 1)
    assert.equal((await listTemplateRevisions(created.id, { path })).length, 1)

    const missing = await dryRunTemplate(created.id, { modelRates: estimatorRates }, { path })
    assert.equal(missing.ready, false)
    assert.deepEqual(missing.unresolved, ['what'])
    assert.equal(missing.issues[0].code, 'missing_required')
    assert.equal(missing.definition.goal, 'Estimate {{what}}')
    assert.equal(missing.tasks.count, 6)
    assert.equal(missing.cost.complete, true)

    const builtin = await dryRunTemplate('builtin-research', {}, { path })
    assert.equal(builtin.estimate, true)
    assert.equal(builtin.label, 'estimate')
    assert.equal(builtin.basis, TEMPLATE_ESTIMATE_BASIS)
    assert.equal(builtin.templateId, 'builtin-research')
    assert.equal(builtin.version, 1)
    assert.equal(builtin.tasks.exact, false)
    assert.equal(builtin.tasks.count, 0)
    assert.equal(builtin.time.lowMinutes, null)
    assert.equal(builtin.time.highMinutes, null)
    assert.equal(builtin.cost.complete, false)
    assert.equal(builtin.cost.lowUsd, null)
    assert.equal(builtin.cost.highUsd, null)
    assert.ok(builtin.cost.reason.includes('captain-planned'))
    await rejectsTemplate(dryRunTemplate('missing-template', {}, { path }), 'not_found', 404, 'not found')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})




