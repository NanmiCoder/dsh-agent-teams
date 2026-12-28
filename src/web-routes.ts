import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

/** Host-admitted peer passed by WebServer when route authentication runs upstream (0.2.3+). */
export interface WebAdmittedPeer {
  readonly principal?: { readonly kind?: string }
  readonly signal?: AbortSignal
}

/** Public WebServer route surface used by the plugin. */
export interface WebRouteHost {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    auth?: 'anonymous' | 'required' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: WebAdmittedPeer) => void | Promise<void>
  }): () => void
}

export interface BrowserRequestGate {
  requestRejection?: (request: IncomingMessage) => 401 | 403 | undefined
  admit?: (request: IncomingMessage) => { readonly peer: WebAdmittedPeer } | { readonly rejection: 401 | 403 | 503 }
}

export class RequestBodyError extends Error {
  constructor(message: string, readonly status: 400 | 413) {
    super(message)
  }
}

/** Bound memory while draining oversized requests so the route can return 413. */
export async function readJsonRequest(req: IncomingMessage, maxBytes = 1_000_000): Promise<Record<string, unknown>> {
  const raw = await new Promise<string>((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks: Buffer[] = []
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAborted)
      req.off('error', onError)
      if (error) {
        chunks.length = 0
        // IncomingMessage may still receive data; discard it without buffering.
        req.once('error', () => {})
        req.resume()
        reject(error)
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'))
      }
    }
    const onData = (chunk: Buffer | string): void => {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += part.length
      if (size > maxBytes) finish(new RequestBodyError('request body is too large', 413))
      else chunks.push(part)
    }
    const onEnd = (): void => finish()
    const onAborted = (): void => finish(new RequestBodyError('request body was aborted', 400))
    const onError = (): void => finish(new RequestBodyError('invalid request body', 400))
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('aborted', onAborted)
    req.once('error', onError)
  })
  let value: unknown
  try {
    value = raw.trim() === '' ? {} : JSON.parse(raw)
  } catch {
    throw new RequestBodyError('invalid JSON', 400)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RequestBodyError('body must be an object', 400)
  }
  return value as Record<string, unknown>
}

function matchesEntityTagList(header: string | undefined, tag: string): boolean {
  if (header === undefined) return false
  if (header.trim() === '*') return true
  // A comma can be part of the quoted opaque tag. Consume whole list entries
  // and compare their quoted values, accepting either weak or strong spelling.
  const entry = /[ \t]*(?:(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*"))?[ \t]*(?:,|$)/y
  let matched = false
  while (entry.lastIndex < header.length) {
    const parsed = entry.exec(header)
    if (parsed === null) return false
    matched ||= parsed[1] === tag
  }
  return matched
}

/** Revalidate a current JSON representation across both identity and gzip delivery. */
export function writeJsonWithEtag(req: IncomingMessage, res: ServerResponse, body: string): void {
  const tag = `"${createHash('sha256').update(body).digest('base64url')}"`
  const headers = { 'cache-control': 'no-store', etag: `W/${tag}` }
  if ((req.method === 'GET' || req.method === 'HEAD')
    && matchesEntityTagList(req.headers['if-none-match'], tag)) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' })
  res.end(body)
}

function rejectAdmittedPeer(peer: WebAdmittedPeer): 401 | 403 | undefined {
  if (peer.signal?.aborted === true) return 401
  // Fail closed (audit finding SEC-1): an admitted peer must present the
  // host's owner principal. A peer whose principal is missing or names any
  // other kind never passes, so mutating routes below can rely on the
  // strongest admission the host supports instead of "principal not
  // *provably* non-owner".
  if (peer.principal?.kind !== 'owner') return 403
  return undefined
}

/**
 * SEC-1 defense in depth for mutating handlers: re-check the admitted peer at
 * the handler layer, so a future route registered outside the wrapper (or a
 * wrapper regression) cannot act on a client-supplied session id without the
 * strongest admission. `undefined` keeps the legacy gate model, whose
 * authorization is enforced by `resolveRequestRejection` before the handler.
 */
export function nonOwnerPeerRejection(peer: WebAdmittedPeer | undefined): 401 | 403 | undefined {
  return peer === undefined ? undefined : rejectAdmittedPeer(peer)
}

function resolveRequestRejection(
  gate: BrowserRequestGate | undefined,
  req: IncomingMessage,
  peer: WebAdmittedPeer | undefined,
): 401 | 403 | 503 | undefined {
  // Harness 0.2.3+ authenticates auth:'required' routes in WebServer (via Connection's
  // own fiber) and passes the admitted Peer as the third handler argument (#366).
  if (peer !== undefined) return rejectAdmittedPeer(peer)
  // Missing/disposing Connection is an assembly failure, never an
  // invitation to expose workspace state or accept plan mutations.
  if (gate === undefined) return 503
  if (typeof gate.requestRejection === 'function') return gate.requestRejection(req)
  if (typeof gate.admit === 'function') {
    try {
      const admission = gate.admit(req)
      if ('rejection' in admission) return admission.rejection
      return rejectAdmittedPeer(admission.peer)
    } catch {
      // Calling Connection.admit() from a plugin fiber without injecting
      // connection.authentication throws a Cordis guard error; fail closed.
      return 503
    }
  }
  return 503
}

/**
 * Enforce browser request authentication across both Harness route-auth models:
 * - Harness 0.2.3+ enforces `auth: 'required'` inside WebServer and supplies the admitted `peer`.
 * - Harness <= 0.2.2-rc.5 delivers raw requests without `peer` and checks `connection.requestRejection(req)`.
 */
export function authenticatedWebRoutes(
  server: WebRouteHost,
  connection: () => BrowserRequestGate | undefined,
): WebRouteHost {
  return {
    register(route) {
      return server.register({
        ...route,
        auth: route.auth ?? 'required',
        async handler(req, res, peer) {
          const rejection = resolveRequestRejection(connection(), req, peer)
          if (rejection !== undefined) {
            res.writeHead(rejection, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify({ error: rejection === 503 ? 'authentication unavailable'
              : rejection === 401 ? 'unauthorized' : 'forbidden' }))
            return
          }
          await route.handler(req, res, peer)
        },
      })
    },
  }
}
