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
      `import React from ${JSON.stringify(reactUrl)}`,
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
        source = `import React from ${JSON.stringify(reactUrl)}; export const StagingPlanEditor = () => React.createElement("div", { "data-staging-editor-stub": "true" }, "staging-stub")`
      }
    }
    return source === undefined
      ? next(specifier, context)
      : { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})
const { TeamSection } = await import('../lib/client/ActivityPanel.js')
const { TeamList, WorkspaceFilter } = await import('../lib/client/TeamList.js')
const { ConsoleReturnButton, CONSOLE_PANEL_ID, TeamConsole, restoreConsoleTarget } = await import('../lib/client/TeamConsole.js')
const { createTeamConsoleState, teamRecordKey } = await import('../lib/client/team-console-state.js')
const { createConsoleReturnTarget, openMemberFromConsole } = await import('../lib/client/session-navigation.js')
const { TeamTemplateDialog, TeamTemplateForm, AgentTeamsTemplateButton } = await import('../lib/client/TeamTemplatePicker.js')
const {
  TEAM_TEMPLATES, MAX_TEMPLATE_AGENTS, templateDraft, buildTemplateComposerText,
  updateDraftGoal, updateDraftAgent, addDraftAgent, removeDraftAgent, isValidTemplateDraft,
} = await import('../lib/client/team-templates.js')
const { fillAgentTeamsComposer, registerComposerDraftWriter, scheduleComposerFill } = await import('../lib/client/composer-draft.js')
hook.deregister()

const t = (key, values = {}) => en[key].replace(/\{(\w+)\}/g, (_, name) => String(values[name]))

function team(workspace, teamId, overrides = {}) {
  return {
    workspace,
    teamId,
    captainSessionId: 'captain',
    name: `${workspace} crew`,
    phase: 'running',
    members: [{
      id: 'member-1', name: 'Developer', role: 'engineer', activity: 'working',
      progress: 0, done: 0, total: 1, currentTask: 't1', unread: 0, status: 'working',
    }],
    tasks: [{ id: 't1', subject: 'Implement', status: 'in_progress', state: 'running', assignee: 'Developer', dependencies: [], depth: 0 }],
    messageCount: 0,
    captainInbox: [],
    ...overrides,
  }
}

test('team list groups by workspace and marks archive rows as history', () => {
  const live = team('A', 'same')
  const archived = team('B', 'same', { name: 'B crew' })
  const rows = [
    { key: JSON.stringify(['A', 'captain', 'same']), team: live, historic: false },
    { key: JSON.stringify(['B', 'captain', 'same']), team: archived, historic: true },
  ]
  const html = renderToStaticMarkup(React.createElement(TeamList, {
    rows, selectedKey: rows[0].key, onSelect() {}, t,
  }))
  assert.match(html, /data-workspace="A"/)
  assert.match(html, /data-workspace="B"/)
  assert.match(html, /aria-pressed="true"/)
  assert.match(html, /data-console-team-state="history"/)
  assert.ok(html.includes(en['console.history']))
  assert.ok(html.includes(en['console.progress'].replace('{completed}', '0').replace('{total}', '1')))
})

test('workspace filter is hidden for one workspace and exposes counts otherwise', () => {
  const single = renderToStaticMarkup(React.createElement(WorkspaceFilter, {
    workspaces: ['A'], counts: new Map([['A', 1]]), total: 1, value: null, onChange() {}, t,
  }))
  assert.equal(single, '')

  const multi = renderToStaticMarkup(React.createElement(WorkspaceFilter, {
    workspaces: ['A', 'B'],
    counts: new Map([['A', 2], ['B', 1]]),
    total: 3,
    value: 'B',
    onChange() {},
    t,
  }))
  assert.match(multi, /data-console-workspace-filter/)
  assert.ok(multi.includes(en['console.allWorkspaces']))
  assert.match(multi, /aria-pressed="true"[^>]*data-workspace="B"|data-workspace="B"[^>]*aria-pressed="true"/)
})

