/** Declarative network egress allowlist metadata and pure pre-execution evaluation. No DNS resolution or packet inspection happens here. */
import { isIP } from 'node:net'

export const NETWORK_POLICY_VERSION = 1
export type NetworkScheme = 'https' | 'http'
export const NETWORK_POLICY_NOTE = 'Allowlist evaluation inspects URLs exposed in parsed tool arguments before execution. It performs no DNS resolution, does not see hostname resolution results or raw sockets, and is not a packet filter or OS egress firewall: tools without inspectable URLs are denied unless explicitly listed in allowOpaqueTools. Wildcard entries never match IP literals or localhost.'

export interface NetworkPolicyInput {
  readonly allowedHosts?: readonly string[]
  readonly allowedSchemes?: readonly string[]
  readonly allowOpaqueTools?: readonly string[]
}
export interface NetworkPolicy {
  readonly version: 1
  readonly defaultAction: 'deny'
  readonly allowedHosts: readonly string[]
  readonly allowedSchemes: readonly NetworkScheme[]
  readonly allowPrivateAddresses: boolean
  readonly allowOpaqueTools: readonly string[]
  readonly note: string
}
export interface NetworkTargetResult {
  readonly origin?: string
  readonly scheme?: string
  readonly host?: string
  readonly port?: number
  readonly verdict: 'allowed' | 'denied' | 'unparsed'
  readonly reason?: string
}
export interface NetworkDecision {
  readonly allowed: boolean
  readonly code?: 'AGENT_TEAMS_NETWORK_DENIED'
  readonly reason: string
  readonly targets: readonly NetworkTargetResult[]
}
export interface NetworkEnforcementInput { readonly toolName: string; readonly arguments?: unknown }
export interface NetworkEnforcementDecision { readonly allowed: boolean; readonly code?: 'AGENT_TEAMS_NETWORK_DENIED'; readonly reason: string; readonly targets: readonly NetworkTargetResult[] }

const HOST_ENTRY = /^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::(\d{1,5}))?$/
const SCHEME_NAMES: readonly string[] = ['https', 'http']
const TOOL_NAME = /^[A-Za-z0-9_.:$-]{1,96}$/

