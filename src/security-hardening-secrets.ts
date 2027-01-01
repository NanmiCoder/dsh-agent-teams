/** Per-agent/task secret lease broker. Persists only references and lease metadata; plaintext secret values are never accepted, stored, audited or returned. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { redactSecrets } from './security-audit.ts'

export const SECRET_STORE_VERSION = 1
export const SECRET_STORE_FILE = 'security-secrets.json'
export const MAX_SECRET_REFERENCES = 200
export const MAX_SECRET_LEASES = 1000
export const DEFAULT_SECRET_LEASE_TTL_MS = 5 * 60_000
export const MAX_SECRET_LEASE_TTL_MS = 24 * 60 * 60_000
export const DEFAULT_SECRET_LEASE_MAX_USES = 1
export const MAX_SECRET_LEASE_USES = 1000

export type SecretReferenceProvider = 'env' | 'host' | 'vault' | 'opaque'
export interface SecretReference { readonly id: string; readonly name: string; readonly provider: SecretReferenceProvider; readonly reference: string; readonly createdAt: string }
export interface SecretLease { readonly leaseId: string; readonly secretId: string; readonly agentId: string; readonly taskId?: string; readonly issuedAt: string; readonly expiresAt: string; readonly uses: number; readonly maxUses: number; readonly revokedAt?: string }
export type SecretLeaseStatus = 'active' | 'expired' | 'revoked' | 'exhausted'
export interface SecretStore { readonly version: 1; readonly references: readonly SecretReference[]; readonly leases: readonly SecretLease[] }
export type SecretBrokerFailureCode = 'INVALID_REQUEST' | 'SECRET_NOT_FOUND' | 'SECRET_REFERENCE_EXISTS' | 'SECRET_REFERENCE_LIMIT' | 'LEASE_NOT_FOUND' | 'LEASE_LIMIT_REACHED' | 'LEASE_AGENT_MISMATCH' | 'LEASE_TASK_MISMATCH' | 'LEASE_EXPIRED' | 'LEASE_REVOKED' | 'LEASE_EXHAUSTED' | 'ROLE_DENIED' | 'VAULT_UNAVAILABLE'
export class SecretBrokerError extends Error {
  readonly code: SecretBrokerFailureCode
  constructor(code: SecretBrokerFailureCode, message: string) { super(message); this.name = 'AgentTeamsSecretBrokerError'; this.code = code }
}
export function secretStorePath(teamStateRoot: string): string { return join(teamStateRoot, SECRET_STORE_FILE) }

const PROVIDER_REFERENCE: Record<SecretReferenceProvider, RegExp> = {
  env: /^[A-Z][A-Z0-9_]{1,127}$/,
  host: /^host:\/\/[a-z][a-z0-9-]{0,31}\/[A-Za-z0-9_.:@/-]{1,180}$/,
  vault: /^vault:\/\/[a-z0-9][a-z0-9.-]{0,62}\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]{1,128}#[A-Za-z0-9_.-]{1,64}$/,
  opaque: /^ref:\/\/[A-Za-z0-9][A-Za-z0-9_.:/-]{2,180}$/,
}
const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const ACTOR = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,159}$/

function looksLikePlaintextSecret(reference: string): boolean {
  const compact = reference.replace(/\s+/g, '')
  if (/\s/.test(reference) || reference.includes('=')) return true
  if (redactSecrets(reference) !== reference) return true
  if (/(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AKIA|ASIA|npm_|glpat-|AIza)[A-Za-z0-9_-]{6,}/.test(reference)) return true
  // Long high-entropy tokens (JWTs, API secrets) are rejected even without a known vendor prefix.
  if (/[A-Za-z0-9+/_-]{40,}/.test(compact)) { const tail = compact.replace(/^[a-z]+:\/\//, ''); if (/[A-Za-z0-9+/_-]{32,}/.test(tail) && (/[0-9]/.test(tail) && /[A-Z]/.test(tail) && /[a-z]/.test(tail) || /^[0-9a-f]{32,}$/i.test(tail))) return true }
  return false
}

function assertAllowedKeys(value: unknown, allowed: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new SecretBrokerError('INVALID_REQUEST', `${label} must be an object`)
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) if (!allowed.includes(key)) throw new SecretBrokerError('INVALID_REQUEST', `${label} contains unsupported field "${key}"; plaintext secret values are not accepted by the broker`)
  return record
}
function assertActor(value: unknown, label: string): string { if (typeof value !== 'string' || !ACTOR.test(value)) throw new SecretBrokerError('INVALID_REQUEST', `${label} must be 1..160 characters of [A-Za-z0-9_.:@/-]`); return value }
function nowIso(now: number | undefined): { ms: number; iso: string } { const ms = now ?? Date.now(); if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) throw new SecretBrokerError('INVALID_REQUEST', 'now must be a non-negative epoch millisecond number'); return { ms, iso: new Date(ms).toISOString() } }

const STORE_LOCK_STALE_MS = 10_000
function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
function withStoreLock<T>(teamStateRoot: string, action: () => T): T {
  mkdirSync(teamStateRoot, { recursive: true })
  const lockPath = join(teamStateRoot, '.security-secrets.lock')
  const started = Date.now(); let fd: number | undefined
  for (;;) {
    try { fd = openSync(lockPath, 'wx', 0o600); break } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try { if (Date.now() - statSync(lockPath).mtimeMs > STORE_LOCK_STALE_MS) { rmSync(lockPath, { force: true }); continue } } catch { continue }
      if (Date.now() - started > 3_000) throw new Error('agent-teams: secret lease store lock is unavailable; refusing concurrent update')
      sleepSync(15)
    }
  }
  try { return action() } finally { try { closeSync(fd) } catch { /* closed */ }; try { rmSync(lockPath, { force: true }) } catch { /* best-effort */ } }
}