test('read-only console details keep member navigation but hide stop and staging controls', () => {
  const runningHtml = renderToStaticMarkup(React.createElement(TeamSection, {
    team: team('A', 'live'),
    workspace: true,
    readOnly: false,
    onNavigate() {},
    t,
  }))
  assert.match(runningHtml, /teamStopButton/, 'editable running view must expose the stop button (falsifiability control)')

  const html = renderToStaticMarkup(React.createElement(TeamSection, {
    team: team('A', 'live'),
    workspace: true,
    readOnly: true,
    onNavigate() {},
    t,
  }))
  assert.match(html, /data-workspace-team="true"/)
  assert.doesNotMatch(html, /teamStopButton/)
  assert.ok(html.includes('Developer'))

  const staged = team('A', 'staged-plan', { phase: 'staged' })
  const stagingEditable = renderToStaticMarkup(React.createElement(TeamSection, {
    team: staged,
    workspace: true,
    readOnly: false,
    modelDirectory: {},
    onContinuePlanning() {},
    onDiscarded() {},
    onNavigate() {},
    t,
  }))
  assert.match(stagingEditable, /data-staging-editor-stub="true"/, 'editable staged view must render StagingPlanEditor')

  const stagingReadOnly = renderToStaticMarkup(React.createElement(TeamSection, {
    team: staged,
    workspace: true,
    readOnly: true,
    modelDirectory: {},
    onContinuePlanning() {},
    onDiscarded() {},
    onNavigate() {},
    t,
  }))
  assert.doesNotMatch(stagingReadOnly, /data-staging-editor-stub="true"/, 'read-only staged view must hide StagingPlanEditor')

  const historic = renderToStaticMarkup(React.createElement(TeamSection, {
    team: team('A', 'old'),
    workspace: true,
    historic: true,
    readOnly: true,
    onNavigate() {},
    t,
  }))
  assert.ok(historic.includes(en['team.ended']))
})

test('ConsoleReturnButton shows only for the remembered member session and restores panel and team selection', async () => {
  const state = createTeamConsoleState({ storage: null, now: () => 1 })
  const teamA = team('A', 'first')
  const teamB = team('B', 'second')
  state.apply({ live: [teamA, teamB] })
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamA))

  const navigation = createConsoleReturnTarget()
  const emptyHtml = renderToStaticMarkup(React.createElement(ConsoleReturnButton, {
    sessionId: 'member-1',
    navigation,
    state,
    openConsole: () => true,
    t,
  }))
  assert.equal(emptyHtml, '', 'button stays hidden with no remembered return target')

  navigation.remember({
    panelId: CONSOLE_PANEL_ID,
    teamKey: teamRecordKey(teamB),
    memberSessionId: 'member-1',
  })

  const otherSessionHtml = renderToStaticMarkup(React.createElement(ConsoleReturnButton, {
    sessionId: 'member-other',
    navigation,
    state,
    openConsole: () => true,
    t,
  }))
  assert.equal(otherSessionHtml, '', 'button stays hidden on unrelated sessions')

  const matchedHtml = renderToStaticMarkup(React.createElement(ConsoleReturnButton, {
    sessionId: 'member-1',
    navigation,
    state,
    openConsole: () => true,
    t,
  }))
  assert.match(matchedHtml, /data-console-return/)
  assert.ok(matchedHtml.includes(en['console.return']))
  assert.ok(matchedHtml.includes(en['console.returnHint']))

  // Returning when panel selection is rejected keeps navigation memory and selection intact.
  state.setWorkspaceFilter('A')
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamA))
  const rejected = restoreConsoleTarget(navigation.getSnapshot(), {
    state,
    openConsole: () => false,
    clear: navigation.clear,
  })
  assert.equal(rejected, false)
  assert.notEqual(navigation.getSnapshot(), undefined)
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamA))

  // Returning when panel selection succeeds restores the exact team (clearing a conflicting filter) and clears memory.
  const openedPanels = []
  const accepted = restoreConsoleTarget(navigation.getSnapshot(), {
    state,
    openConsole: (panelId) => { openedPanels.push(panelId); return true },
    clear: navigation.clear,
  })
  assert.equal(accepted, true)
  assert.deepEqual(openedPanels, [CONSOLE_PANEL_ID])
  assert.equal(state.getSnapshot().workspaceFilter, null)
  assert.equal(state.getSnapshot().selectedKey, teamRecordKey(teamB))
  assert.equal(navigation.getSnapshot(), undefined)

  // Failed or cancelled member navigation from console clears the remembered target
  // without clobbering a newer target if another click superseded it.
  const targetFail = { panelId: CONSOLE_PANEL_ID, teamKey: teamRecordKey(teamA), memberSessionId: 'member-fail' }
  assert.equal(await openMemberFromConsole(navigation, targetFail, async () => 'failed'), 'failed')
  assert.equal(navigation.getSnapshot(), undefined)

  const targetCancel = { panelId: CONSOLE_PANEL_ID, teamKey: teamRecordKey(teamA), memberSessionId: 'member-cancel' }
  assert.equal(await openMemberFromConsole(navigation, targetCancel, async () => 'cancelled'), 'cancelled')
  assert.equal(navigation.getSnapshot(), undefined)

  const targetOk = { panelId: CONSOLE_PANEL_ID, teamKey: teamRecordKey(teamB), memberSessionId: 'member-ok' }
  assert.equal(await openMemberFromConsole(navigation, targetOk, async () => 'subagent'), 'subagent')
  assert.equal(navigation.getSnapshot(), targetOk)
})