function normalizeHostEntry(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('network allowlist entries must be strings')
  const entry = raw.trim().toLowerCase()
  if (entry.length === 0 || entry.length > 260) throw new Error('network allowlist entry must be 1..260 characters')
  if (/[\s/\\?#@]/.test(entry) || entry.includes('://')) throw new Error(`network allowlist entry must be a bare host or host:port, found "${entry.slice(0, 60)}"`)
  // Bracketed IPv6 literal, optionally with a port: [2001:db8::1]:443
  const v6 = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/.exec(entry)
  if (v6 !== null) {
    const address = v6[1] ?? ''; if (isIP(address) !== 6) throw new Error(`network allowlist IPv6 entry is invalid: "${entry}"`)
    if (v6[2] !== undefined) { const port = Number(v6[2]); if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('network allowlist port must be 1..65535') ; return `[${address}]:${port}` }
    return `[${address}]`
  }
  if (isIP(entry) !== 0) return entry
  const match = HOST_ENTRY.exec(entry)
  if (match === null) throw new Error(`network allowlist entry is not a valid host, wildcard or host:port: "${entry.slice(0, 60)}"`)
  const wildcard = match[1] !== undefined; const host = match[2] ?? ''; const portText = match[3]
  if (wildcard && !host.includes('.')) throw new Error(`wildcard allowlist entry requires a dotted parent domain: "${entry}"`)
  if (portText !== undefined) { const port = Number(portText); if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('network allowlist port must be 1..65535') ; return `${wildcard ? '*.' : ''}${host}:${port}` }
  return `${wildcard ? '*.' : ''}${host}`
}

/** Parse and validate operator-supplied egress allowlist metadata. Invalid entries throw; no insecure fallback is produced. */
export function parseNetworkPolicy(input: NetworkPolicyInput = {}): NetworkPolicy {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('network policy must be an object')
  const known = new Set(['allowedHosts', 'allowedSchemes', 'allowOpaqueTools'])
  for (const key of Object.keys(input)) if (!known.has(key)) throw new Error(`unknown network policy field "${key}"`)
  const rawHosts = input.allowedHosts ?? []
  if (!Array.isArray(rawHosts) || rawHosts.length > 200) throw new Error('network policy allowedHosts must be an array of at most 200 entries')
  const hosts = [...new Set(rawHosts.map(normalizeHostEntry))]
  const rawSchemes = input.allowedSchemes ?? ['https']
  if (!Array.isArray(rawSchemes)) throw new Error('network policy allowedSchemes must be an array')
  const schemes: NetworkScheme[] = []
  for (const value of rawSchemes) { if (typeof value !== 'string' || !SCHEME_NAMES.includes(value)) throw new Error(`unsupported network policy scheme "${String(value)}"; only https and http are recognised`); if (!schemes.includes(value as NetworkScheme)) schemes.push(value as NetworkScheme) }
  const rawOpaque = input.allowOpaqueTools ?? []
  if (!Array.isArray(rawOpaque) || rawOpaque.length > 64) throw new Error('network policy allowOpaqueTools must be an array of at most 64 tool names')
  const opaque: string[] = []
  for (const value of rawOpaque) { if (typeof value !== 'string' || !TOOL_NAME.test(value)) throw new Error('network policy allowOpaqueTools entries must be plain tool names'); if (!opaque.includes(value)) opaque.push(value) }
  const allowPrivateAddresses = hosts.some(entry => { const base = entry.replace(/^\*\./, '').replace(/^\[/, '').replace(/\]:\d+$/, '').replace(/:\d+$/, ''); return base === 'localhost' || isIP(base) !== 0 })
  return { version: NETWORK_POLICY_VERSION, defaultAction: 'deny', allowedHosts: hosts, allowedSchemes: schemes, allowPrivateAddresses, allowOpaqueTools: opaque, note: NETWORK_POLICY_NOTE }
}

const PRIVATE_V4_RANGES: readonly [number, number, number][] = [[0, 0, 255], [10, 0, 255], [100, 64, 127], [127, 0, 255], [169, 254, 254], [172, 16, 31], [192, 168, 168], [198, 18, 19], [224, 224, 239], [240, 240, 255]]
export function isPrivateOrSpecialAddress(host: string): boolean {
  const bare = stripBrackets(host)
  const version = isIP(bare)
  if (version === 4) {
    const parts = bare.split('.').map(Number); const first = parts[0] ?? 0; const second = parts[1] ?? 0
    return PRIVATE_V4_RANGES.some(([prefix, low, high]) => first === prefix && second >= low && second <= high)
  }
  if (version === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare)
    if (mapped !== null) return isPrivateOrSpecialAddress(mapped[1] ?? '')
    return bare === '::' || bare === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(bare) || /^fe[89ab][0-9a-f]?:/.test(bare) || /^ff[0-9a-f]{2}:/.test(bare)
  }
  return bare === 'localhost' || bare.endsWith('.localhost')
}

const URL_PATTERN = /\b(?:https?|wss?|ftp):\/\/[^\s'"<>`)\]}]+/gi
function collectUrls(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || out.size >= 40) return
  if (typeof value === 'string') {
    const bounded = value.slice(0, 32_768)
    for (const match of bounded.matchAll(URL_PATTERN)) { const url = (match[0] ?? '').replace(/[.,;:!?]+$/, ''); if (url !== '') out.add(url) }
    return
  }
  if (Array.isArray(value)) { for (const item of value.slice(0, 40)) collectUrls(item, out, depth + 1); return }
  if (value !== null && typeof value === 'object') { for (const item of Object.values(value as Record<string, unknown>).slice(0, 80)) collectUrls(item, out, depth + 1) }
}

function defaultPort(scheme: string): number | undefined { return scheme === 'https' ? 443 : scheme === 'http' ? 80 : undefined }

function stripBrackets(host: string): string { return host.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase() }
interface HostRule { readonly wildcard: boolean; readonly host: string; readonly port?: number }
function splitAllowlistEntry(entry: string): HostRule {
  const wildcard = entry.startsWith('*.')
  const body = wildcard ? entry.slice(2) : entry
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(body)
  if (match !== null) return { wildcard, host: stripBrackets(match[1] ?? body), port: Number(match[2]) }
  return { wildcard, host: stripBrackets(body) }
}
/** Evaluate one network-risk tool call against a policy. Every inspectable URL must match; uninspectable calls fail closed unless explicitly opaque-allowlisted. */
export function evaluateNetworkToolCall(policy: NetworkPolicy, toolName: string, args?: unknown): NetworkDecision {
  const urls = new Set<string>(); collectUrls(args, urls)
  if (urls.size === 0) {
    if (policy.allowOpaqueTools.includes(toolName)) return { allowed: true, reason: `tool "${toolName}" is explicitly allowlisted as an opaque network tool; its egress targets are not inspectable`, targets: [] }
    return { allowed: false, code: 'AGENT_TEAMS_NETWORK_DENIED', reason: `network tool "${toolName}" exposes no inspectable URL target and is not listed in allowOpaqueTools`, targets: [] }
  }
  const targets: NetworkTargetResult[] = []
  for (const raw of urls) {
    let parsed: URL
    try { parsed = new URL(raw) } catch { targets.push({ verdict: 'unparsed', reason: 'malformed URL cannot be parsed' }); continue }
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
    const host = stripBrackets(parsed.hostname)
    const port = parsed.port === '' ? defaultPort(scheme) : Number(parsed.port)
    // Origin only: never echo credentials, path, query or fragment from an untrusted URL into reasons or audit records.
    const origin = port === undefined ? `${scheme}://${host}` : `${scheme}://${host}:${port}`
    if (!(policy.allowedSchemes as readonly string[]).includes(scheme)) { targets.push({ origin, scheme, host, ...port === undefined ? {} : { port }, verdict: 'denied', reason: `scheme "${scheme}" is not allowed` }); continue }
    if (port === undefined || !Number.isSafeInteger(port) || port < 1 || port > 65_535) { targets.push({ origin, scheme, host, verdict: 'unparsed', reason: 'URL port is invalid' }); continue }
    const allowed = policy.allowedHosts.some(entry => {
      const rule = splitAllowlistEntry(entry)
      const expectedPort = rule.port ?? defaultPort(scheme)
      if (port !== expectedPort) return false
      if (rule.wildcard) {
        if (isIP(host) !== 0 || isPrivateOrSpecialAddress(host)) return false
        return host !== rule.host && host.endsWith(`.${rule.host}`)
      }
      return host === rule.host
    })
    targets.push({ origin, scheme, host, port, verdict: allowed ? 'allowed' : 'denied', ...allowed ? {} : { reason: `host:port ${host}:${port} is not in allowedHosts` } })
  }
  const denied = targets.filter(target => target.verdict !== 'allowed')
  if (denied.length > 0) return { allowed: false, code: 'AGENT_TEAMS_NETWORK_DENIED', reason: `network policy denied ${denied.length} of ${targets.length} target(s): ${denied.map(target => `${target.origin ?? '(unparsed)'} — ${target.reason ?? 'denied'}`).join('; ')}`, targets }
  return { allowed: true, reason: `all ${targets.length} network target(s) match the allowlist`, targets }
}

/** Enforcement hook for hosts that own their own pre-execution pipeline. Returns a pure decision; it never performs the call. */
export function createNetworkEnforcementHook(policy: NetworkPolicy | undefined): (input: NetworkEnforcementInput) => NetworkEnforcementDecision {
  return (input: NetworkEnforcementInput): NetworkEnforcementDecision => {
    if (policy === undefined) return { allowed: true, reason: 'no AgentTeams network policy is configured', targets: [] }
    const decision = evaluateNetworkToolCall(policy, input.toolName, input.arguments)
    return { allowed: decision.allowed, ...decision.code === undefined ? {} : { code: decision.code }, reason: decision.reason, targets: decision.targets }
  }
}
export const NETWORK_POLICY_LIMITATIONS: readonly string[] = [
  'Egress policy is allowlist metadata evaluated on parsed tool arguments before execution; it is not an OS firewall, proxy or packet filter.',
  'Hostnames are matched textually without DNS resolution; a permitted hostname that resolves (or is rebound) to a private address is not detected.',
  'URLs embedded in free-form text are extracted heuristically; tools whose targets are not URLs are denied unless the operator explicitly lists them in allowOpaqueTools.',
  'Only calls routed through the AgentTeams pre-execute hook are evaluated; processes already running or tools invoked outside the host tool pipeline are outside this control.',
]