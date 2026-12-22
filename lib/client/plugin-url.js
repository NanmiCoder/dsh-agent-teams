/**
 * Resolve a plugin-host route against the document base URL.
 *
 * DSH Web can be mounted under a sub-path (for example behind a reverse
 * proxy at `/proxy/3080/`). Root-absolute `/plugins/...` URLs would escape
 * that mount and hit the site root, so requests and assets are resolved
 * relative to `document.baseURI`, matching the Harness client itself.
 *
 * Outside a browser (`document` is undefined, e.g. node tests) the path is
 * returned unchanged.
 */
export function pluginUrl(path) {
    if (typeof document === 'undefined')
        return path;
    try {
        return new URL(path.replace(/^\/+/, ''), document.baseURI).toString();
    }
    catch {
        return path;
    }
}