test('built-in team templates prefill goals, roles, tasks and an approval-gated draft message', () => {
  assert.deepEqual(TEAM_TEMPLATES.map(spec => spec.id), ['research', 'code', 'qa'])
  for (const spec of TEAM_TEMPLATES) {
    const draft = templateDraft(spec.id, t)
    assert.ok(draft.goal.trim().length > 0, spec.id + ' needs a goal')
    assert.equal(draft.agents.length, spec.agents.length)
    assert.ok(draft.agents.length >= 3, spec.id + ' should suggest a crew of at least 3')
    for (const agent of draft.agents) {
      assert.ok(agent.role.trim().length > 0, spec.id + ' role is editable text')
      assert.ok(agent.task.trim().length > 0, spec.id + ' task is editable text')
    }
    const text = buildTemplateComposerText(draft, t)
    assert.ok(text.startsWith('/agent-teams '), 'must enter through the existing slash command')
    assert.ok(text.includes(draft.goal))
    assert.ok(text.includes(en['template.composer.roster'].replace('{count}', String(draft.agents.length))))
    draft.agents.forEach((agent, index) => {
      assert.ok(text.includes((index + 1) + '. ' + agent.role + ' — ' + agent.task))
    })
    assert.ok(text.includes(en['template.composer.guardrail']))
    assert.ok(text.includes('approval-required staged plan'), 'the draft must request the staged plan approval flow')
    assert.ok(text.includes('Do not approve, spawn, or start anything before I confirm.'))
    assert.doesNotMatch(text, /agent_teams_(?:create|approve|spawn)/, 'client draft text never invokes backend tools')
  }
  const research = templateDraft('research', t)
  const code = templateDraft('code', t)
  const qa = templateDraft('qa', t)
  assert.notEqual(research.goal, code.goal)
  assert.ok(code.agents.some(agent => /reviewer/i.test(agent.role)), 'code crew separates build from review')
  assert.ok(code.agents.some(agent => /verification/i.test(agent.role)))
  assert.ok(qa.agents.some(agent => /test/i.test(agent.role + agent.task)))
  assert.ok(qa.agents.some(agent => /defect|regression/i.test(agent.task)))
  assert.notEqual(en['template.research.title'], en['template.code.title'])
  assert.notEqual(en['template.code.title'], en['template.qa.title'])
})

test('template drafts stay editable before insertion and validate its required fields', () => {
  const base = templateDraft('code', t)
  const originalGoal = base.goal
  const originalRole = base.agents[0].role
  const edited = updateDraftGoal(base, 'Ship the billing fix')
  assert.equal(base.goal, originalGoal, 'draft updates must be immutable')
  assert.equal(edited.goal, 'Ship the billing fix')
  const roleEdited = updateDraftAgent(edited, 0, { role: 'Coordinator' })
  assert.equal(base.agents[0].role, originalRole)
  assert.equal(roleEdited.agents[0].role, 'Coordinator')
  const taskEdited = updateDraftAgent(roleEdited, 0, { task: 'Split work and unblock others' })
  assert.equal(taskEdited.agents[0].role, 'Coordinator')
  assert.equal(taskEdited.agents[0].task, 'Split work and unblock others')
  assert.equal(updateDraftAgent(taskEdited, 99, { role: 'x' }), taskEdited)
  const added = addDraftAgent(taskEdited, 'Security reviewer', 'Review the threat model')
  assert.equal(added.agents.length, base.agents.length + 1)
  assert.equal(added.agents.at(-1).role, 'Security reviewer')
  const removed = removeDraftAgent(added, added.agents.length - 1)
  assert.deepEqual(removed.agents, taskEdited.agents)
  assert.equal(removeDraftAgent(taskEdited, 0).agents.length, taskEdited.agents.length - 1)
  let capped = taskEdited
  for (let i = 0; i < MAX_TEMPLATE_AGENTS + 2; i += 1) capped = addDraftAgent(capped, 'Role ' + i, 'Task ' + i)
  assert.equal(capped.agents.length, MAX_TEMPLATE_AGENTS)
  assert.equal(addDraftAgent(capped, 'Extra', 'Task'), capped)
  let single = removed
  while (single.agents.length > 1) single = removeDraftAgent(single, single.agents.length - 1)
  assert.equal(removeDraftAgent(single, 0).agents.length, 1, 'a draft keeps at least one agent')
  assert.equal(isValidTemplateDraft(taskEdited), true)
  assert.equal(isValidTemplateDraft(updateDraftGoal(taskEdited, '   ')), false)
  assert.equal(isValidTemplateDraft(updateDraftAgent(taskEdited, 0, { role: ' ' })), false)
  assert.equal(isValidTemplateDraft(updateDraftAgent(taskEdited, 0, { task: '' })), false)
  assert.equal(isValidTemplateDraft(addDraftAgent(taskEdited, '', '')), false, 'a new blank role blocks insertion')
  const text = buildTemplateComposerText(taskEdited, t)
  assert.ok(text.startsWith('/agent-teams Ship the billing fix'))
  assert.ok(text.includes('1. Coordinator — Split work and unblock others'))
})

