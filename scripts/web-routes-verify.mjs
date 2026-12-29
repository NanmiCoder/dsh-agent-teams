#!/usr/bin/env node
/** Exercise raw plugin routes through the real 0.4 host WebServer + Connection stack. */
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
// dsh-host-webserver ships with dsh rather than as a direct dependency; the
// verify harness resolves it through dsh's own dependency graph.
const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const { default: WebServer } = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-host-webserver')).href)
import { apply as installConnection } from '@deepseek-ai/dsh-client-connection'
import { authenticatedWebRoutes, readJsonRequest, RequestBodyError } from '../lib/web-routes.js'

const ctx = new Context()
// 0.4.0-rc.1: browser authentication moved into the host WebServer. Routes
// carry `auth: 'required'` (the default) and the WebServer asks Connection
// (`webserver/authorize` -> ConnectionAuthentication) for a Peer before
// dispatching; the handler receives the admitted Peer as its third argument.
// The plugin's own 401/403/503 JSON path still applies inside the handler for
// peers the WebServer admitted (aborted peer, non-owner principal) and for
// 0.2.x-style gates.
const webServerFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
await webServerFiber.await()
const webServer = ctx.webServer
const base = `http://127.0.0.1:${webServer.port}`

const paths = ['/plugins/dsh-agent-teams/state', '/plugins/dsh-agent-teams/plan']
let gate
let calls = 0
const routePlugin = {
  name: 'agent-teams-auth-test',
  apply(owner) {
    const protectedRoutes = authenticatedWebRoutes(webServer, () => gate)
    for (const path of paths) {
      owner.effect(() => protectedRoutes.register({
        kind: 'exact', path,
        async handler(req, res) {
          if (req.method === 'POST') {
            try {
              await readJsonRequest(req, 64)
            } catch (error) {
              res.writeHead(error instanceof RequestBodyError ? error.status : 500)
              res.end()
              return
            }
          }
          calls += 1
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
        },
      }))
    }
  },
}

// Real Connection plus a test credential provider standing in for the browser
// login flow: the signed-cookie exchange is host-owned in 0.4, so the plugin
// verifies the trust fence and Peer admission instead of cookies.
const connectionFiber = ctx.plugin({
  name: 'test-connection-stack',
  apply(connectionCtx) {
    installConnection(connectionCtx, {})
    connectionCtx.inject(['connection', 'connection:authentication'], (injected) => {
      gate = injected.connection
      injected['connection:authentication'].register({
        // The provider contract returns a provider-owned Peer, or undefined to
        // let the next provider try (which fails closed as 401 here).
        authenticate(request) {
          const principal = request.headers['x-test-principal']
          if (principal === 'owner') return injected.connection.createPeer({ principal: { kind: 'owner' } })
          if (principal === 'member') return injected.connection.createPeer({ principal: { kind: 'member' } })
          return undefined
        },
      })
    })
  },
})
await connectionFiber.await()
ctx.plugin(routePlugin)
await ctx.fiber.await()

try {
  for (const path of paths) {
    const response = await fetch(base + path, { method: path.endsWith('/plan') ? 'POST' : 'GET' })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    await response.arrayBuffer()
  }
  assert.equal(calls, 0, 'unauthenticated requests must not read or mutate team state')

  for (const path of paths) {
    const response = await fetch(base + path, {
      method: path.endsWith('/plan') ? 'POST' : 'GET', headers: { 'x-test-principal': 'owner' },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  }
  assert.equal(calls, 2)

  const unauthenticatedUpload = await fetch(base + paths[1], { method: 'POST', body: 'x'.repeat(65) })
  assert.equal(unauthenticatedUpload.status, 401, 'authentication runs before parsing request bodies')
  await unauthenticatedUpload.arrayBuffer()
  const oversized = await fetch(base + paths[1], {
    method: 'POST', headers: { 'x-test-principal': 'owner' }, body: 'x'.repeat(65),
  })
  assert.equal(oversized.status, 413, 'authorized oversized requests fail before mutating team state')
  await oversized.arrayBuffer()
  assert.equal(calls, 2)

  // A WebServer-admitted Peer whose principal is not the owner is rejected by
  // the plugin itself with its JSON error contract.
  const memberResponse = await fetch(base + paths[0], { headers: { 'x-test-principal': 'member' } })
  assert.equal(memberResponse.status, 403)
  assert.equal(memberResponse.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await memberResponse.json(), { error: 'forbidden' })
  assert.equal(calls, 2, 'non-owner peers must not enter the mutation handler')

  for (const headers of [
    { 'x-test-principal': 'owner', origin: 'https://untrusted.invalid' },
    { 'x-test-principal': 'owner', 'sec-fetch-site': 'cross-site' },
    { 'x-test-principal': 'owner', host: 'untrusted.invalid' },
  ]) {
    // The Host/Origin/cross-site fence is Connection's `isTrustedApiRequest` in
    // 0.4; node:http preserves an explicitly hostile Host while Fetch may
    // replace it, so drive these through the raw client.
    const status = await new Promise((resolve, reject) => {
      const req = request(base + paths[1], { method: 'POST', headers }, response => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(status, 403, `reject ${Object.keys(headers).filter(key => key !== 'x-test-principal').join(', ')}`)
  }
  assert.equal(calls, 2, 'rejected origins must not enter the mutation handler')

  // Disposing Connection removes the authorize hook; the WebServer then
  // fail-closes every required route with 503.
  await connectionFiber.dispose()
  const unavailable = await fetch(base + paths[0], { headers: { 'x-test-principal': 'owner' } })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.headers.get('cache-control'), 'no-store')
  await unavailable.arrayBuffer()
  assert.equal(calls, 2, 'missing Connection must fail closed without running handlers')

  const reloaded = ctx.plugin(routePlugin)
  await reloaded.inertia
  const afterReload = await fetch(base + paths[0], { headers: { 'x-test-principal': 'owner' } })
  assert.equal(afterReload.status, 503, 'reload does not resurrect a disposed Connection')
  await afterReload.arrayBuffer()
  await reloaded.dispose()
  console.log('PASS Web routes: real host authentication, bounded bodies, trusted origins, fail-closed startup, disposal and reload')
} finally {
  await ctx.fiber.dispose()
}