function loadStore(teamStateRoot: string): SecretStore {
  const file = secretStorePath(teamStateRoot)
  if (!existsSync(file)) return { version: 1, references: [], leases: [] }
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new Error('agent-teams: secret lease store is unreadable or corrupt; refusing to continue') }
  const record = parsed as Record<string, unknown> | null
  if (record === null || typeof record !== 'object' || record.version !== 1 || !Array.isArray(record.references) || !Array.isArray(record.leases)) throw new Error('agent-teams: secret lease store has an unexpected shape; refusing to continue')
  return { version: 1, references: record.references as SecretReference[], leases: record.leases as SecretLease[] }
}

function saveStore(teamStateRoot: string, store: SecretStore): void {
  mkdirSync(teamStateRoot, { recursive: true })
  const file = secretStorePath(teamStateRoot); const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try { writeFileSync(temporary, `${JSON.stringify({ version: 1, references: store.references, leases: store.leases })}\n`, { encoding: 'utf8', mode: 0o600 }); renameSync(temporary, file) }
  catch (error) { try { rmSync(temporary, { force: true }) } catch { /* best effort */ } throw error }
}

/** Read references and leases (metadata only; this store never contains secret values). */
export function readSecretStore(teamStateRoot: string): SecretStore { return loadStore(teamStateRoot) }

export interface RegisterSecretReferenceRequest { readonly name: string; readonly provider: SecretReferenceProvider; readonly reference: string; readonly now?: number }
export function registerSecretReference(teamStateRoot: string, request: RegisterSecretReferenceRequest): SecretReference {
  const input = assertAllowedKeys(request, ['name', 'provider', 'reference', 'now'], 'secret reference request')
  const name = input.name
  if (typeof name !== 'string' || !SECRET_NAME.test(name)) throw new SecretBrokerError('INVALID_REQUEST', 'secret name must be 1..64 characters of [A-Za-z0-9_.-]')
  const provider = input.provider; if (provider !== 'env' && provider !== 'host' && provider !== 'vault' && provider !== 'opaque') throw new SecretBrokerError('INVALID_REQUEST', 'secret provider must be env, host, vault or opaque')
  const reference = input.reference
  if (typeof reference !== 'string' || reference.length < 3 || reference.length > 240) throw new SecretBrokerError('INVALID_REQUEST', 'secret reference must be a 3..240 character locator string')
  if (reference === undefined || looksLikePlaintextSecret(reference)) throw new SecretBrokerError('INVALID_REQUEST', 'the supplied reference looks like plaintext credential material; only non-secret locators (env var name, host://, vault:// or ref:// reference) may be registered')
  if (!PROVIDER_REFERENCE[provider].test(reference)) throw new SecretBrokerError('INVALID_REQUEST', `secret reference does not match the ${provider} locator format`)
  const { iso } = nowIso(typeof input.now === 'number' ? input.now : undefined)
  return withStoreLock(teamStateRoot, () => {
    const store = loadStore(teamStateRoot)
    const existing = store.references.find(candidate => candidate.name === name)
    if (existing !== undefined) {
      if (existing.provider === provider && existing.reference === reference) return existing
      throw new SecretBrokerError('SECRET_REFERENCE_EXISTS', `a different secret reference is already registered as "${name}"`)
    }
    if (store.references.length >= MAX_SECRET_REFERENCES) throw new SecretBrokerError('SECRET_REFERENCE_LIMIT', `at most ${MAX_SECRET_REFERENCES} secret references may be registered per team`)
    const created: SecretReference = { id: `sec_${randomUUID()}`, name, provider, reference, createdAt: iso }
    saveStore(teamStateRoot, { version: 1, references: [...store.references, created], leases: store.leases })
    return created
  })
}