test('template picker exposes three selectable templates and inline editable goal, roles and tasks', () => {
  const research = templateDraft('research', t)
  const html = renderToStaticMarkup(React.createElement(TeamTemplateForm, {
    t, selectedId: 'research', draft: research, onSelect() {}, onChange() {},
  }))
  for (const id of ['research', 'code', 'qa']) {
    assert.match(html, new RegExp('data-template-card="' + id + '"'))
  }
  assert.equal((html.match(/role="radio"/g) ?? []).length, TEAM_TEMPLATES.length)
  assert.match(html, /aria-checked="true"[^>]*data-template-card="research"/)
  assert.match(html, /role="radiogroup"/)
  assert.match(html, /data-template-card="research"[^>]*data-modal-autofocus/)
  assert.equal((html.match(/data-template-agent="\d+"/g) ?? []).length, research.agents.length)
  assert.ok(html.includes(en['template.planOnly']))
  assert.ok(html.includes(en['template.dialogTitle']))
  assert.ok(html.includes(en['template.agentCount'].replace('{count}', '3')))
  assert.ok(html.includes(en['template.rosterLabel'].replace('{count}', String(research.agents.length))))
  assert.ok(html.includes(en['template.editHint']))
  assert.ok(html.includes(en['template.replaceHint']))
  assert.ok(html.includes(en['template.maxAgentsHint'].replace('{max}', String(MAX_TEMPLATE_AGENTS))))
  assert.match(html, /<textarea[^>]*data-template-goal[^>]*>/)
  assert.ok(html.includes(research.goal), 'goal textarea carries the editable goal')
  for (const agent of research.agents) {
    assert.match(html, /<input[^>]*data-template-role/)
    assert.ok(html.includes('value="' + agent.role + '"'))
    assert.ok(html.includes(agent.task), 'task textarea carries the editable task')
  }
  assert.match(html, /data-template-remove="true"/)
  assert.match(html, /data-template-add="true"/)

  const single = renderToStaticMarkup(React.createElement(TeamTemplateForm, {
    t, selectedId: 'qa', draft: { goal: 'Check', agents: [{ role: 'Tester', task: 'Run checks' }] }, onSelect() {}, onChange() {},
  }))
  assert.match(single, /aria-checked="true"[^>]*data-template-card="qa"/)
  assert.ok(single.includes('Suggested roles (1 agent)'))
  assert.ok(!single.includes('(1 agents)'))
  const singleText = buildTemplateComposerText({ goal: 'Check', agents: [{ role: 'Tester', task: 'Run checks' }] }, t)
  assert.ok(singleText.includes('Suggested roster (1 agent):'))
  assert.ok(!singleText.includes('(1 agents)'))
  assert.ok(singleText.includes('1. Tester — Run checks'))
  assert.match(single, /data-template-remove="true"[^>]*disabled=""/, 'last remaining role cannot be removed')
  const cappedDraft = { goal: 'Check', agents: cappedAgents() }
  const cappedHtml = renderToStaticMarkup(React.createElement(TeamTemplateForm, {
    t, selectedId: 'qa', draft: cappedDraft, onSelect() {}, onChange() {},
  }))
  assert.match(cappedHtml, /data-template-add="true"[^>]*disabled=""/, 'add role stops at the picker limit')
})

function cappedAgents() {
  return Array.from({ length: MAX_TEMPLATE_AGENTS }, (_, index) => ({ role: 'Role ' + index, task: 'Task ' + index }))
}

