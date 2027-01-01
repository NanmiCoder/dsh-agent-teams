import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { en } from '../lib/client/locales.js'

const reactUrl = import.meta.resolve('react')
const hook = registerHooks({
  resolve(specifier, context, next) {
    let source
    if (specifier.endsWith('.module.css')) source = 'export default new Proxy({}, { get: (_, key) => key })'
    if (specifier === '@deepseek-ai/dsh-client-ui-primitives') source = [
      'import React from ' + JSON.stringify(reactUrl),
      'export const Modal = (props) => {',
      '  if (props.open === false) return null',
      '  return React.createElement("div", { role: "dialog", "aria-modal": "true", "aria-label": props.title, className: props.className, "data-test-modal": "true" },',
      '    React.createElement("div", { className: props.contentClassName },',
      '      React.createElement("h2", null, props.title),',
      '      props.description ? React.createElement("p", null, props.description) : null,',
      '      props.closeLabel ? React.createElement("button", { type: "button", "aria-label": props.closeLabel, onClick: props.onClose }, "x") : null,',
      '      props.children),',
      '    props.footer ?? null)',
      '}',
    ].join('\n')
    if (context.parentURL?.endsWith('/client/ActivityPanel.js')) {
      if (specifier === './AgentTeamsCard.js') source = 'export const OPEN_PANEL_EVENT = "test-open"'
      if (specifier === './StagingPlanEditor.js') {
        source = 'import React from ' + JSON.stringify(reactUrl) + '; export const StagingPlanEditor = () => React.createElement("div", { "data-staging-editor-stub": "true" }, "staging-stub")'
      }
    }
    return source === undefined ? next(specifier, context) : { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
  },
})
const lib = await import('../lib/client/template-library.js')
const { TeamTemplateDialog } = await import('../lib/client/TeamTemplatePicker.js')
const { MemberEditor, TaskEditor } = await import('../lib/client/TemplateLibraryFields.js')
const { SaveTeamTemplateButton } = await import('../lib/client/SaveTeamTemplateButton.js')
const { TeamSection } = await import('../lib/client/ActivityPanel.js')
hook.deregister()

const {
  TEMPLATE_LIBRARY_ROUTE, TemplateRequestError, STORED_TASK_KINDS, STUDIO_LIMITS, MAX_STUDIO_MEMBERS,
  parseStoredTemplate, listStoredTemplates, getStoredTemplate, createStoredTemplate, updateStoredTemplate,
  deleteStoredTemplate, duplicateStoredTemplate, snapshotTeamTemplate,
  newStudioDraft, studioDraftFromView, studioFingerprint, studioCopyDraft,
  updateStudioMember, addStudioMember, removeStudioMember, moveStudioMember,
  addStudioTask, updateStudioTask, removeStudioTask, moveStudioTask, updateStudioReviewPolicy,
  splitLineList, splitTokenList, buildTemplatePayload, validateStudioDraft,
  mergeStoredTemplate, storedTemplateMatches, templateDateLabel, templateErrorMessage, buildLibraryComposerText,
} = lib

const t = (key, values = {}) => {
  assert.ok(key in en, 'missing English localization key: ' + key)
  return en[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
}

function view(overrides = {}) {
  return {
    id: 'field-crew', name: 'Field crew', builtin: false, readOnly: false, schemaVersion: 1, version: 3,
    createdAt: '2026-01-02T03:04:05.000Z', updatedAt: '2026-02-03T04:05:06.000Z', source: 'manual',
    ...overrides,
    definition: {
      goal: 'Ship a safe field release',
      description: 'A reusable discovery and delivery crew.',
      protocol: 'Share findings before edits.',
      executionPrompt: 'Keep changes small and evidence-led.',
      fallback: { provider: 'acme', model: 'fallback-1' },
      taskPlanning: 'seed',
      reviewPolicy: { requirementsMinRounds: 1, requirementsMaxRounds: 2, codeMaxRounds: 3, maxRepairAttempts: 2, requiredReviewers: ['Reviewer'] },
      members: [
        { name: 'Scout', role: 'Researcher', provider: 'acme', model: 'model-1', reasoning_effort: 'high', tool_policy: 'read-only', executionPrompt: 'Map the problem space.', fallback: { provider: 'acme', model: 'model-2' } },
        { name: 'Builder', role: 'Engineer' },
      ],
      tasks: [
        { id: 't1', subject: 'Map requirements', assignee: 'Scout', dependencies: [], kind: 'requirements', round: 1, objective: 'Understand the request', acceptance: 'Written checklist', inScope: ['Read the repository'], deliverables: ['Discovery note'], sourceFindingIds: ['f1'] },
        { id: 't2', subject: 'Implement slice', assignee: 'Builder', dependencies: ['t1'], kind: 'implementation', inScope: ['src only'], verify: 'Run the focused suite' },
      ],
      ...(overrides.definition ?? {}),
    },
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function validDraft() {
  return studioDraftFromView(parseStoredTemplate(view()))
}

test('stored template parser accepts the documented view and rejects malformed definitions', () => {
  const parsed = parseStoredTemplate(view())
  assert.ok(parsed)
  assert.equal(parsed.version, 3)
  assert.equal(parsed.definition.members[0].reasoning_effort, 'high')
  assert.equal(parsed.definition.tasks[0].kind, 'requirements')
  assert.equal(parsed.definition.tasks[0].round, 1)
  assert.equal(parsed.definition.tasks[1].kind, 'implementation')
  assert.equal(parseStoredTemplate(view({ definition: { taskPlanning: 'auto' } })), undefined)
  assert.equal(parseStoredTemplate(view({ version: '3' })), undefined)
  assert.equal(parseStoredTemplate(view({ definition: { members: [{ role: 'no name' }] } })), undefined)
  assert.equal(parseStoredTemplate(view({ definition: { tasks: [{ id: 't1', subject: 'x', assignee: 'Scout', dependencies: [], kind: 'unknown-kind' }] } })), undefined)
  assert.equal(parseStoredTemplate(null), undefined)
})

test('client repository wrappers use only documented template CRUD routes and payloads', async () => {
  const calls = []
  const saved = view({ version: 1 })
  const fetchMock = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) })
    if (init.method === 'DELETE') return jsonResponse({ id: saved.id, deleted: true })
    if (url.endsWith('/duplicate')) return jsonResponse({ template: { ...saved, id: 'field-crew-copy', name: 'Field crew copy' } }, 201)
    if (url.endsWith('/snapshot')) return jsonResponse({ template: { ...saved, source: 'snapshot', id: 'from-team' } }, 201)
    if (init.method === 'POST') return jsonResponse({ template: saved }, 201)
    if (init.method === 'PUT') return jsonResponse({ template: { ...saved, version: saved.version + 1 } })
    if (/\/templates\/[^/]+$/.test(url)) return jsonResponse({ template: saved })
    return jsonResponse({ templates: [parsedBuiltin(), saved] })
  }
  function parsedBuiltin() { return { ...saved, id: 'builtin-research', name: 'Research Team', builtin: true, readOnly: true, version: 1, source: undefined } }
  try {
    assert.equal(TEMPLATE_LIBRARY_ROUTE, '/plugins/dsh-agent-teams/templates')
    const listed = await listStoredTemplates(fetchMock)
    assert.deepEqual(listed.map((item) => item.id), ['builtin-research', 'field-crew'])
    assert.equal((await getStoredTemplate('field crew/1', fetchMock)).id, 'field-crew')
    const payload = buildTemplatePayload(validDraft(), { forCreate: true })
    const created = await createStoredTemplate(payload, fetchMock)
    assert.equal(created.id, 'field-crew')
    assert.equal((await updateStoredTemplate('field crew', { ...payload, id: undefined }, fetchMock)).version, 2)
    await deleteStoredTemplate('field-crew', fetchMock)
    assert.equal((await duplicateStoredTemplate('field-crew', { name: '  Field crew copy  ', id: '  ' }, fetchMock)).id, 'field-crew-copy')
    assert.equal((await snapshotTeamTemplate({ sessionId: '  captain-session ', teamId: ' team-1 ', name: '  Saved crew ', goal: '  Keep it safe ' }, fetchMock)).source, 'snapshot')
  } catch (error) {
    assert.fail('unexpected wrapper failure: ' + error.stack)
  }
  assert.deepEqual(calls.map((call) => call.method), ['GET', 'GET', 'POST', 'PUT', 'DELETE', 'POST', 'POST'])
  assert.equal(calls[0].url, TEMPLATE_LIBRARY_ROUTE)
  assert.equal(calls[0].headers.accept, 'application/json')
  assert.equal(calls[1].url, TEMPLATE_LIBRARY_ROUTE + '/field%20crew%2F1')
  assert.equal(calls[2].url, TEMPLATE_LIBRARY_ROUTE)
  assert.equal(calls[2].headers['content-type'], 'application/json')
  assert.equal(calls[2].body.id, 'field-crew')
  assert.equal(calls[3].url, TEMPLATE_LIBRARY_ROUTE + '/field%20crew')
  assert.equal(calls[4].url, TEMPLATE_LIBRARY_ROUTE + '/field-crew')
  assert.equal(calls[5].url, TEMPLATE_LIBRARY_ROUTE + '/field-crew/duplicate')
  assert.deepEqual(calls[5].body, { name: 'Field crew copy' })
  assert.equal(calls[6].url, TEMPLATE_LIBRARY_ROUTE + '/snapshot')
  assert.deepEqual(calls[6].body, { sessionId: 'captain-session', teamId: 'team-1', name: 'Saved crew', goal: 'Keep it safe' })
  assert.ok(calls.every((call) => !call.url.includes('instantiate')), 'inserting/saving must never instantiate a team')
  assert.ok(calls.every((call) => (call.body === undefined) || !JSON.stringify(call.body).includes('approval')))
})