export interface IssueSecretLeaseRequest { readonly secretId: string; readonly agentId: string; readonly taskId?: string; readonly ttlMs?: number; readonly maxUses?: number; readonly now?: number }
export function issueSecretLease(teamStateRoot: string, request: IssueSecretLeaseRequest): SecretLease {
  const input = assertAllowedKeys(request, ['secretId', 'agentId', 'taskId', 'ttlMs', 'maxUses', 'now'], 'secret lease request')
  const secretId = input.secretId
  if (typeof secretId !== 'string' || secretId.length < 4 || secretId.length > 96) throw new SecretBrokerError('SECRET_NOT_FOUND', 'secretId is required')
  const agentId = assertActor(input.agentId, 'agentId')
  const taskId = input.taskId === undefined ? undefined : assertActor(input.taskId, 'taskId')
  const ttlMs = input.ttlMs ?? DEFAULT_SECRET_LEASE_TTL_MS
  if (typeof ttlMs !== 'number' || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_SECRET_LEASE_TTL_MS) throw new SecretBrokerError('INVALID_REQUEST', `ttlMs must be an integer between 1 and ${MAX_SECRET_LEASE_TTL_MS}`)
  const maxUses = input.maxUses ?? DEFAULT_SECRET_LEASE_MAX_USES
  if (typeof maxUses !== 'number' || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_SECRET_LEASE_USES) throw new SecretBrokerError('INVALID_REQUEST', `maxUses must be an integer between 1 and ${MAX_SECRET_LEASE_USES}`)
  const { ms, iso } = nowIso(typeof input.now === 'number' ? input.now : undefined)
  return withStoreLock(teamStateRoot, () => {
    const store = loadStore(teamStateRoot)
    if (!store.references.some(reference => reference.id === secretId)) throw new SecretBrokerError('SECRET_NOT_FOUND', 'secret reference is not registered for this team')
    if (store.leases.length >= MAX_SECRET_LEASES) throw new SecretBrokerError('LEASE_LIMIT_REACHED', `at most ${MAX_SECRET_LEASES} secret leases may be retained per team`)
    const lease: SecretLease = { leaseId: `lease_${randomUUID()}`, secretId, agentId, ...taskId === undefined ? {} : { taskId }, issuedAt: iso, expiresAt: new Date(ms + ttlMs).toISOString(), uses: 0, maxUses }
    saveStore(teamStateRoot, { version: 1, references: store.references, leases: [...store.leases, lease] })
    return lease
  })
}

export function secretLeaseStatus(lease: SecretLease, now: number = Date.now()): SecretLeaseStatus {
  if (lease.revokedAt !== undefined) return 'revoked'
  if (now >= Date.parse(lease.expiresAt)) return 'expired'
  if (lease.uses >= lease.maxUses) return 'exhausted'
  return 'active'
}