test('template dialog is an editable draft with explicit cancel and insert actions, not auto-approval', () => {
  const html = renderToStaticMarkup(React.createElement(TeamTemplateDialog, {
    open: true, onClose() {}, onInsert() { return true }, t,
  }))
  assert.match(html, /data-test-modal="true"/)
  assert.match(html, /role="dialog"/)
  assert.match(html, /class="[^"]*porcelainScope[^"]*"/)
  assert.ok(html.includes(en['template.dialogTitle']))
  assert.ok(html.includes(en['template.dialogDescription']))
  assert.ok(html.includes(en['template.planOnly']))
  assert.match(html, /data-team-template-insert/)
  assert.ok(html.includes(en['template.insert']))
  assert.match(html, /data-team-template-cancel/)
  assert.ok(html.includes(en['template.cancel']))
  assert.doesNotMatch(html, /data-template-notice/)
  assert.match(html, /data-template-goal/)
  assert.ok(html.includes(en['template.research.goal']))
  const closed = renderToStaticMarkup(React.createElement(TeamTemplateDialog, {
    open: false, onClose() {}, onInsert() { return true }, t,
  }))
  assert.equal(closed, '', 'closed dialog renders nothing')

  const toggle = renderToStaticMarkup(React.createElement(AgentTeamsTemplateButton, { t }))
  assert.match(toggle, /data-agent-teams-template-toggle/)
  assert.match(toggle, /aria-haspopup="dialog"/)
  assert.match(toggle, /aria-expanded="false"/)
  assert.ok(toggle.includes(en['template.buttonLabel']))
  assert.ok(toggle.includes(en['template.buttonTitle']))
})

test('console without a team offers template drafting in its header and ready-empty state', () => {
  const state = createTeamConsoleState({ storage: null, now: () => 1 })
  state.status('ready')
  const html = renderToStaticMarkup(React.createElement(TeamConsole, {
    state,
    openMember() {},
    navigation: createConsoleReturnTarget(),
    showConversation: () => true,
    usePanelInfo: select => select({ activePanelId: CONSOLE_PANEL_ID }),
    t,
  }))
  assert.match(html, /data-console-empty/)
  assert.match(html, /data-console-template-open/)
  assert.match(html, /class="headActions"/)
  assert.match(html, /class="templateButton"/)
  assert.ok(html.includes(en['console.emptyTitle']))
  assert.equal(html.split(en['template.cta']).length - 1, 2, 'header launcher and empty-state action both open the picker')
  assert.doesNotMatch(html, /data-console-detail/, 'no team is required to draft a template')
  assert.doesNotMatch(html, /data-test-modal/, 'the picker stays closed until the user opens it')
})

test('composer fill replaces text in the existing editor without sending it and prefers the captured composer card', () => {
  function textarea(value) {
    return {
      tagName: 'TEXTAREA', value, focused: 0, events: [], selection: null,
      focus() { this.focused += 1 },
      dispatchEvent(event) { this.events.push(event); return true },
      setSelectionRange(start, end) { this.selection = [start, end] },
      querySelector() { return null },
    }
  }
  const editor = textarea('old draft')
  let docLookups = 0
  const doc = { querySelector() { docLookups += 1; return editor } }
  assert.equal(fillAgentTeamsComposer('first draft', { querySelector() { return editor } }, { document: doc }), true)
  assert.equal(docLookups, 0, 'the captured composer card wins over a document-wide lookup')
  assert.equal(editor.value, 'first draft')
  assert.equal(editor.focused, 1)
  assert.equal(editor.events.length, 1)
  assert.equal(editor.events[0].type, 'input')
  assert.equal(editor.events[0].bubbles, true)
  assert.deepEqual(editor.selection, ['first draft'.length, 'first draft'.length])
  editor.value = 'user can keep editing'
  assert.equal(editor.value, 'user can keep editing')
  assert.equal(fillAgentTeamsComposer('fallback draft', null, { document: doc }), true)
  assert.equal(docLookups, 1)
  assert.equal(editor.value, 'fallback draft')
  assert.equal(fillAgentTeamsComposer('missing', null, { document: { querySelector() { return null } } }), false)
  assert.equal(fillAgentTeamsComposer('missing', null, {}), false, 'no editor in a non-DOM runtime')
})

