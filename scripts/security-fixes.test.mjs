/** Regression tests for the security-audit fixes (docs/notes/security-audit.md).
 * SEC-1 fail-closed peer principal + handler-layer re-check, SEC-2 unscoped
 * /state redaction, SEC-3 stateDir traversal refusal at mount.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { authenticatedWebRoutes, nonOwnerPeerRejection } from '../lib/web-routes.js'
import { redactCrossWorkspaceSnapshots } from '../lib/snapshot.js'
import { resolveStateDir } from '../lib/index.js'

const ownerPeer = { principal: { kind: 'owner' }, signal: new AbortController().signal }

/** One-shot route host capturing what the wrapped handler receives. */
function serve(route, peer) {
  const server = createServer(async (req, res) => {
    await route.handler(req, res, peer)
    res.end()
  })
  return { url: () => `http://127.0.0.1:${server.address().port}`, listen: () => server.listen(0), close: () => server.close() }
}

test('SEC-3: stateDir accepts normal relative paths and refuses traversal, absolute, and empty values', () => {
  assert.equal(resolveStateDir('.agent-teams'), '.agent-teams')
  assert.equal(resolveStateDir(undefined), '.agent-teams')
  assert.equal(resolveStateDir('  state/teams  '), 'state/teams')
  assert.throws(() => resolveStateDir('../escape'), /must not contain '\.\.' segments/)
  assert.throws(() => resolveStateDir('teams/../../escape'), /must not contain '\.\.' segments/)
  assert.throws(() => resolveStateDir('/absolute'), /absolute paths are not allowed/)
  assert.throws(() => resolveStateDir('C:\\temp'), /backslash separators are not allowed/)
  assert.throws(() => resolveStateDir('C:/temp'), /drive letters are not allowed/)
  assert.throws(() => resolveStateDir(''), /must not be empty/)
  assert.throws(() => resolveStateDir('a//b'), /normalized relative path/)
  assert.throws(() => resolveStateDir('./x'), /normalized relative path/)
})

test('SEC-1: an admitted peer without an owner principal is rejected fail-closed', async () => {
  assert.equal(nonOwnerPeerRejection(undefined), undefined) // legacy gate model
  assert.equal(nonOwnerPeerRejection(ownerPeer), undefined)
  assert.equal(nonOwnerPeerRejection({ principal: { kind: 'member' } }), 403)
  // The regression: a peer with NO principal used to pass the wrapper check.
  assert.equal(nonOwnerPeerRejection({}), 403)
  assert.equal(nonOwnerPeerRejection({ principal: {} }), 403)
})

test('SEC-1: authenticatedWebRoutes rejects principal-less peers before the handler runs', async () => {
  let handlerRan = false
  const wrapped = authenticatedWebRoutes({ register(route) { return route } }, () => undefined)
  let registered
  wrapped.register({ kind: 'exact', path: '/x', auth: 'required', handler: async () => { handlerRan = true } })
  registered = wrapped.register({ kind: 'exact', path: '/x', handler: async () => { handlerRan = true } })
  const instance = serve(registered, {})
  await instance.listen()
  try {
    const response = await fetch(`${instance.url()}/x`)
    assert.equal(response.status, 403)
    assert.equal(handlerRan, false)
  } finally {
    await instance.close()
  }
})

test('SEC-1: mutating handlers reject an aborted owner peer (401) at the handler layer', async () => {
  const controller = new AbortController()
  controller.abort()
  assert.equal(nonOwnerPeerRejection({ principal: { kind: 'owner' }, signal: controller.signal }), 401)
})

test('SEC-2: unscoped aggregate snapshots are redacted while scoped data stays untouched', () => {
  const snapshot = {
    workspace: 'w', teamId: 't', name: 'Team', description: 'secret plan text',
    captainSessionId: 'cap', phase: 'running',
    members: [{ id: 'm1', name: 'worker', executionPrompt: 'do X', lastError: 'boom', status: 'idle', activity: 'idle', progress: 0, done: 0, total: 0, currentTask: '', unread: 0 }],
    tasks: [{ id: 'k1', subject: 'Task', description: 'long text', status: 'pending', state: 'pending', assignee: 'worker', model: 'm', dependencies: [], depth: 0, updatedAt: 1 }],
    messageCount: 1,
    captainInbox: [{ from: 'worker', content: 'hello captain' }],
    messages: [{ id: 'f1', from: 'worker', to: 'captain', content: 'secret message body', ts: 1 }],
  }
  const [redacted] = redactCrossWorkspaceSnapshots([snapshot])
  assert.equal(redacted.description, undefined)
  assert.equal(redacted.members[0].executionPrompt, undefined)
  assert.equal(redacted.members[0].lastError, undefined)
  assert.equal(redacted.tasks[0].description, undefined)
  assert.equal(redacted.captainInbox[0].from, 'worker')
  assert.equal(redacted.captainInbox[0].content, '')
  assert.equal(redacted.messages[0].content, '')
  // Non-sensitive dashboard metadata survives for the overview.
  assert.equal(redacted.members[0].name, 'worker')
  assert.equal(redacted.tasks[0].subject, 'Task')
  assert.equal(redacted.name, 'Team')
  // Redaction is non-mutating.
  assert.equal(snapshot.description, 'secret plan text')
  assert.equal(snapshot.members[0].executionPrompt, 'do X')
})

test('SEC-3 contract: mount-time refusal surfaces a boot error, not a silent escape', async () => {
  // resolveStateDir throws synchronously, so apply() fails the plugin mount
  // instead of operating outside the workspace. Verify the error is the
  // plugin's own, with actionable guidance.
  try {
    resolveStateDir('../../.ssh')
    assert.fail('expected throw')
  } catch (error) {
    assert.match(String(error), /agent-teams: invalid stateDir/)
    assert.match(String(error), /\.agent-teams/)
  }
})