test('template API failures stay honest: network, server codes, malformed envelopes', async () => {
  await assert.rejects(() => listStoredTemplates(async () => { throw new Error('offline') }), (error) => error instanceof TemplateRequestError && error.code === 'network')
  await assert.rejects(() => updateStoredTemplate('builtin-research', {}, async () => jsonResponse({ error: 'Built-in templates are read-only.', code: 'immutable' }, 403)), (error) => error.code === 'immutable' && error.status === 403 && error.message.includes('read-only'))
  await assert.rejects(() => listStoredTemplates(async () => new Response('not json', { status: 500 })), (error) => error.code === 'http' && error.status === 500)
  await assert.rejects(() => listStoredTemplates(async () => jsonResponse({ templates: 'nope' })), (error) => error.code === 'invalid_response')
  await assert.rejects(() => listStoredTemplates(async () => jsonResponse({ templates: [{ id: 'broken' }] })), (error) => error.code === 'invalid_response')
  await assert.rejects(() => getStoredTemplate('x', async () => new Response('<html>', { status: 200 })), (error) => error.code === 'invalid_response')
  await assert.rejects(() => snapshotTeamTemplate({ sessionId: ' ', teamId: 'x' }, async () => { throw new Error('must not fetch') }), (error) => error.code === 'captain_unavailable' && error.status === 0)
  assert.equal(templateErrorMessage(new TemplateRequestError('offline', { code: 'network' }), t), en['template.lib.error.network'])
  assert.equal(templateErrorMessage(new TemplateRequestError('read-only', { code: 'immutable' }), t), en['template.lib.error.immutable'])
  assert.equal(templateErrorMessage(new TemplateRequestError('not here', { code: 'not_found' }), t), en['template.lib.error.notFound'])
  assert.ok(templateErrorMessage(new TemplateRequestError('field X is invalid', { code: 'invalid' }), t).includes('field X is invalid'))
  assert.equal(templateErrorMessage(new TemplateRequestError('mystery', { code: 'teapot' }), t), t('template.lib.error.detail', { detail: 'mystery' }))
  assert.equal(templateErrorMessage(new Error('anything'), t), en['template.lib.error.network'])
})