test('rich composer fill never reports unverified DOM success or uses execCommand/textContent fallbacks', () => {
  function richEnv() {
    const editor = {
      tagName: 'DIV', innerText: 'old rich draft', focused: 0, events: [],
      focus() { this.focused += 1 },
      dispatchEvent(event) { this.events.push(event); return true },
    }
    const forbidden = []
    const doc = {
      querySelector() { return editor },
      getSelection() { forbidden.push('selection'); return { removeAllRanges() {}, addRange() {} } },
      createRange() { forbidden.push('range'); return { selectNodeContents() {} } },
      execCommand(command) { forbidden.push(command); editor.innerText = 'forged'; return true },
    }
    return { editor, doc, forbidden }
  }
  const absent = richEnv()
  assert.equal(fillAgentTeamsComposer('rich template draft', null, { document: absent.doc }), false)
  assert.equal(absent.editor.innerText, 'old rich draft')
  assert.deepEqual(absent.forbidden, [], 'no native selection, execCommand or direct DOM overwrite is attempted')
  assert.equal(absent.editor.focused, 0)

  const thrown = richEnv()
  assert.equal(fillAgentTeamsComposer('rich template draft', null, { document: thrown.doc, inputActions: { setDraft() { throw new Error('host rejected') } } }), false)
  assert.equal(thrown.editor.innerText, 'old rich draft')

  const ignored = richEnv()
  const calls = []
  assert.equal(fillAgentTeamsComposer('rich template draft', null, { document: ignored.doc, inputActions: { setDraft(text) { calls.push(text); return true } } }), false, 'a true return without an observable replacement is not success')
  assert.deepEqual(calls, ['rich template draft'])
  assert.equal(ignored.editor.innerText, 'old rich draft')

  const partial = richEnv()
  partial.editor.innerText = 'rich template'
  assert.equal(fillAgentTeamsComposer('rich template draft', null, { document: partial.doc, inputActions: { setDraft() { return true } } }), false)
})

test('rich composer fill uses the official setDraft writer and requires the intended editable text', () => {
  function hostEditor() {
    const editor = {
      tagName: 'DIV', innerText: 'old draft that must be replaced', focused: 0,
      focus() { this.focused += 1 },
    }
    const calls = []
    const actions = {
      replaced: 0,
      setDraft(text) {
        calls.push({ self: this === actions, text })
        this.replaced += 1
        this.editor.innerText = text
      },
    }
    actions.editor = editor
    return { editor, actions, calls }
  }
  const host = hostEditor()
  const draft = ['/agent-teams Improve release checks', '', '1. Reviewer — Independently verify the draft', '', 'Do not send automatically.'].join('\n')
  assert.equal(fillAgentTeamsComposer(draft, null, { document: { querySelector() { return host.editor } }, inputActions: host.actions }), true)
  assert.deepEqual(host.calls, [{ self: true, text: draft }], 'the bound host action is called with the complete text')
  assert.equal(host.editor.innerText, draft)
  assert.equal(host.editor.focused, 1)
  assert.equal(host.actions.replaced, 1, 'verification never repeats the write')
  assert.equal(fillAgentTeamsComposer(draft + '\nExtra', null, { document: { querySelector() { return host.editor } }, inputActions: { setDraft() { host.editor.innerText = draft + '\nExtr' } } }), false, 'line count and trailing characters must match')
  host.editor.innerText = draft.replace(/\n/g, '\r\n')
  assert.equal(fillAgentTeamsComposer(draft, null, { document: { querySelector() { return host.editor } }, inputActions: { setDraft() {} } }), true, 'only CRLF representation is normalized')
  host.editor.innerText = ''
  assert.equal(fillAgentTeamsComposer(draft, null, { document: { querySelector() { return host.editor } }, inputActions: { setDraft() { host.editor.innerText = '' } } }), false, 'an empty editor is never accepted as the intended draft')
})