export interface UseSecretLeaseRequest { readonly agentId: string; readonly taskId?: string; readonly now?: number }
export type UseSecretLeaseResult = { readonly ok: true; readonly leaseId: string; readonly secretId: string; readonly name: string; readonly provider: SecretReferenceProvider; readonly reference: string; readonly expiresAt: string; readonly remainingUses: number } | { readonly ok: false; readonly code: SecretBrokerFailureCode; readonly reason: string }
/** Enforcement point: redeem one use of a lease for the bound agent/task. Returns only the locator reference, never a secret value. */
export function useSecretLease(teamStateRoot: string, leaseId: string, request: UseSecretLeaseRequest): UseSecretLeaseResult {
  const input = assertAllowedKeys(request, ['agentId', 'taskId', 'now'], 'secret lease use')
  const agentId = assertActor(input.agentId, 'agentId')
  const taskId = input.taskId === undefined ? undefined : assertActor(input.taskId, 'taskId')
  const { ms } = nowIso(typeof input.now === 'number' ? input.now : undefined)
  return withStoreLock(teamStateRoot, () => {
    const store = loadStore(teamStateRoot)
    const lease = store.leases.find(candidate => candidate.leaseId === leaseId)
    if (lease === undefined) return { ok: false, code: 'LEASE_NOT_FOUND', reason: 'secret lease does not exist for this team' }
    if (lease.agentId !== agentId) return { ok: false, code: 'LEASE_AGENT_MISMATCH', reason: 'secret lease is bound to a different agent' }
    if (lease.taskId !== undefined && lease.taskId !== taskId) return { ok: false, code: 'LEASE_TASK_MISMATCH', reason: 'secret lease is bound to a different task' }
    if (lease.revokedAt !== undefined) return { ok: false, code: 'LEASE_REVOKED', reason: 'secret lease has been revoked' }
    if (ms >= Date.parse(lease.expiresAt)) return { ok: false, code: 'LEASE_EXPIRED', reason: 'secret lease has expired' }
    if (lease.uses >= lease.maxUses) return { ok: false, code: 'LEASE_EXHAUSTED', reason: 'secret lease has no remaining uses' }
    const reference = store.references.find(candidate => candidate.id === lease.secretId)
    if (reference === undefined) return { ok: false, code: 'SECRET_NOT_FOUND', reason: 'secret reference behind this lease no longer exists' }
    const updated: SecretLease = { ...lease, uses: lease.uses + 1 }
    saveStore(teamStateRoot, { version: 1, references: store.references, leases: store.leases.map(candidate => candidate.leaseId === leaseId ? updated : candidate) })
    return { ok: true, leaseId, secretId: updated.secretId, name: reference.name, provider: reference.provider, reference: reference.reference, expiresAt: updated.expiresAt, remainingUses: updated.maxUses - updated.uses }
  })
}

export interface RevokeSecretLeaseOptions { readonly agentId?: string; readonly now?: number }
export function revokeSecretLease(teamStateRoot: string, leaseId: string, options: RevokeSecretLeaseOptions = {}): SecretLease {
  const input = assertAllowedKeys(options, ['agentId', 'now'], 'secret lease revocation')
  const agentId = input.agentId === undefined ? undefined : assertActor(input.agentId, 'agentId')
  const { iso } = nowIso(typeof input.now === 'number' ? input.now : undefined)
  return withStoreLock(teamStateRoot, () => {
    const store = loadStore(teamStateRoot)
    const lease = store.leases.find(candidate => candidate.leaseId === leaseId)
    if (lease === undefined) throw new SecretBrokerError('LEASE_NOT_FOUND', 'secret lease does not exist for this team')
    if (agentId !== undefined && lease.agentId !== agentId) throw new SecretBrokerError('LEASE_AGENT_MISMATCH', 'secret lease is bound to a different agent')
    if (lease.revokedAt !== undefined) return lease
    const revoked: SecretLease = { ...lease, revokedAt: iso }
    saveStore(teamStateRoot, { version: 1, references: store.references, leases: store.leases.map(candidate => candidate.leaseId === leaseId ? revoked : candidate) })
    return revoked
  })
}

export interface SecretLeaseSummary { readonly references: number; readonly leases: number; readonly active: number; readonly expired: number; readonly revoked: number; readonly exhausted: number; readonly plaintextValuesStored: false }
export function summarizeSecretStore(teamStateRoot: string, now: number = Date.now()): SecretLeaseSummary {
  const store = loadStore(teamStateRoot); const counts: Record<SecretLeaseStatus, number> = { active: 0, expired: 0, revoked: 0, exhausted: 0 }
  for (const lease of store.leases) counts[secretLeaseStatus(lease, now)] += 1
  return { references: store.references.length, leases: store.leases.length, active: counts.active, expired: counts.expired, revoked: counts.revoked, exhausted: counts.exhausted, plaintextValuesStored: false }
}

export interface SecretLeasePublicView extends Omit<SecretLease, 'secretId'> { readonly secretId: string; readonly status: SecretLeaseStatus }
/** List lease metadata and computed status. Reference locators are not included in listings. */
export function listSecretLeases(teamStateRoot: string, options: { now?: number } = {}): { readonly references: readonly { id: string; name: string; provider: SecretReferenceProvider; createdAt: string }[]; readonly leases: readonly SecretLeasePublicView[] } {
  const now = options.now ?? Date.now(); const store = loadStore(teamStateRoot)
  return { references: store.references.map(({ id, name, provider, createdAt }) => ({ id, name, provider, createdAt })), leases: store.leases.map(lease => ({ ...lease, status: secretLeaseStatus(lease, now) })) }
}