test('a new studio draft validates, and every stored field round-trips into an editable draft', () => {
  const draft = validDraft()
  assert.deepEqual(validateStudioDraft(draft, t), [])
  assert.equal(draft.id, 'field-crew')
  assert.equal(draft.reviewPolicy.requirementsMinRounds, '1')
  assert.equal(draft.reviewPolicy.requiredReviewers, 'Reviewer')
  assert.equal(draft.fallbackProvider, 'acme')
  assert.equal(draft.members[0].reasoningEffort, 'high')
  assert.equal(draft.members[0].toolPolicy, 'read-only')
  assert.equal(draft.members[0].fallbackModel, 'model-2')
  assert.equal(draft.members[0].executionPrompt, 'Map the problem space.')
  assert.equal(draft.tasks[1].kind, 'implementation')
  assert.equal(draft.tasks[1].dependencies, 't1')
  assert.equal(draft.tasks[0].inScope, 'Read the repository')
  assert.equal(draft.tasks[0].sourceFindingIds, 'f1')
  assert.equal(studioFingerprint(draft), studioFingerprint(validDraft()))
  assert.equal(studioFingerprint(draft), JSON.stringify(draft))
  assert.deepEqual(validateStudioDraft(newStudioDraft(), t).map((issue) => issue.path).slice(0, 4), ['name', 'goal', 'members.0.name', 'tasks'].filter((p) => p !== 'tasks'))
})