test('rich composer verification reads real Lexical paragraph DOM rather than Chromium innerText spacing artifacts', () => {
  function visibleProjection(text) {
    // Chromium adds extra visual newlines around managed empty paragraphs; keep that artifact in the double.
    return text.length === 0 ? '' : text.replace(/\n/g, '\n\n\n\n\n')
  }
  function paragraph(line) {
    return {
      nodeType: 1, tagName: 'P', textContent: line,
      querySelector(selector) {
        // A real querySelector matches any selector in the comma list; empty paragraphs carry the managed br marker.
        if (line === '') return selector.includes('br[data-lexical-managed-linebreak]') ? {} : null
        return selector.includes('[data-lexical-text]') ? {} : null
      },
    }
  }
  function lexicalEditor(initial) {
    const editor = {
      tagName: 'DIV', innerText: visibleProjection(initial), focused: 0,
      get children() { return this.nodes },
      focus() { this.focused += 1 },
    }
    editor.nodes = initial === '' ? [] : initial.split('\n').map(paragraph)
    return editor
  }
  const draft = ['/agent-teams Improve release checks', '', '1. Reviewer — Independently verify the draft', '', 'Do not send automatically.'].join('\n')
  // Actual observed native shape from packaged Desktop: 13 managed paragraphs, visual innerText longer than the draft.
  const editor = lexicalEditor('An existing user prompt.\n\nKeep this separate paragraph.')
  assert.notEqual(editor.innerText, draft, 'the visual innerText projection is not the intended draft')
  const writes = []
  const doc = { querySelector() { return editor } }
  assert.equal(fillAgentTeamsComposer(draft, null, {
    document: doc,
    inputActions: { setDraft(text) { writes.push(text); editor.nodes = text.split('\n').map(paragraph); editor.innerText = visibleProjection(text) } },
  }), true)
  assert.deepEqual(writes, [draft])
  assert.equal(editor.nodes.map(node => node.textContent).join('\n'), draft)
  assert.equal(editor.focused, 1)

  // Already-equal managed paragraphs are observable success even when the host writer no-ops (it compares clipboard projection).
  let noopWrites = 0
  assert.equal(fillAgentTeamsComposer(draft, null, { document: doc, inputActions: { setDraft() { noopWrites += 1 } } }), true)
  assert.equal(noopWrites, 1)
  assert.notEqual(editor.innerText, draft)

  // A writer returning without updating managed paragraphs cannot be masked by forged innerText or textContent.
  editor.innerText = draft
  editor.textContent = draft
  assert.equal(fillAgentTeamsComposer('A different draft', null, { document: doc, inputActions: { setDraft() {} } }), false)

  // Truncation, extra blank lines or content outside managed paragraphs never verify.
  editor.innerText = visibleProjection(draft)
  editor.nodes = draft.split('\n').slice(0, -1).map(paragraph)
  assert.equal(fillAgentTeamsComposer(draft, null, { document: doc, inputActions: { setDraft() {} } }), false)
  editor.nodes = draft.split('\n').map(paragraph)
  editor.nodes[1].textContent = '   '
  assert.equal(fillAgentTeamsComposer(draft, null, { document: doc, inputActions: { setDraft() {} } }), false)
  editor.nodes = [...draft.split('\n').map(paragraph), { nodeType: 3, textContent: 'hidden tail' }]
  assert.equal(fillAgentTeamsComposer(draft, null, { document: doc, inputActions: { setDraft() {} } }), false)
  editor.nodes = draft.split('\n').map(paragraph)
  editor.nodes[0].querySelector = () => null
  editor.innerText = 'A different draft'
  assert.equal(fillAgentTeamsComposer('A different draft', null, { document: doc, inputActions: { setDraft() {} } }), true, 'unmanaged DOM still verifies observable text through the normal innerText path')
  editor.innerText = 'stale unmanaged draft'
  assert.equal(fillAgentTeamsComposer('A different draft', null, { document: doc, inputActions: { setDraft() {} } }), false, 'unmanaged DOM never gets a success shortcut from stale paragraphs')
})

test('toolbar writer registration bridges only its own live editor and is removed on unmount', () => {
  const editor = { tagName: 'DIV', innerText: 'before', focus() {} }
  const other = { tagName: 'DIV', innerText: 'other session', focus() {} }
  const calls = []
  const dispose = registerComposerDraftWriter({ setDraft(text) { calls.push(text); editor.innerText = text } }, () => editor)
  const doc = { querySelector() { return editor } }
  assert.equal(fillAgentTeamsComposer('one verified draft', null, { document: doc }), true)
  assert.deepEqual(calls, ['one verified draft'])
  // An unbound editor is never written through a registered writer for a different DOM node.
  assert.equal(fillAgentTeamsComposer('wrong target', null, { document: { querySelector() { return other } } }), false)
  assert.equal(other.innerText, 'other session')
  assert.equal(fillAgentTeamsComposer('with explicit seam', null, { document: doc, inputActions: { setDraft(text) { editor.innerText = text } } }), true)
  dispose()
  assert.equal(fillAgentTeamsComposer('after unmount', null, { document: doc }), false, 'unmounted slots leave no writer behind')
  assert.equal(calls.length, 1)
})

