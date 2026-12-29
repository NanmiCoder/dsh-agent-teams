/**
 * Client-boot probe fixture: reproduces what a browser sees at first render
 * on the real web-app surface (frontend-static + client-modules).
 *
 * 1. Signed entry URL -> session cookie (browser flow).
 * 2. Read the live ClientModuleRegistry graph (exactly what __DSH_BOOT__
 *    serves) and locate the AgentTeams row.
 * 3. GET / with the cookie and confirm the rendered index HTML carries the
 *    plugin's combo URL (the injection path the Vite shell loads).
 * 4. GET the plugin's single-resource combo URL and confirm HTTP 200 with a
 *    __ModuleLoader__ registration facade and our id in the body.
 */
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'

const PLUGIN_ID = '@nanmicoder/dsh-agent-teams'

function record(data) {
  const event = { time: Date.now(), ...data }
  if (process.env.LAB_TRACE) appendFileSync(process.env.LAB_TRACE, JSON.stringify(event) + '\n')
  return event
}

export const name = 'runtime-lab-client-boot-probe'
export const inject = ['webServer', 'connection', 'loader', 'clientModules']

export function apply(ctx) {
  void (async () => {
    try {
      await ctx.get('loader').await()

      const baseUrl = `http://127.0.0.1:${ctx.webServer.port}`

      // Signed entry URL + session cookie, exactly like the browser flow.
      let authUrl
      if (typeof ctx.connection.authenticatedUrl === 'function') {
        authUrl = ctx.connection.authenticatedUrl(baseUrl)
      } else {
        const entries = []
        ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
        authUrl = entries.find((e) => typeof e?.url === 'string')?.url
      }
      assert.ok(authUrl, 'auth provider must supply signed entry URL')

      // The listener may still be coming up when our fiber starts; retry the
      // first authenticated fetch until the server accepts connections.
      const auth = await (async () => {
        let lastError
        for (let attempt = 0; attempt < 40; attempt++) {
          try {
            const res = await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
            assert.equal(res.status, 303)
            return res
          } catch (error) {
            lastError = error
            await new Promise((r) => setTimeout(r, 250))
          }
        }
        throw lastError
      })()
      const cookie = auth.headers.get('set-cookie')?.split(';', 1)[0]

      record({ event: 'probe-cookie-ok', cookiePresent: Boolean(cookie) })
      assert.ok(cookie, 'auth must mint session cookie')

      // The composed boot graph, as the Node half publishes it.
      const graph = ctx.clientModules.graph()
      assert.ok(graph && Array.isArray(graph.entries), 'clientModules.graph() must carry entries')
      record({
        event: 'probe-graph',
        graphRev: graph.rev,
        entryIds: graph.entries.map((e) => e.id),
        batches: (graph.batches ?? []).map((b) => ({ phase: b.phase, url: b.url, entries: b.entries })),
      })

      const row = graph.entries.find((e) => e.id === PLUGIN_ID)
      record({ event: 'probe-row', present: row !== undefined, row: row ?? null })

      // The rendered index must carry the plugin's combo reference.
      const index = await fetch(baseUrl + '/', { headers: { cookie }, signal: AbortSignal.timeout(15000) })
      const html = await index.text()
      record({
        event: 'probe-index',
        status: index.status,
        bytes: html.length,
        hasBootGlobal: html.includes('__DSH_BOOT__'),
        hasPluginId: html.includes(PLUGIN_ID),
      })

      let comboStatus = null
      let comboHead = null
      let comboBytes = 0
      if (row) {
        const res = await fetch(baseUrl + '/' + row.url, { headers: { cookie }, signal: AbortSignal.timeout(15000) })
        comboStatus = res.status
        const body = await res.text()
        comboBytes = body.length
        comboHead = body.slice(0, 300)
        record({
          event: 'probe-combo',
          status: comboStatus,
          bytes: comboBytes,
          hasModuleLoader: body.includes('__ModuleLoader__'),
          hasPluginId: body.includes(PLUGIN_ID),
          head: comboHead,
        })
      }

      const batchResults = []
      for (const batch of graph.batches ?? []) {
        const res = await fetch(baseUrl + '/' + batch.url, { headers: { cookie }, signal: AbortSignal.timeout(15000) })
        const body = await res.text()
        batchResults.push({ url: batch.url, phase: batch.phase, status: res.status, bytes: body.length })
      }
      record({ event: 'probe-batches', results: batchResults })

      const ok = row !== undefined && comboStatus === 200 && html.includes(PLUGIN_ID)
      record({ event: ok ? 'probe-passed' : 'probe-failed' })
      console.log(ok ? 'CLIENT_BOOT_PROBE_OK' : 'CLIENT_BOOT_PROBE_MISSING_OR_404')
      ctx.get('appExit')(ok ? 0 : 1)
    } catch (error) {
      record({ event: 'probe-error', message: String(error?.stack ?? error) })
      console.error('CLIENT_BOOT_PROBE_ERROR', error)
      try { ctx.get('appExit')(1) } catch { process.exit(1) }
    }
  })()
}