test('validation covers identity, fallback pairing, roster bounds and reserved names', () => {
  const issues = (draft) => validateStudioDraft(draft, t).map((issue) => issue.path)
  let draft = { ...validDraft(), id: 'Bad ID!', fallbackProvider: 'acme', fallbackModel: '' }
  assert.ok(issues(draft).includes('id'))
  assert.ok(issues(draft).includes('fallback'))
  draft = { ...validDraft(), id: 'builtin-mine' }
  assert.match(validateStudioDraft(draft, t).find((issue) => issue.path === 'id').message, /built-in|reserved/i)
  draft = { ...validDraft(), id: 'from-team' }
  assert.ok(issues(draft).includes('id'))
  draft = { ...validDraft(), name: 'n'.repeat(STUDIO_LIMITS.name + 1), goal: 'g'.repeat(STUDIO_LIMITS.goal + 1), description: 'd'.repeat(STUDIO_LIMITS.description + 1) }
  assert.ok(['name', 'goal', 'description'].every((path) => issues(draft).includes(path)))
  draft = validDraft()
  draft = updateStudioMember(draft, 1, { name: 'scout' })
  assert.ok(issues(draft).includes('members.1.name'))
  draft = updateStudioMember(draft, 1, { name: 'Captain' })
  assert.ok(issues(draft).includes('members.1.name'))
  draft = updateStudioMember(draft, 0, { provider: '', model: 'model-1' })
  assert.ok(issues(draft).includes('members.0.provider'))
  const missingProvider = validateStudioDraft(draft, t).find((issue) => issue.path === 'members.0.provider')
  assert.ok(missingProvider.message.includes(en['template.lib.field.provider']), 'pairing error should name the missing provider field')
  draft = updateStudioMember(draft, 0, { provider: 'acme', model: '' })
  assert.ok(issues(draft).includes('members.0.model'))
  assert.ok(validateStudioDraft(draft, t).some((issue) => issue.path === 'members.0.model' && issue.message.includes(en['template.lib.field.model'])))
  draft = updateStudioMember(draft, 0, { provider: 'acme', model: 'model-1', fallbackProvider: 'acme', fallbackModel: '' })
  assert.ok(issues(draft).includes('members.0.fallback.model'))
  draft = validDraft()
  assert.ok(issues({ ...draft, members: [] }).includes('members'))
  draft = validDraft()
  while (draft.members.length < MAX_STUDIO_MEMBERS) draft = addStudioMember(draft)
  assert.equal(draft.members.length, MAX_STUDIO_MEMBERS)
  assert.equal(addStudioMember(draft).members.length, MAX_STUDIO_MEMBERS, 'the add action stops at the roster cap')
  draft = { ...draft, members: [...draft.members, { ...draft.members[0], name: 'Understudy' }] }
  assert.equal(draft.members.length, MAX_STUDIO_MEMBERS + 1)
  assert.ok(issues(draft).includes('members'), 'a manually oversized draft is still rejected client-side')
})

test('seeded task validation checks ids, assignments, dependencies, kinds, rounds and list limits', () => {
  let draft = { ...validDraft(), taskPlanning: 'seed' }
  draft = updateStudioTask(draft, 0, { subject: '', assignee: 'Nobody', dependencies: 't1 ghost', kind: 'ship-it', round: '0', sourceFindingIds: 'f1 f2' })
  draft = updateStudioTask(draft, 1, { id: 't1', inScope: 'src\n' + 'x'.repeat(STUDIO_LIMITS.listItem + 1) })
  const issuePaths = validateStudioDraft(draft, t).map((issue) => issue.path)
  for (const path of ['tasks.0.subject', 'tasks.0.assignee', 'tasks.0.dependencies', 'tasks.0.kind', 'tasks.0.round', 'tasks.1.id', 'tasks.1.inScope']) assert.ok(issuePaths.includes(path), 'expected issue at ' + path)
  assert.ok(!issuePaths.includes('tasks.0.sourceFindingIds'), 'comma/space token formatting is normalized')
  const message = validateStudioDraft(draft, t).find((issue) => issue.path === 'tasks.0.dependencies').message
  assert.ok(message.includes('ghost'))
  draft = validDraft()
  draft = updateStudioTask(draft, 0, { dependencies: 't1' })
  assert.ok(validateStudioDraft(draft, t).some((issue) => issue.path === 'tasks.0.dependencies' && issue.message.includes('t1')))
  draft = validDraft()
  draft = updateStudioTask(draft, 0, { id: ' ' })
  assert.ok(validateStudioDraft(draft, t).some((issue) => issue.path === 'tasks.0.id'))
  draft = validDraft()
  draft = updateStudioTask(draft, 1, { dependencies: 'ghost' })
  assert.ok(validateStudioDraft(draft, t).some((issue) => issue.path === 'tasks.1.dependencies' && issue.message.includes('ghost')))
  draft = validDraft()
  draft = updateStudioTask(draft, 0, { acceptance: 'a'.repeat(STUDIO_LIMITS.taskText + 1), inScope: Array.from({ length: STUDIO_LIMITS.listItems + 1 }, (_, i) => 'item-' + i).join('\n') })
  const longPaths = validateStudioDraft(draft, t).map((issue) => issue.path)
  assert.ok(longPaths.includes('tasks.0.acceptance'))
  assert.ok(longPaths.includes('tasks.0.inScope'))
  draft = validDraft()
  draft = updateStudioTask(draft, 0, { round: '' })
  assert.deepEqual(validateStudioDraft(draft, t), [], 'a blank round means the server default')
  draft = { ...validDraft(), taskPlanning: 'captain' }
  draft = updateStudioTask(draft, 0, { subject: '', kind: 'ship-it', dependencies: 't1 ghost', round: '-4' })
  assert.deepEqual(validateStudioDraft(draft, t), [], 'captain-planned templates do not validate seeded tasks')
})