test('scheduled composer fill retries across frames after returning to the conversation and stops when done', () => {
  function textarea(value) {
    return {
      tagName: 'TEXTAREA', value, events: [], focused: 0,
      focus() { this.focused += 1 },
      dispatchEvent(event) { this.events.push(event); return true },
      setSelectionRange() {},
    }
  }
  const editor = textarea('')
  let lookups = 0
  const doc = { querySelector() { lookups += 1; return lookups < 3 ? null : editor } }
  const frames = []
  const cancelled = []
  const cancel = scheduleComposerFill('scheduled draft', null, {
    document: doc,
    requestFrame(callback) { frames.push(callback); return frames.length },
    cancelFrame(handle) { cancelled.push(handle) },
    attempts: 5,
  })
  assert.equal(frames.length, 1)
  assert.equal(editor.value, '')
  frames.shift()()
  assert.equal(frames.length, 1)
  frames.shift()()
  assert.equal(editor.value, 'scheduled draft')
  assert.equal(frames.length, 0)
  assert.equal(lookups, 3)
  cancel()
  assert.deepEqual(cancelled, [], 'a finished fill has no frame left to cancel')

  let pendingLookups = 0
  const pending = []
  const cancelledPending = []
  const cancelPending = scheduleComposerFill('never', null, {
    document: { querySelector() { pendingLookups += 1; return null } },
    requestFrame(callback) { pending.push(callback); return 42 },
    cancelFrame(handle) { cancelledPending.push(handle) },
    attempts: 3,
  })
  assert.equal(pending.length, 1)
  cancelPending()
  assert.deepEqual(cancelledPending, [42])
  pending.shift()()
  assert.equal(pendingLookups, 1, 'cancelled attempts do not touch the composer')

  let attempts = 0
  const retries = []
  scheduleComposerFill('exhausted', null, {
    document: { querySelector() { attempts += 1; return null } },
    requestFrame(callback) { retries.push(callback); return retries.length },
    attempts: 2,
  })
  assert.equal(retries.length, 1)
  retries.shift()()
  assert.equal(retries.length, 0, 'retry budget is bounded')
  assert.equal(attempts, 2)

  const syncEditor = textarea('')
  const cancelSync = scheduleComposerFill('sync draft', null, { document: { querySelector() { return syncEditor } } })
  assert.equal(syncEditor.value, 'sync draft', 'hosts without requestAnimationFrame still fill once')
  cancelSync()
})

test('scheduled composer fill reports verified success, bounded failure and cancellation truthfully', () => {
  const editor = { tagName: 'TEXTAREA', value: 'old', events: [], focus() {}, dispatchEvent() { return true }, setSelectionRange() {} }
  const frames = []
  const outcomes = []
  let mounted = false
  const cancel = scheduleComposerFill('confirmed async draft', null, {
    document: { querySelector() { return mounted ? editor : null } }, requestFrame(callback) { frames.push(callback); return frames.length }, cancelFrame() {}, attempts: 4,
    onResult(filled) { outcomes.push(filled) },
  })
  assert.deepEqual(outcomes, [], 'nothing is claimed while the composer is absent')
  assert.equal(editor.value, 'old')
  mounted = true
  frames.shift()()
  assert.equal(editor.value, 'confirmed async draft')
  assert.deepEqual(outcomes, [true])
  cancel()
  assert.deepEqual(outcomes, [true], 'a completed fill cannot report again')

  let attempts = 0
  const timeoutFrames = []
  const timeoutOutcomes = []
  scheduleComposerFill('never mounted', null, {
    document: { querySelector() { attempts += 1; return null } }, requestFrame(callback) { timeoutFrames.push(callback); return timeoutFrames.length }, cancelFrame() {}, attempts: 2,
    onResult(filled) { timeoutOutcomes.push(filled) },
  })
  assert.deepEqual(timeoutOutcomes, [])
  timeoutFrames.shift()()
  assert.deepEqual(timeoutOutcomes, [false], 'exhaustion must tell the dialog the draft was not confirmed')
  assert.equal(attempts, 2)

  const cancelledOutcomes = []
  const cancelledFrames = []
  const stop = scheduleComposerFill('cancelled', null, {
    document: { querySelector() { return null } }, requestFrame(callback) { cancelledFrames.push(callback); return 77 }, cancelFrame() {}, attempts: 3,
    onResult(filled) { cancelledOutcomes.push(filled) },
  })
  stop()
  cancelledFrames.shift()()
  assert.deepEqual(cancelledOutcomes, [], 'cancellation settles the caller without a successful outcome')

  const rich = { tagName: 'DIV', innerText: 'old rich', focus() {} }
  const syncOutcomes = []
  const syncDispose = registerComposerDraftWriter({ setDraft(text) { rich.innerText = text } }, () => rich)
  const silent = { tagName: 'DIV', innerText: 'old rich', focus() {} }
  scheduleComposerFill('unverified sync attempt', null, { document: { querySelector() { return silent } }, onResult(filled) { syncOutcomes.push(filled) } })
  assert.deepEqual(syncOutcomes, [false], 'no animation frame host reports verification failure, not false success')
  syncDispose()
})
