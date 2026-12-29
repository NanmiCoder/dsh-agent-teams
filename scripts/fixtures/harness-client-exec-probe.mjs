/**
 * Client-exec probe: reproduces the browser-side module-system boot with the
 * real host client modules and executes the AgentTeams bundle factory chain.
 *
 * Everything runs inside the live host process (so fetch + cookies are real):
 * 1. Read the composed __DSH_BOOT__ graph from the ClientModuleRegistry.
 * 2. Execute the index-injection queue script, then every boot batch body, in
 *    a vm sandbox whose `loadBundle` seam fetches further bundles with the
 *    browser cookie (the same seam the page uses for script tags).
 * 3. Materialize the module system exactly as the Vite shell does
 *    (window.__ModuleLoader__.create) and import our package through the
 *    graph (inject edges included), catching and recording the first error.
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { appendFileSync } from 'node:fs'

const PLUGIN_ID = '@nanmicoder/dsh-agent-teams'

function record(data) {
  const event = { time: Date.now(), ...data }
  if (process.env.LAB_TRACE) appendFileSync(process.env.LAB_TRACE, JSON.stringify(event) + '\n')
  return event
}

export const name = 'runtime-lab-client-exec-probe'
export const inject = ['webServer', 'connection', 'loader', 'clientModules']

export function apply(ctx) {
  void (async () => {
    try {
      await ctx.get('loader').await()

      const baseUrl = `http://127.0.0.1:${ctx.webServer.port}`
      let authUrl
      if (typeof ctx.connection.authenticatedUrl === 'function') {
        authUrl = ctx.connection.authenticatedUrl(baseUrl)
      } else {
        const entries = []
        ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
        authUrl = entries.find((e) => typeof e?.url === 'string')?.url
      }
      assert.ok(authUrl, 'auth provider must supply signed entry URL')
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
      assert.ok(cookie, 'auth must mint session cookie')
      record({ event: 'exec-cookie-ok' })

      const graph = ctx.clientModules.graph()
      const row = graph.entries.find((e) => e.id === PLUGIN_ID)
      record({ event: 'exec-graph', graphRev: graph.rev, rowPresent: row !== undefined, rowRev: row?.rev ?? null })

      // --- Browser-like sandbox -------------------------------------------------
      const sandbox = {}
      const listeners = new Map()
      const documentStub = {
        head: { append() {} },
        createElement() {
          return {
            style: {},
            attributes: {},
            set textContent(v) { this._text = v },
            get textContent() { return this._text ?? '' },
            setAttribute(k, v) { this.attributes[k] = v },
            getAttribute(k) { return this.attributes[k] },
            addEventListener() {},
            removeEventListener() {},
            remove() {},
            append() {},
            appendChild() {},
          }
        },
        addEventListener(kind, fn) {
          const list = listeners.get(kind) ?? []
          list.push(fn)
          listeners.set(kind, list)
        },
        removeEventListener(kind, fn) {
          listeners.set(kind, (listeners.get(kind) ?? []).filter((f) => f !== fn))
        },
        querySelector() { return null },
        querySelectorAll() { return [] },
        getElementById() { return null },
        body: { append() {}, classList: { add() {}, remove() {} } },
        documentElement: { style: { setProperty() {}, getPropertyValue() { return '' } } },
      }
      sandbox.window = sandbox
      sandbox.self = sandbox
      sandbox.globalThis = sandbox
      sandbox.document = documentStub
      sandbox.console = console
      sandbox.fetch = (input, init) => fetch(input, { ...init, headers: { ...(init?.headers ?? {}), cookie } })
      sandbox.setTimeout = setTimeout
      sandbox.clearTimeout = clearTimeout
      sandbox.queueMicrotask = queueMicrotask
      sandbox.AbortController = AbortController
      sandbox.AbortSignal = AbortSignal
      sandbox.URL = URL
      sandbox.URLSearchParams = URLSearchParams
      sandbox.CustomEvent = class CustomEvent { constructor(type, init) { this.type = type; Object.assign(this, init) } }
      sandbox.Event = class Event { constructor(type, init) { this.type = type; Object.assign(this, init) } }
      sandbox.EventTarget = class EventTarget {
        constructor() { this._listeners = new Map() }
        addEventListener(k, f) { const l = this._listeners.get(k) ?? []; l.push(f); this._listeners.set(k, l) }
        removeEventListener(k, f) { this._listeners.set(k, (this._listeners.get(k) ?? []).filter((x) => x !== f)) }
        dispatchEvent(e) { for (const f of this._listeners.get(e.type) ?? []) f(e); return true }
      }
      sandbox.matchMedia = () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent() { return true } })
      sandbox.localStorage = { getItem() { return null }, setItem() {}, removeItem() {}, clear() {}, key() { return null }, length: 0 }
      sandbox.sessionStorage = sandbox.localStorage
      sandbox.navigator = { userAgent: 'probe', language: 'en', platform: 'darwin' }
      sandbox.location = new URL(baseUrl + '/')
      sandbox.history = { pushState() {}, replaceState() {} }
      sandbox.requestAnimationFrame = (fn) => setTimeout(fn, 0)
      sandbox.cancelAnimationFrame = (id) => clearTimeout(id)
      sandbox.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
      sandbox.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return [] } }
      sandbox.performance = performance
      sandbox.crypto = crypto
      sandbox.structuredClone = structuredClone
      sandbox.TextDecoder = TextDecoder
      sandbox.TextEncoder = TextEncoder
      sandbox.DOMParser = class { parseFromString() { return documentStub } }
      sandbox.getComputedStyle = () => ({ getPropertyValue() { return '' } })
      sandbox.window.addEventListener = (kind, fn) => {
        const list = listeners.get('window:' + kind) ?? []
        list.push(fn)
        listeners.set('window:' + kind, list)
      }
      sandbox.window.removeEventListener = (kind, fn) => {
        listeners.set('window:' + kind, (listeners.get('window:' + kind) ?? []).filter((f) => f !== fn))
      }
      sandbox.window.dispatchEvent = () => true
      sandbox.window.matchMedia = sandbox.matchMedia
      sandbox.window.fetch = sandbox.fetch

      // Mirror of the registration queue's `load`: lets us dump every
      // registration the real batch bundles make (id/chunk/provides/deps).
      const registrations = []
      sandbox.__PROBE_CAPTURE__ = (registration) => registrations.push(registration)

      const context = vm.createContext(sandbox, { name: 'dsh-client-exec-probe' })
      const run = (code, label) => {
        try {
          vm.runInContext(code, context, { filename: label })
        } catch (error) {
          record({ event: 'exec-script-error', label, message: String(error?.stack ?? error) })
          throw error
        }
      }

      // Bundle transport: the same seam as loadPageBundle, over HTTP with cookie.
      const loaded = []
      const loadBundle = async (url) => {
        const res = await fetch(new URL(url, baseUrl + '/'), { headers: { cookie }, signal: AbortSignal.timeout(30000) })
        if (!res.ok) throw new Error(`bundle script ${url} failed to load: HTTP ${res.status}`)
        const body = await res.text()
        run(body, url)
        loaded.push(url)
      }

      // 1. registration queue facade (the exact index-injection head row).
      const { bootInjections } = await import('@deepseek-ai/dsh-client-modules')
      const rows = bootInjections(graph)
      const queueRow = rows.find((r) => r.kind === 'script')
      assert.ok(queueRow, 'boot injections must carry the registration queue script')
      const queueText = queueRow.text.replace(
        'load(registration){pendingQueue.push(registration)}',
        'load(registration){pendingQueue.push(registration);globalThis.__PROBE_CAPTURE__(registration)}',
      )
      run(queueText, 'module-loader-queue')
      record({ event: 'exec-queue-ok' })

      // 2. application preloads are plain <link rel=modulepreload>; the
      //    executable content is the batch script-src rows, in graph order.
      for (const batchRow of rows.filter((r) => r.kind === 'script-src')) {
        await loadBundle(batchRow.src)
      }
      record({ event: 'exec-batches-ok', loaded: loaded.length })

      // 3. graph global (renders as a `global` row in the index).
      const globalRow = rows.find((r) => r.kind === 'global')
      assert.ok(globalRow, 'boot injections must carry the graph global')
      sandbox.window.__DSH_BOOT__ = globalRow.value

      // Dump who provides the platform seed ids the shell is expected to
      // answer statically (react / client-store / cordis / zod).
      const seedIds = ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store', 'zod']
      const providers = []
      for (const registration of registrations) {
        const provides = registration.provides ? Object.keys(registration.provides) : []
        const hits = seedIds.filter((id) => registration.id === id || provides.includes(id))
        if (hits.length > 0) providers.push({ id: registration.id, chunk: registration.chunk ?? null, provides, deps: registration.deps ?? null, hits })
      }
      record({ event: 'exec-providers', providers, registrationCount: registrations.length })

      // 4. Materialize the module system exactly as the Vite shell does,
      //    including its static platform modules (cordis / zod /
      //    dsh-client-store) extracted from the real web-frontend dist.
      const staticModules = []
      try {
        const index = await fetch(baseUrl + '/', { headers: { cookie }, signal: AbortSignal.timeout(15000) })
        const html = await index.text()
        const assetMatch = html.match(/<script[^>]+src="([^"]+assets\/index-[^"]+\.js)"/)
        assert.ok(assetMatch, 'index must reference the Vite shell asset')
        const assetRes = await fetch(new URL(assetMatch[1], baseUrl + '/'), { signal: AbortSignal.timeout(30000) })
        assert.equal(assetRes.status, 200)
        const dist = await assetRes.text()
        record({ event: 'exec-dist-debug', asset: assetMatch[1], bytes: dist.length, hasAw: dist.includes('Object.values({"@deepseek-ai/cordis"'), head: dist.slice(0, 80) })
        const context2 = vm.createContext({ console, setTimeout, clearTimeout, window: {}, document: { createElement: () => ({ style: {}, setAttribute() {}, getAttribute() { return null }, addEventListener() {}, removeEventListener() {}, append() {}, appendChild() {}, remove() {}, sheet: { insertRule() {} }, relList: {} }), createTextNode: () => ({}), head: { append() {} }, documentElement: { dataset: {}, style: { setProperty() {}, getPropertyValue() { return '' } }, setAttribute() {}, removeAttribute() {}, appendChild() {} }, getElementById: () => null, body: { append() {}, appendChild() {}, setAttribute() {}, removeAttribute() {}, classList: { add() {}, remove() {}, contains() { return false } }, dataset: {}, style: {} }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, createEvent: () => ({ initEvent() {} }) }, navigator: { userAgent: 'probe' }, location: { href: baseUrl + '/', protocol: 'http:', host: '127.0.0.1' }, requestAnimationFrame: (f) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout, MutationObserver: class { observe() {} disconnect() {} }, getComputedStyle: () => ({ getPropertyValue: () => '' }), URL, URLSearchParams, TextDecoder, TextEncoder, performance, queueMicrotask })
        let awName = null
        const awIdx = dist.indexOf('Object.values({"@deepseek-ai/cordis":')
        if (awIdx >= 0) {
          const fnIdx = dist.lastIndexOf('function ', awIdx)
          if (fnIdx >= 0 && awIdx - fnIdx < 200) {
            const name = dist.slice(fnIdx + 9, dist.indexOf('(', fnIdx))
            if (/^\w+$/.test(name)) awName = name
          }
        }
        record({ event: 'exec-aw-locate', awIdx, awName })
        const wrapped = 'var __shellError;\ntry {\n' + dist + '\n} catch (shellError) { __shellError = shellError; }\nglobalThis.__AW__ = typeof ' + awName + " === 'function' ? " + awName + ' : null;\nglobalThis.__AW_NAME__ = ' + JSON.stringify(awName) + ';\nglobalThis.__AW_ERROR__ = String(__shellError && __shellError.message || __shellError || "");'
        const distUrl = new URL(assetMatch[1], baseUrl + '/').href
        const runnable = wrapped.replaceAll('import.meta.url', JSON.stringify(distUrl))
        vm.runInContext(runnable, context2, { filename: 'web-frontend-dist' })
        record({ event: 'exec-dist-evaluated', hasVmModules: typeof vm.SourceTextModule === 'function', awNameAfter: context2.__AW_NAME__ ?? null })
        const aw = context2.__AW__
        record({ event: 'exec-aw-debug', awName: context2.__AW_NAME__ ?? null, awType: typeof aw, awError: context2.__AW_ERROR__ ?? null })
        if (typeof aw === 'function') {
          for (const registration of aw()) staticModules.push(registration)
        }
      } catch (error) {
        record({ event: 'exec-static-modules-error', message: String(error?.message ?? error) })
      }
      record({ event: 'exec-static-modules', ids: staticModules.map((m) => m.id) })

      const system = sandbox.window.__ModuleLoader__.create({
        boot: sandbox.window.__DSH_BOOT__,
        staticModules,
        loadBundle,
        resolveAsset: (reference) => reference,
      })
      record({ event: 'exec-system-created' })

      // 5. Materialize rows the way the Loader does: react providers first
      //    (dsh-client-ui-react provides the react ids), then everything else
      //    in composed order.
      const importResults = []
      const order = [
        ...graph.entries.filter((e) => e.id === '@deepseek-ai/dsh-client-ui-react'),
        ...graph.entries.filter((e) => e.id !== '@deepseek-ai/dsh-client-ui-react'),
      ]
      for (const entry of order) {
        try {
          await system.import(entry.id)
          importResults.push({ id: entry.id, ok: true })
        } catch (error) {
          importResults.push({ id: entry.id, ok: false, message: String(error?.message ?? error).slice(0, 300) })
        }
      }
      record({ event: 'exec-imports', failed: importResults.filter((r) => !r.ok) })

      // 6. Our package must be materialized and healthy by now.
      try {
        const exports_ = await system.import(PLUGIN_ID)
        const keys = exports_ && typeof exports_ === 'object' ? Object.keys(exports_).slice(0, 30) : []
        record({ event: 'exec-import-ok', keys, loadedBundles: loaded.length })
        console.log('CLIENT_EXEC_PROBE_OK')
        ctx.get('appExit')(0)
      } catch (error) {
        record({ event: 'exec-import-failed', message: String(error?.stack ?? error) })
        console.error('CLIENT_EXEC_PROBE_IMPORT_FAILED', error?.stack ?? error)
        ctx.get('appExit')(2)
      }
    } catch (error) {
      record({ event: 'exec-error', message: String(error?.stack ?? error) })
      console.error('CLIENT_EXEC_PROBE_ERROR', error?.stack ?? error)
      try { ctx.get('appExit')(1) } catch { process.exit(1) }
    }
  })()
}