test('review policy and list bounds are validated with localized field names', () => {
  let draft = validDraft()
  draft = updateStudioReviewPolicy(draft, { requirementsMinRounds: '4', requirementsMaxRounds: '2', codeMaxRounds: '0', maxRepairAttempts: '1.5', requiredReviewers: 'a'.repeat(STUDIO_LIMITS.provider + 1) })
  let issues = validateStudioDraft(draft, t)
  assert.ok(issues.some((issue) => issue.path === 'reviewPolicy'))
  draft = updateStudioReviewPolicy(draft, { requirementsMinRounds: '4', requirementsMaxRounds: '2', codeMaxRounds: '3', maxRepairAttempts: '2', requiredReviewers: Array.from({ length: STUDIO_LIMITS.listItems + 1 }, (_, i) => 'r' + i).join(', ') })
  issues = validateStudioDraft(draft, t)
  assert.ok(issues.some((issue) => issue.path === 'reviewPolicy.requirementsMaxRounds'))
  assert.ok(issues.some((issue) => issue.path === 'reviewPolicy.requiredReviewers' && issue.message.includes(en['template.lib.field.requiredReviewers'])))
  draft = updateStudioReviewPolicy(draft, { requirementsMinRounds: '2', requirementsMaxRounds: '4', requiredReviewers: 'alice, alice, bob' })
  assert.deepEqual(validateStudioDraft(draft, t), [])
  const payload = buildTemplatePayload(draft, { forCreate: false })
  assert.deepEqual(payload.reviewPolicy, { requirementsMinRounds: 2, requirementsMaxRounds: 4, codeMaxRounds: 3, maxRepairAttempts: 2, requiredReviewers: ['alice', 'bob'] })
  assert.equal(splitLineList(' a\n\na \n b ').length, 2)
  assert.deepEqual(splitTokenList(' a, b\na '), ['a', 'b'])
})

test('draft editing helpers keep member assignments, ordering and limits coherent', () => {
  let draft = validDraft()
  draft = updateStudioMember(draft, 0, { name: 'Builder' })
  assert.equal(draft.tasks[0].assignee, 'Builder')
  assert.equal(draft.tasks[1].assignee, 'Builder')
  draft = updateStudioMember(draft, 0, { name: 'Scout' })
  assert.equal(draft.tasks[0].assignee, 'Scout')
  draft = moveStudioMember(draft, 0, 1)
  assert.deepEqual(draft.members.map((member) => member.name), ['Builder', 'Scout'])
  draft = moveStudioMember(draft, 1, 1)
  assert.deepEqual(draft.members.map((member) => member.name), ['Builder', 'Scout'])
  draft = { ...draft, members: [draft.members[0]] }
  assert.equal(removeStudioMember(draft, 0).members.length, 1, 'the last member cannot be removed')
  draft = validDraft()
  draft = addStudioTask(draft)
  assert.equal(draft.tasks.at(-1).id, 't3')
  assert.equal(draft.tasks.at(-1).assignee, 'Scout')
  assert.equal(draft.tasks.at(-1).kind, 'work')
  draft = updateStudioTask(draft, 2, { id: 'facts', kind: 'requirements' })
  assert.equal(addStudioTask(draft).tasks.at(-1).id, 't3', 'the next id is the first free numeric slot')
  assert.equal(removeStudioTask(draft, 1).tasks.length, 2)
  assert.deepEqual(moveStudioTask(draft, 2, -1).tasks.map((task) => task.id), ['t1', 'facts', 't2'])
  assert.deepEqual(moveStudioTask(draft, 0, 1).tasks.map((task) => task.id), ['t2', 't1', 'facts'])
  const copy = studioCopyDraft(draft)
  assert.equal(copy.id, '')
  assert.equal(copy.name, 'Field crew (copy)')
  assert.equal(draft.id, 'field-crew', 'copying must not mutate the source')
  assert.equal(studioCopyDraft({ ...draft, name: 'x'.repeat(120) }).name.length, STUDIO_LIMITS.name)
  assert.deepEqual([...STORED_TASK_KINDS], ['work', 'requirements', 'implementation', 'verification', 'review', 'repair', 'integration'])
})

