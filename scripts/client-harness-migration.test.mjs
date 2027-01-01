import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { currentSessionId, openAgentTeamMember } from '../lib/client/session-navigation.js'
import { toolResultFailed, teamCardsForTurn } from '../lib/client/agent-teams-card-definition.js'

// In isolated clients the factory's document is not the renderer's document.
// Load the shipped bundle so a regression in the CSS build also fails this test.
function loadClient(modules) {
  let entry
  const tags = new Set()
  const slots = []
  const panels = []
  const sources = []
  const disposers = []
  const noop = () => {}
  const document = {
    createElement: () => ({ dataset: {}, remove() { tags.delete(this) } }),
    head: { appendChild: tag => tags.add(tag) },
  }
  const window = { document, __ModuleLoader__: { load(row) { entry = row } } }
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(bundle, /dsh-css:(?:\/|[A-Za-z]:)/, 'CSS virtual IDs must be package-relative')
  runInNewContext(bundle, { window, document })
  const require = createRequire(import.meta.url)
  const client = entry.factory(id => id === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(id))
  assert.equal(tags.size, 0, 'factory must not inject styles into its own realm')
  const ctx = {
    get: key => key === 'modules' ? modules : undefined,
    effect: setup => disposers.push(setup()),
    locale: { register: () => noop, bind: () => key => key, getSnapshot: () => ({ active: 'vi' }), subscribe: () => noop },
    sessions: { list: { subscribe: () => noop, getSnapshot: () => ({ current: undefined, byId: {}, ids: [] }) } },
    inject: (_, setup) => setup(ctx),
    sidebarRight: {},
    sidebarRightTabs: { register: () => noop },
    layout: { selectPanel: id => panels.push(id) },
    slots: {
      inject: (_, setup) => setup(),
      register(spec) { slots.push(spec); return noop },
    },
    uiConversation: { events: { register: noop } },
    sessionPanelActivities: { register(source) { sources.push(source); return noop } },
  }
  client.apply(ctx)
  return { entry, tags, slots, panels, sources, dispose() { for (const dispose of disposers) dispose() } }
}

test('Harness renders every CSS module from metadata without touching the isolated document', () => {
  const { entry, tags, slots, panels, sources, dispose } = loadClient({ activeRecords() {} })
  const sheets = entry.meta().stylesheets
  const files = readdirSync(new URL('../src/client/', import.meta.url)).filter(name => name.endsWith('.module.css'))
  assert.deepEqual(Object.keys(sheets).sort(), files.map(name => 'src/client/' + name).sort())
  assert.match(sheets['src/client/AgentTeamsCard.module.css'].text(), /_chatEntry img\{[^}]*width:20px/)
  assert.equal(tags.size, 0)
  // 0.1.35 restores the discoverable launchers removed in 0.1.34: a global
  // Teams sidebar entry and the composer toggle. Both must stay registered
  // beside the right-sidebar workspace, including for sessions with no team.
  assert.ok(slots.some(slot => slot.name === 'sidebar.panellist' && slot.id === 'agent-teams-console' && slot.order === 20))
  assert.ok(slots.some(slot => slot.name === 'conversation.input.left' && slot.id === 'agent-teams-toggle' && slot.order === 40))
  // The visual team-template picker lives beside the composer toggle and is
  // available without an existing team, just like the console/workspace entries.
  assert.ok(slots.some(slot => slot.name === 'conversation.input.left' && slot.id === 'agent-teams-templates' && slot.order === 41))
  assert.ok(slots.some(slot => slot.id === 'agent-teams-entry'))
  assert.ok(slots.some(slot => slot.id === 'agent-teams-summary'))
  slots.find(slot => slot.name === 'sidebar.right.pane.tab').inject().openConsole()
  assert.deepEqual(panels, ['agent-teams-console'])
  // Inserting a template draft from the console returns to the conversation
  // (layout.selectPanel(null)) so the filled composer is visible and editable.
  const consolePanel = slots.find(slot => slot.name === 'main' && slot.key === 'agent-teams-console')
  assert.equal(typeof consolePanel?.inject().showConversation, 'function')
  assert.equal(consolePanel.inject().showConversation(), true)
  assert.deepEqual(panels, ['agent-teams-console', null])
  assert.deepEqual(sources.map(source => source.id), ['agent-teams'])
  dispose()
})

test('legacy clients install one copy per stylesheet and dispose them with the plugin', () => {
  const { entry, tags, dispose } = loadClient(undefined)
  const sheets = entry.meta().stylesheets
  assert.equal(tags.size, Object.keys(sheets).length)
  for (const tag of tags) assert.equal(tag.textContent, sheets[tag.dataset.pluginCss].text())
  dispose()
  assert.equal(tags.size, 0)
})

test('panel follows mainView ownership including retained subagents outside the list ids', () => {
  assert.equal(currentSessionId({ current: 'old', byId: {} }), 'old')
  assert.equal(currentSessionId({ current: undefined, byId: {} }), undefined)
  const byId = { root: { id: 'root', retainedBy: { background: 1 } }, child: { id: 'child', retainedBy: { mainView: 1 } } }
  assert.equal(currentSessionId({ byId, ids: ['root'] }), 'child')
  assert.equal(currentSessionId({ byId: { root: byId.root } }), undefined)
})

test('new workspace navigation opens an exact durable member address without removed session methods', async () => {
  const targets = []
  assert.equal(await openAgentTeamMember({}, 'captain', 'child', undefined, { openSession: target => targets.push(target) }), 'subagent')
  assert.deepEqual(targets, [{ parentSessionId: 'captain', childSessionId: 'child', mode: 'continuable' }])
  await assert.rejects(openAgentTeamMember({}, 'captain', 'child'), /does not expose session navigation/)
})

test('failed create results never become successful team cards across both message formats', () => {
  assert.equal(toolResultFailed({ content: [{ type: 'text', text: 'rejected' }], isError: true }), true)
  assert.equal(toolResultFailed({ content: [{ type: 'tool-result', isError: true, content: [] }] }), true)
  assert.equal(toolResultFailed({ content: [{ type: 'text', text: 'created' }] }), false)
})

test('legacy sessions keep their old address navigation even when uiWorkspace exists', async () => {
  const calls = []
  await openAgentTeamMember({ open: id => calls.push(id) }, 'parent', 'child', undefined, {
    openSession: () => { throw new Error('old uiWorkspace does not accept a subagent address') },
  })
  assert.deepEqual(calls, ['child'])
})


test('turn tail keeps each team summary on its create turn and supports multiple teams', () => {
  const first = { key: 'a', kind: 'agent-teams', location: { kind: 'step', turn: { turn: 1 } } }
  const second = { key: 'b', kind: 'agent-teams', location: { kind: 'turn', turn: { turn: 1 } } }
  const later = { key: 'c', kind: 'agent-teams', location: { kind: 'step', turn: { turn: 2 } } }
  const prose = { key: 'd', kind: 'assistant-step', location: first.location }
  const unbound = { key: 'e', kind: 'agent-teams', location: { kind: 'session' } }
  const nodes = new Map([first, second, later, prose, unbound].map(node => [node.key, node]))
  assert.deepEqual(teamCardsForTurn(nodes.values(), 1), [first, second])
  assert.deepEqual(teamCardsForTurn(nodes.values(), 2), [later])
  assert.deepEqual(teamCardsForTurn(nodes.values(), 3), [])
})
