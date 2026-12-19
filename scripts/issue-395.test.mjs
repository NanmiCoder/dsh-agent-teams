import test from 'node:test'
import assert from 'node:assert/strict'
import { resolvePluginUrl } from '../lib/client/plugin-url.js'

// #395: under a reverse-proxy subpath mount the DSH document base carries the
// mount prefix (https://example.com/proxy/3080/). Origin-rooted /plugins/...
// browser URLs must be resolved beneath that base instead of the site origin,
// where the host route 404s. The host router itself still matches the stripped,
// origin-rooted path, so server-side route registration is unchanged.

test('#395: plugin API and asset routes keep the subpath mount prefix', () => {
  const subpathBase = 'https://example.com/proxy/3080/'

  assert.equal(
    resolvePluginUrl('/plugins/dsh-agent-teams/state?summary=1', subpathBase),
    'https://example.com/proxy/3080/plugins/dsh-agent-teams/state?summary=1',
  )
  assert.equal(
    resolvePluginUrl('/plugins/dsh-agent-teams/assets/', subpathBase),
    'https://example.com/proxy/3080/plugins/dsh-agent-teams/assets/',
  )
  assert.equal(
    resolvePluginUrl('/plugins/dsh-agent-teams/halt', subpathBase),
    'https://example.com/proxy/3080/plugins/dsh-agent-teams/halt',
  )
})

test('#395: root mount and non-DOM fallback preserve prior behavior', () => {
  assert.equal(
    resolvePluginUrl('/plugins/dsh-agent-teams/state', 'https://host/'),
    'https://host/plugins/dsh-agent-teams/state',
  )
  // No document/base (for example imported in Node): return the original path
  // and never touch document.baseURI, so non-browser imports stay side-effect free.
  assert.equal(
    resolvePluginUrl('/plugins/dsh-agent-teams/state'),
    '/plugins/dsh-agent-teams/state',
  )
})