test('wire payload trims text, omits blanks, maps snapshot field names and only sends seeded tasks', () => {
  let draft = validDraft()
  draft = { ...draft, name: '  Field crew  ', goal: '  Goal  ', id: ' field-crew ', description: '   ', fallbackProvider: 'acme', fallbackModel: 'gpt-fallback' }
  draft = updateStudioReviewPolicy(draft, { requiredReviewers: '' })
  draft = updateStudioMember(draft, 0, { fallbackProvider: 'acme', fallbackModel: '' })
  draft = updateStudioTask(draft, 0, { id: ' t1 ', subject: ' Map requirements ', round: '2', acceptance: '  ', sourceFindingIds: 'f1, f2' })
  const createPayload = buildTemplatePayload(draft, { forCreate: true })
  assert.equal(createPayload.id, 'field-crew')
  assert.equal(createPayload.name, 'Field crew')
  assert.equal(createPayload.goal, 'Goal')
  assert.equal(createPayload.description, undefined)
  assert.deepEqual(createPayload.fallback, { provider: 'acme', model: 'gpt-fallback' })
  assert.deepEqual(createPayload.reviewPolicy.requiredReviewers, undefined)
  assert.equal(createPayload.members[0].reasoning_effort, 'high')
  assert.equal(createPayload.members[0].tool_policy, 'read-only')
  assert.equal(createPayload.members[0].fallback, undefined, 'incomplete member fallback is never sent')
  assert.equal(createPayload.members[1].role, 'Engineer')
  assert.equal(createPayload.members[0].role, 'Researcher')
  assert.equal(createPayload.tasks[0].id, 't1')
  assert.equal(createPayload.tasks[0].subject, 'Map requirements')
  assert.equal(createPayload.tasks[0].round, 2)
  const unvalidated = updateStudioTask(draft, 0, { round: '0' })
  assert.equal('round' in buildTemplatePayload(unvalidated, { forCreate: true }).tasks[0], false, 'invalid round text never serializes as JSON null')
  assert.ok(validateStudioDraft(unvalidated, t).some((issue) => issue.path === 'tasks.0.round'))
  assert.equal(createPayload.tasks[0].acceptance, undefined)
  assert.deepEqual(createPayload.tasks[0].sourceFindingIds, ['f1', 'f2'])
  assert.deepEqual(createPayload.tasks[0].inScope, ['Read the repository'])
  assert.deepEqual(createPayload.tasks[0].deliverables, ['Discovery note'])
  assert.equal(createPayload.tasks[1].kind, 'implementation')
  assert.deepEqual(createPayload.tasks[1].dependencies, ['t1'])
  assert.equal('reviewedTaskId' in createPayload.tasks[1], false)
  const updatePayload = buildTemplatePayload(draft, { forCreate: false })
  assert.equal('id' in updatePayload, false)
  const captainPayload = buildTemplatePayload({ ...validDraft(), taskPlanning: 'captain' }, { forCreate: true })
  assert.deepEqual(captainPayload.tasks, [])
  const noPolicy = buildTemplatePayload({ ...validDraft(), reviewPolicy: { requirementsMinRounds: '', requirementsMaxRounds: '', codeMaxRounds: '', maxRepairAttempts: '', requiredReviewers: '' } }, { forCreate: true })
  assert.equal('reviewPolicy' in noPolicy, false)
})

test('merging saved views keeps built-ins first in server order and sorts only custom templates', () => {
  const builtinResearch = parseStoredTemplate(view({ id: 'builtin-research', name: 'Research Team', builtin: true, readOnly: true, version: 1 }))
  const builtinCode = parseStoredTemplate(view({ id: 'builtin-code-delivery', name: 'Code Delivery Team', builtin: true, readOnly: true, version: 1 }))
  const alpha = parseStoredTemplate(view({ id: 'alpha', name: 'Alpha', source: 'manual' }))
  const zeta = parseStoredTemplate(view({ id: 'zeta', name: 'Zeta', source: 'manual' }))
  // The initial list already carries built-ins in server order; merge only adds or replaces rows.
  let list = [builtinResearch, builtinCode, zeta]
  list = mergeStoredTemplate(list, alpha)
  assert.deepEqual(list.map((item) => item.id), ['builtin-research', 'builtin-code-delivery', 'alpha', 'zeta'])
  const replacedBuiltin = mergeStoredTemplate(list, { ...builtinCode, version: 2 })
  assert.deepEqual(replacedBuiltin.map((item) => item.id), ['builtin-research', 'builtin-code-delivery', 'alpha', 'zeta'], 'an existing built-in stays in its server position')
  assert.equal(replacedBuiltin[1].version, 2)
  const updated = parseStoredTemplate(view({ id: 'alpha', name: 'Alpha renewed', version: 6 }))
  list = mergeStoredTemplate(list, updated)
  assert.deepEqual(list.map((item) => item.id), ['builtin-research', 'builtin-code-delivery', 'alpha', 'zeta'])
  assert.equal(list.find((item) => item.id === 'alpha').version, 6)
  assert.equal(list.length, 4)
})

