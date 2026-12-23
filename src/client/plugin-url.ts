/**
 * Resolve origin-rooted plugin host routes against the document base.
 *
 * The host half registers exact paths such as `/plugins/dsh-agent-teams/state`
 * and the DSH reverse-proxy layer strips any mount prefix before forwarding, so
 * server-side route registration stays origin-rooted. Browser requests and
 * artwork URLs, however, must carry the deployment prefix: when DSH Web is
 * published under a subpath (for example `https://host/proxy/3080/`), an
 * absolute `/plugins/...` fetch resolves to the site origin and 404s (#395).
 *
 * The DSH client connection resolves its own URLs the same way, from
 * `document.baseURI`. The base is injectable so the mapping is unit-testable
 * without a DOM; non-browser importers get the original root-relative path.
 *
 * @module dsh-agent-teams/client/plugin-url
 */

/**
 * Map an origin-rooted plugin path to a URL beneath the document base.
 *
 * Leading slashes are removed before resolution so the route is appended to
 * the base mount prefix rather than the site origin root. Query strings and
 * trailing slashes (asset directories) are preserved by URL resolution.
 *
 * @param path - root-relative plugin route, such as `/plugins/dsh-agent-teams/state?summary=1`.
 * @param baseURI - optional document base override used by tests; defaults to `document.baseURI`.
 * @returns a base-resolved URL for the browser; the input path unchanged when no document base exists.
 */
export function resolvePluginUrl(path: string, baseURI?: string): string {
  const base = baseURI ?? (typeof document !== 'undefined' ? document.baseURI : undefined)
  if (!base) return path
  const relative = String(path).replace(/^\/+/, '')
  return new URL(relative, base).toString()
}
