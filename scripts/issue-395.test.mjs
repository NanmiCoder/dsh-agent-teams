import assert from 'node:assert/strict'
import test from 'node:test'

test('#395: plugin routes and assets resolve under a sub-path document base', async () => {
  const original = globalThis.document
  globalThis.document = { baseURI: 'https://example.com/proxy/3080/' }
  try {
    const { pluginUrl } = await import('../lib/client/plugin-url.js')
    assert.equal(
      pluginUrl('/plugins/dsh-agent-teams/state'),
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/state',
    )
    assert.equal(
      pluginUrl('/plugins/dsh-agent-teams/state?session=captain&summary=1'),
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/state?session=captain&summary=1',
    )
    // Module constants are evaluated against the document base at load time.
    const activity = await import('../lib/client/activity-monitor.js')
    assert.equal(
      activity.ACTIVITY_STATE_URL,
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/state',
    )
    assert.equal(
      activity.ACTIVITY_HALT_URL,
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/halt',
    )
    const artwork = await import('../lib/client/artwork.js')
    assert.equal(
      artwork.ART_BASE,
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/assets/',
    )
    assert.equal(
      artwork.LEAD_ART,
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/assets/team-lead-v2.png',
    )
    const consoleState = await import('../lib/client/team-console-state.js')
    assert.equal(
      consoleState.CONSOLE_LIVE_URL,
      'https://example.com/proxy/3080/plugins/dsh-agent-teams/state?summary=1',
    )
  } finally {
    if (original === undefined) delete globalThis.document
    else globalThis.document = original
  }
})

test('#395: without a document base the root-relative path is unchanged', async () => {
  const original = globalThis.document
  delete globalThis.document
  try {
    const { pluginUrl } = await import('../lib/client/plugin-url.js?probe=node')
    assert.equal(pluginUrl('/plugins/dsh-agent-teams/state'), '/plugins/dsh-agent-teams/state')
  } finally {
    if (original !== undefined) globalThis.document = original
  }
})