test('library search, date and composer text are useful suggestions that never execute tools', () => {
  const crew = parseStoredTemplate(view())
  assert.equal(storedTemplateMatches(crew, 'FIELD'), true)
  assert.equal(storedTemplateMatches(crew, 'safety'), false)
  assert.equal(storedTemplateMatches(crew, 'researcher'), true)
  assert.equal(storedTemplateMatches(crew, 'map requirements'), true)
  assert.equal(storedTemplateMatches(crew, 'map requirements'), true)
  assert.equal(storedTemplateMatches(crew, 'scout'), true)
  assert.equal(templateDateLabel(crew), '2026-02-03')
  assert.equal(templateDateLabel({ ...crew, updatedAt: undefined, createdAt: undefined }), '')
  const text = buildLibraryComposerText(crew, t)
  assert.ok(text.startsWith('/agent-teams Ship a safe field release'))
  assert.ok(text.includes('Field crew'))
  assert.ok(text.includes('field-crew'))
  assert.ok(text.includes(en['template.composer.intro']))
  assert.ok(text.includes(en['template.composer.guardrail']))
  assert.ok(text.includes('1. Scout — Researcher: Map the problem space.'))
  assert.ok(text.includes('2. Builder — Engineer'))
  assert.ok(text.includes('Share findings before edits.'))
  assert.ok(text.includes('Keep changes small and evidence-led.'))
  assert.ok(text.includes('- [t1] Map requirements → Scout'))
  assert.ok(text.includes('t1'))
  assert.ok(text.includes('- [t2] Implement slice → Builder'))
  assert.doesNotMatch(text, /agent_teams_(create|approve|spawn|save|instantiate)/i)
  assert.doesNotMatch(text, /\/instantiate/)
  assert.equal(typeof globalThis.fetch, 'function', 'Node fetch exists; insertion still performs no network request')
  let called = false
  const original = globalThis.fetch
  globalThis.fetch = (...args) => { called = true; return original(...args) }
  try { buildLibraryComposerText(crew, t) } finally { globalThis.fetch = original }
  assert.equal(called, false, 'building the composer suggestion must not call fetch')
  const captainOnly = buildLibraryComposerText({ ...crew, definition: { ...crew.definition, taskPlanning: 'captain', members: [crew.definition.members[1]], tasks: [] } }, t)
  assert.ok(captainOnly.includes('2. Builder') || captainOnly.includes('1. Builder'))
  assert.ok(!captainOnly.includes('Implement slice'))
  assert.ok(captainOnly.includes(en['template.composer.guardrail']))
})

test('quick-start tabs render accessible tab semantics alongside the unchanged starter form', () => {
  const html = renderToStaticMarkup(React.createElement(TeamTemplateDialog, { open: true, onClose() {}, onInsert() { return true }, t }))
  assert.match(html, /role="tablist"/)
  assert.equal((html.match(/role="tab"/g) ?? []).length, 2)
  assert.match(html, /data-template-tab="quick"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-template-tab="quick"/)
  assert.match(html, /data-template-tab="library"/)
  assert.match(html, /role="tabpanel"/)
  assert.match(html, /aria-controls="[^"]+-panel-quick"/)
  assert.match(html, /data-template-goal/)
  assert.match(html, /data-template-roster/)
  assert.match(html, /data-team-template-insert/)
  assert.doesNotMatch(html, /data-template-library/, 'only the selected tab panel is rendered')
  assert.ok(!html.includes('aria-selected="true" data-template-tab="library"'))
  assert.equal(renderToStaticMarkup(React.createElement(TeamTemplateDialog, { open: false, onClose() {}, onInsert() { return true }, t })), '')
})

test('member editor exposes labelled inputs, advanced route fields and explicit invalid state', () => {
  const draft = validDraft()
  const html = renderToStaticMarkup(React.createElement(MemberEditor, {
    t, member: draft.members[0], index: 0, count: 2, invalid: new Set(['members.0.provider']), onChange() {}, onMove() {}, onRemove() {},
  }))
  assert.match(html, /data-template-member="0"/)
  assert.match(html, /data-member-name/)
  assert.match(html, /data-member-role/)
  assert.match(html, /data-member-provider/)
  assert.match(html, /data-member-model/)
  assert.match(html, /data-member-fallback-provider/)
  assert.match(html, /data-member-tool-policy/)
  assert.match(html, /data-member-execution-prompt/)
  assert.match(html, /Map the problem space\./)
  assert.match(html, /<details[^>]*open=""/, 'advanced options open when an issue points at a nested field')
  assert.match(html, /data-member-provider[^>]*aria-invalid="true"|aria-invalid="true"[^>]*data-member-provider/)
  // value precedes aria-invalid in JSX, and model is valid in this fixture.
  assert.doesNotMatch(html, /data-member-model[^>]*aria-invalid="true"/)
  assert.match(html, /<label class="field"><span class="label">Member name/)
  assert.equal((html.match(/<label/g) ?? []).length, 8, 'each member setting is wrapped in a label, including the paired fallback control')
  assert.equal((html.match(/<label/g) ?? []).length, (html.match(/<\/label>/g) ?? []).length, 'labels are balanced')
  assert.doesNotMatch(html, /<label[^>]*>[^]*?<button[^]*?<\/button>[^]*?<\/label>/, 'buttons are not nested inside labels')
})

test('task editor renders roster assignment, kind, dependencies and auto-opens missing gate details', () => {
  let draft = validDraft()
  draft = updateStudioTask(draft, 0, { objective: '', acceptance: '', kind: 'requirements' })
  const html = renderToStaticMarkup(React.createElement(TaskEditor, {
    t, task: draft.tasks[0], index: 0, count: 2, members: draft.members, invalid: new Set(['tasks.0.assignee']), onChange() {}, onMove() {}, onRemove() {},
  }))
  assert.match(html, /data-task-id/)
  assert.match(html, /data-task-kind/)
  assert.match(html, /data-task-assignee/)
  assert.match(html, /<option value="Scout" selected="">/)
  assert.match(html, /data-task-dependencies/)
  assert.match(html, /<details[^>]*open=""/, 'quality-gate details open when objective/acceptance are missing')
  assert.match(html, /data-task-objective/)
  assert.match(html, /data-task-acceptance/)
  assert.match(html, /data-task-verify/)
  assert.match(html, /data-task-reviewed/)
  assert.match(html, /data-task-finding-ids/)
  assert.match(html, /data-task-source/)
  assert.match(html, /data-task-coverage/)
  assert.match(html, /data-task-assignee[^>]*aria-invalid="true"|aria-invalid="true"[^>]*data-task-assignee/)
  assert.match(html, /<label class="field"><span class="label">Assignee/)
  const work = { ...draft.tasks[0], kind: 'work', objective: 'Complete the assigned work', acceptance: 'Report evidence', dependencies: 't1, t2' }
  const closed = renderToStaticMarkup(React.createElement(TaskEditor, {
    t, task: work, index: 1, count: 2, members: draft.members, invalid: new Set(), onChange() {}, onMove() {}, onRemove() {},
  }))
  assert.doesNotMatch(closed, /<details[^>]*open=""/, 'ordinary work with complete details stays compact')
  assert.match(closed, /value="t1, t2"/)
})

test('save-team trigger is integrated only in live editable team views', () => {
  const dialogClosed = renderToStaticMarkup(React.createElement(SaveTeamTemplateButton, { team: { name: 'Field crew', description: 'Ship safely', captainSessionId: 'cap', teamId: 'team-1' }, t, variant: 'hero' }))
  assert.match(dialogClosed, /data-save-team-template="hero"/)
  assert.match(dialogClosed, /aria-haspopup="dialog"/)
  assert.ok(dialogClosed.includes(en['saveTeam.trigger']))
  assert.doesNotMatch(dialogClosed, /data-save-team-form/, 'the dialog only opens on request')
  const liveTeam = {
    workspace: 'A', teamId: 'live', captainSessionId: 'captain', name: 'Field crew', description: 'Ship safely', phase: 'running',
    members: [{ id: 'member-1', name: 'Developer', role: 'engineer', activity: 'working', progress: 0, done: 0, total: 1, currentTask: 't1', unread: 0, status: 'working' }],
    tasks: [{ id: 't1', subject: 'Implement', status: 'in_progress', state: 'running', assignee: 'Developer', dependencies: [], depth: 0 }],
    messageCount: 0, captainInbox: [],
  }
  const liveWorkspace = renderToStaticMarkup(React.createElement(TeamSection, { team: liveTeam, workspace: true, readOnly: false, onNavigate() {}, t }))
  assert.match(liveWorkspace, /data-save-team-template="hero"/)
  assert.match(liveWorkspace, /teamStopButton/, 'existing running controls remain present')
  const liveHeader = renderToStaticMarkup(React.createElement(TeamSection, { team: liveTeam, workspace: false, readOnly: false, onNavigate() {}, t }))
  assert.match(liveHeader, /data-save-team-template="header"/)
  const readOnly = renderToStaticMarkup(React.createElement(TeamSection, { team: liveTeam, workspace: true, readOnly: true, onNavigate() {}, t }))
  assert.doesNotMatch(readOnly, /data-save-team-template/, 'read-only transcript/console never offers a save action')
  const historic = renderToStaticMarkup(React.createElement(TeamSection, { team: liveTeam, workspace: true, readOnly: false, historic: true, onNavigate() {}, t }))
  assert.doesNotMatch(historic, /data-save-team-template/, 'archived history never offers a save action')
})
