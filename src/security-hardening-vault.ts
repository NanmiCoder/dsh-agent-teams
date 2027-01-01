/** Encrypted team secret vault and execution-boundary redemption broker.
 *
 * At rest the vault stores AES-256-GCM ciphertext only; the 256-bit key lives outside the
 * state root (a host-protected key file or an operator-supplied environment variable).
 * Plaintext exists only transiently in memory while placing a secret or redeeming a lease,
 * and is handed only to the execution-boundary consumer callback. Every returned value is
 * scrubbed of the redeemed plaintext before it leaves this module.
 */
import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { userInfo } from 'node:os'
import { readSecretStore, revokeSecretLease, secretLeaseStatus, useSecretLease as useBrokerLease, type SecretReferenceProvider, type UseSecretLeaseResult } from './security-hardening-secrets.ts'

export const VAULT_VERSION = 1
export const VAULT_FILE = 'vault.json'
export const VAULT_ALGORITHM = 'aes-256-gcm'
export const VAULT_STORE_NAME = 'agent-teams'
export const MAX_VAULT_VALUE_BYTES = 65_536
export const MAX_VAULT_ENTRIES = 500
const VAULT_LOCK_FILE = '.vault.lock'
const VAULT_LOCK_STALE_MS = 10_000
const VAULT_LOCK_TIMEOUT_MS = 3_000
const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const ENV_VAR = /^[A-Z_][A-Z0-9_]{0,127}$/
const VAULT_REFERENCE = /^vault:\/\/agent-teams\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})#([1-9][0-9]{0,8})$/

export type VaultErrorCode =
  | 'VAULT_KEY_UNAVAILABLE' | 'VAULT_KEY_INVALID' | 'VAULT_KEY_UNPROTECTED' | 'VAULT_KEY_MISMATCH'
  | 'VAULT_INVALID_REQUEST' | 'VAULT_SECRET_EXISTS' | 'VAULT_SECRET_NOT_FOUND' | 'VAULT_LIMIT_REACHED'
  | 'VAULT_CORRUPT' | 'VAULT_REFERENCE_UNSUPPORTED' | 'VAULT_DECRYPT_FAILED' | 'VAULT_LOCK_UNAVAILABLE'
export class VaultError extends Error {
  readonly code: VaultErrorCode
  constructor(code: VaultErrorCode, message: string) { super(message); this.name = 'AgentTeamsVaultError'; this.code = code }
}

export interface VaultKeyProvider {
  readonly keyId: string
  /** Human-readable provenance of where the key lives (never the key itself). */
  readonly source: string
  getKey(): Buffer
}

export interface VaultFileKeyProviderOptions {
  readonly keyFile: string
  /** Defaults to process.platform. 'win32' applies a current-user-only DACL with icacls; POSIX requires mode 0600. */
  readonly platform?: NodeJS.Platform
  /** Override the account used for the Windows DACL (defaults to the current user). */
  readonly windowsAccount?: string
  /** Timeout for the icacls call. */
  readonly aclTimeoutMs?: number
}

function restrictWindowsFileAcl(keyFile: string, account: string, timeoutMs: number): void {
  const result = spawnSync('icacls', [keyFile, '/inheritance:r', '/grant:r', `${account}:F`, '/remove:g', 'Everyone', 'BUILTIN\\Users'], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
  if (result.error !== undefined || result.status !== 0) {
    // /remove:g on an account that is not present can be noisy on some systems; retry with the minimal restriction only.
    const minimal = spawnSync('icacls', [keyFile, '/inheritance:r', '/grant:r', `${account}:F`], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
    if (minimal.error !== undefined || minimal.status !== 0) {
      throw new VaultError('VAULT_KEY_UNPROTECTED', `cannot restrict the vault key file ACL to ${account}: ${(minimal.error?.message ?? minimal.stderr ?? result.stderr ?? 'icacls failed').toString().trim().slice(0, 200)}`)
    }
  }
}

/**
 * Pure parser for real `icacls <keyFile>` output. Exported for regression tests: Windows prints
 * the echoed path and the first ACE on one line (`<path> DOMAIN\user:(F)`). Returns true only
 * when at least one ACE is present, every ACE is granted to exactly `account`, and no ACE
 * carries the inherited `(I)` flag. Anything unparseable fails closed.
 */
export function windowsAclRestrictedToAccount(out: string, keyFile: string, account: string): boolean {
  const lines = out.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  // Real icacls output puts the file path and the first ACE on the same line
  // (`<path> DOMAIN\user:(F)`); any further ACEs are continuation lines. Strip the
  // echoed path before parsing principal + flag groups. The summary line has no
  // `principal:(FLAGS)` tail and is ignored.
  const prefix = keyFile.toLowerCase()
  const aces: { principal: string; flags: string }[] = []
  for (const line of lines) {
    if (/^Successfully processed/i.test(line)) continue
    let rest = line
    if (rest.toLowerCase().startsWith(prefix)) rest = rest.slice(keyFile.length).trim()
    const match = /^(.+?):((?:\([^)]*\))+)$/.exec(rest)
    if (match === null) continue
    aces.push({ principal: (match[1] ?? '').trim(), flags: match[2] ?? '' })
  }
  if (aces.length === 0) return false
  const lowerAccount = account.toLowerCase()
  // Only the expected principal, and no inherited ACE: the DACL must be protected
  // (inheritance removed) and granted solely to the operator account.
  return aces.every(ace => ace.principal.toLowerCase() === lowerAccount) && aces.every(ace => !/\(I\)/i.test(ace.flags))
}

function verifyWindowsFileAcl(keyFile: string, account: string, timeoutMs: number): boolean {
  const result = spawnSync('icacls', [keyFile], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
  if (result.error !== undefined || result.status !== 0) return false
  return windowsAclRestrictedToAccount(String(result.stdout ?? ''), keyFile, account)
}

/**
 * Key file provider. On first use a random 32-byte key is created with exclusive-create (0600)
 * and, on Windows, immediately restricted with icacls to the current user only. If that
 * protection cannot be established the just-created file is deleted and the provider fails closed.
 */
export function createFileVaultKeyProvider(options: VaultFileKeyProviderOptions): VaultKeyProvider {
  const platform = options.platform ?? process.platform
  const timeoutMs = options.aclTimeoutMs ?? 10_000
  let account = options.windowsAccount ?? `${process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\` : ''}${process.env.USERNAME ?? userInfo().username}`
  if (platform === 'win32' && account.trim() === '') throw new VaultError('VAULT_KEY_UNAVAILABLE', 'cannot determine the current Windows account for the vault key ACL')
  const keyFile = options.keyFile
  const keyId = `file-${randomUUID().slice(0, 8)}`
  return {
    keyId, source: `file:${keyFile}`,
    getKey(): Buffer {
      let created = false
      try {
        mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
        if (!existsSync(keyFile)) {
          const generated = randomBytes(32).toString('hex') + '\n'
          try { writeFileSync(keyFile, generated, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); created = true }
          catch (error: unknown) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        }
        const stat = lstatSync(keyFile)
        if (!stat.isFile() || stat.isSymbolicLink()) throw new VaultError('VAULT_KEY_UNPROTECTED', 'vault key path must be a regular file (symlinks are refused)')
        if (platform === 'win32') {
          try { restrictWindowsFileAcl(keyFile, account, timeoutMs) } catch (error: unknown) {
            if (created) { try { rmSync(keyFile, { force: true }) } catch { /* best-effort cleanup */ } created = false }
            throw error
          }
          if (!verifyWindowsFileAcl(keyFile, account, timeoutMs)) {
            if (created) { try { rmSync(keyFile, { force: true }) } catch { /* best-effort cleanup */ } created = false }
            throw new VaultError('VAULT_KEY_UNPROTECTED', `vault key file ACL is not restricted to ${account} alone`)
          }
        } else {
          if ((stat.mode & 0o077) !== 0) throw new VaultError('VAULT_KEY_UNPROTECTED', 'vault key file permissions are wider than 0600; refusing to use it')
          try { chmodSync(keyFile, 0o600) } catch { /* mode already verified */ }
        }
        const text = readFileSync(keyFile, 'utf8').trim()
        if (!/^[0-9a-f]{64}$/i.test(text)) throw new VaultError('VAULT_KEY_INVALID', 'vault key file must contain exactly 64 hex characters (32 bytes)')
        return Buffer.from(text, 'hex')
      } catch (error: unknown) {
        if (error instanceof VaultError) throw error
        throw new VaultError('VAULT_KEY_UNAVAILABLE', `vault key file is unavailable: ${error instanceof Error ? error.message.slice(0, 160) : 'unknown error'}`)
      }
    },
  }
}

/** Key from an operator-provided environment variable containing 64 hex characters or base64 for 32 bytes. */
export function createEnvVaultKeyProvider(envVar: string, env: NodeJS.ProcessEnv = process.env): VaultKeyProvider {
  if (!ENV_VAR.test(envVar)) throw new VaultError('VAULT_INVALID_REQUEST', 'vault key environment variable name is invalid')
  return {
    keyId: `env-${envVar}`, source: `env:${envVar}`,
    getKey(): Buffer {
      const raw = env[envVar]
      if (typeof raw !== 'string' || raw.trim() === '') throw new VaultError('VAULT_KEY_UNAVAILABLE', `vault key environment variable ${envVar} is not set`)
      const text = raw.trim()
      let key: Buffer | undefined
      if (/^[0-9a-f]{64}$/i.test(text)) key = Buffer.from(text, 'hex')
      else { try { const decoded = Buffer.from(text, 'base64'); if (decoded.length === 32) key = decoded } catch { /* invalid */ } }
      if (key === undefined || key.length !== 32) throw new VaultError('VAULT_KEY_INVALID', `vault key in ${envVar} must be 32 bytes as 64 hex characters or base64`)
      return key
    },
  }
}

/** In-memory key provider for tests and embedding hosts that supply their own key. */
export function createMemoryVaultKeyProvider(key: Buffer, keyId = 'memory-key'): VaultKeyProvider {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new VaultError('VAULT_KEY_INVALID', 'in-memory vault key must be exactly 32 bytes')
  const copy = Buffer.from(key)
  return { keyId, source: 'memory', getKey(): Buffer { return Buffer.from(copy) } }
}

export interface VaultEntry {
  readonly name: string
  readonly version: number
  readonly keyId: string
  readonly algorithm: 'aes-256-gcm'
  readonly iv: string
  readonly ciphertext: string
  readonly tag: string
  readonly bytes: number
  readonly createdAt: string
  readonly updatedAt: string
}
export interface VaultFile { readonly version: 1; readonly entries: readonly VaultEntry[] }
export interface VaultSecretMetadata { readonly name: string; readonly version: number; readonly keyId: string; readonly algorithm: 'aes-256-gcm'; readonly bytes: number; readonly createdAt: string; readonly updatedAt: string }

export function vaultStorePath(teamStateRoot: string): string { return join(teamStateRoot, 'security-vault', VAULT_FILE) }
export function vaultStoreDir(teamStateRoot: string): string { return join(teamStateRoot, 'security-vault') }

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

function withVaultLock<T>(teamStateRoot: string, action: () => T): T {
  const directory = vaultStoreDir(teamStateRoot)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try { chmodSync(directory, 0o700) } catch { /* best effort on platforms without POSIX modes */ }
  const lockPath = join(directory, VAULT_LOCK_FILE)
  const started = Date.now()
  let fd: number | undefined
  for (;;) {
    try { fd = openSync(lockPath, 'wx', 0o600); break } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try { if (Date.now() - statSync(lockPath).mtimeMs > VAULT_LOCK_STALE_MS) { rmSync(lockPath, { force: true }); continue } } catch { continue }
      if (Date.now() - started > VAULT_LOCK_TIMEOUT_MS) throw new VaultError('VAULT_LOCK_UNAVAILABLE', 'vault lock is unavailable; refusing concurrent vault access')
      sleepSync(15)
    }
  }
  try {
    try { writeFileSync(fd, `${process.pid}\n`) } catch { /* descriptor ownership is the lock */ }
    return action()
  } finally {
    try { closeSync(fd) } catch { /* already closed */ }
    try { rmSync(lockPath, { force: true }) } catch { /* best effort */ }
  }
}

function readVaultUnlocked(teamStateRoot: string): VaultFile {
  const file = vaultStorePath(teamStateRoot)
  if (!existsSync(file)) return { version: 1, entries: [] }
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { throw new VaultError('VAULT_CORRUPT', 'vault store is not valid JSON') }
  if (parsed === null || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 || !Array.isArray((parsed as { entries?: unknown }).entries)) throw new VaultError('VAULT_CORRUPT', 'vault store does not have the v1 shape')
  for (const entry of (parsed as VaultFile).entries) {
    const e = entry as unknown as Record<string, unknown>
    if (typeof e.name !== 'string' || typeof e.version !== 'number' || typeof e.iv !== 'string' || typeof e.ciphertext !== 'string' || typeof e.tag !== 'string' || typeof e.keyId !== 'string' || e.algorithm !== VAULT_ALGORITHM) throw new VaultError('VAULT_CORRUPT', 'vault store contains a malformed entry')
  }
  return parsed as VaultFile
}

function writeVaultUnlocked(teamStateRoot: string, vault: VaultFile): void {
  const file = vaultStorePath(teamStateRoot)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(vault)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(temporary, 0o600) } catch { /* best effort */ }
    renameSync(temporary, file)
  } catch (error: unknown) {
    try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

function metadataOf(entry: VaultEntry): VaultSecretMetadata {
  return { name: entry.name, version: entry.version, keyId: entry.keyId, algorithm: entry.algorithm, bytes: entry.bytes, createdAt: entry.createdAt, updatedAt: entry.updatedAt }
}

function aadFor(name: string, version: number): Buffer { return Buffer.from(`agent-teams-vault:v1:${name}:${version}`, 'utf8') }

/** Store a new (encrypted) version of a secret. Returns metadata only; the plaintext is never persisted. */
export function putVaultSecret(teamStateRoot: string, keyProvider: VaultKeyProvider, request: { readonly name: string; readonly value: string; readonly now?: number }): VaultSecretMetadata {
  if (request === null || typeof request !== 'object') throw new VaultError('VAULT_INVALID_REQUEST', 'vault secret request must be an object')
  for (const key of Object.keys(request)) if (!['name', 'value', 'now'].includes(key)) throw new VaultError('VAULT_INVALID_REQUEST', `unexpected field "${key}" in vault secret request; only name and value are accepted`)
  const { name, value } = request
  if (typeof name !== 'string' || !SECRET_NAME.test(name)) throw new VaultError('VAULT_INVALID_REQUEST', 'vault secret name must match [A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
  if (typeof value !== 'string' || value.length === 0) throw new VaultError('VAULT_INVALID_REQUEST', 'vault secret value must be a non-empty string')
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes > MAX_VAULT_VALUE_BYTES) throw new VaultError('VAULT_INVALID_REQUEST', `vault secret value exceeds ${MAX_VAULT_VALUE_BYTES} bytes`)
  if (keyProvider === undefined || typeof keyProvider.getKey !== 'function') throw new VaultError('VAULT_KEY_UNAVAILABLE', 'a vault key provider is required to store secrets')
  const key = keyProvider.getKey()
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new VaultError('VAULT_KEY_INVALID', 'vault key provider must return exactly 32 bytes')
  return withVaultLock(teamStateRoot, () => {
    const vault = readVaultUnlocked(teamStateRoot)
    if (vault.entries.length >= MAX_VAULT_ENTRIES) throw new VaultError('VAULT_LIMIT_REACHED', `at most ${MAX_VAULT_ENTRIES} vault secret versions may be stored per team`)
    const version = vault.entries.filter(entry => entry.name === name).reduce((max, entry) => Math.max(max, entry.version), 0) + 1
    const iv = randomBytes(12)
    const cipher = createCipheriv(VAULT_ALGORITHM, key, iv)
    cipher.setAAD(aadFor(name, version))
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const iso = new Date(request.now ?? Date.now()).toISOString()
    const entry: VaultEntry = { name, version, keyId: keyProvider.keyId, algorithm: VAULT_ALGORITHM, iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: tag.toString('base64'), bytes, createdAt: iso, updatedAt: iso }
    writeVaultUnlocked(teamStateRoot, { version: 1, entries: [...vault.entries, entry] })
    return metadataOf(entry)
  })
}

export function listVaultSecrets(teamStateRoot: string): readonly VaultSecretMetadata[] {
  return readVaultUnlocked(teamStateRoot).entries.map(metadataOf)
}

/** Delete every version of a named secret. Returns the number of removed versions. */
export function deleteVaultSecret(teamStateRoot: string, name: string): number {
  if (typeof name !== 'string' || !SECRET_NAME.test(name)) throw new VaultError('VAULT_INVALID_REQUEST', 'vault secret name is invalid')
  return withVaultLock(teamStateRoot, () => {
    const vault = readVaultUnlocked(teamStateRoot)
    const kept = vault.entries.filter(entry => entry.name !== name)
    const removed = vault.entries.length - kept.length
    if (removed > 0) writeVaultUnlocked(teamStateRoot, { version: 1, entries: kept })
    return removed
  })
}

/** Delete one specific version of a secret (used to roll back a hardened-store write whose audit record could not be persisted). */
export function deleteVaultSecretVersion(teamStateRoot: string, name: string, version: number): boolean {
  if (typeof name !== 'string' || !SECRET_NAME.test(name) || !Number.isSafeInteger(version) || version < 1) throw new VaultError('VAULT_INVALID_REQUEST', 'vault secret name or version is invalid')
  return withVaultLock(teamStateRoot, () => {
    const vault = readVaultUnlocked(teamStateRoot)
    const kept = vault.entries.filter(entry => !(entry.name === name && entry.version === version))
    if (kept.length === vault.entries.length) return false
    writeVaultUnlocked(teamStateRoot, { version: 1, entries: kept })
    return true
  })
}

export type VaultResolution = { readonly ok: true; readonly name: string; readonly version: number; readonly value: string; readonly keyId: string } | { readonly ok: false; readonly code: 'VAULT_REFERENCE_UNSUPPORTED' | 'VAULT_SECRET_NOT_FOUND' | 'VAULT_KEY_MISMATCH' | 'VAULT_DECRYPT_FAILED' | 'VAULT_CORRUPT' | 'VAULT_KEY_UNAVAILABLE'; readonly reason: string }

/** Decrypt one pinned vault reference. The plaintext is returned only to the calling execution-boundary resolver. */
export function resolveVaultReference(teamStateRoot: string, keyProvider: VaultKeyProvider | undefined, reference: string): VaultResolution {
  const match = typeof reference === 'string' ? VAULT_REFERENCE.exec(reference) : null
  if (match === null) return { ok: false, code: 'VAULT_REFERENCE_UNSUPPORTED', reason: 'only vault://agent-teams/<name>#<positive-version> references are resolvable by this vault' }
  const name = match[1] as string
  const version = Number(match[2])
  let vault: VaultFile
  try { vault = readVaultUnlocked(teamStateRoot) } catch (error: unknown) { return { ok: false, code: 'VAULT_CORRUPT', reason: error instanceof VaultError ? error.message : 'vault store cannot be read' } }
  const entry = vault.entries.find(candidate => candidate.name === name && candidate.version === version)
  if (entry === undefined) return { ok: false, code: 'VAULT_SECRET_NOT_FOUND', reason: `no vault entry for ${name} version ${version}` }
  if (keyProvider === undefined) return { ok: false, code: 'VAULT_KEY_UNAVAILABLE', reason: 'no vault key provider is configured' }
  let key: Buffer
  try { key = keyProvider.getKey() } catch (error: unknown) { return { ok: false, code: 'VAULT_KEY_UNAVAILABLE', reason: error instanceof VaultError ? error.message : 'vault key is unavailable' } }
  if (!Buffer.isBuffer(key) || key.length !== 32) return { ok: false, code: 'VAULT_KEY_UNAVAILABLE', reason: 'vault key provider returned an invalid key' }
  if (keyProvider.keyId !== entry.keyId) return { ok: false, code: 'VAULT_KEY_MISMATCH', reason: `vault entry was sealed with key id "${entry.keyId}", but the active provider is "${keyProvider.keyId}"` }
  try {
    const decipher = createDecipheriv(VAULT_ALGORITHM, key, Buffer.from(entry.iv, 'base64'))
    decipher.setAAD(aadFor(entry.name, entry.version))
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'))
    const plaintext = Buffer.concat([decipher.update(Buffer.from(entry.ciphertext, 'base64')), decipher.final()]).toString('utf8')
    return { ok: true, name: entry.name, version: entry.version, value: plaintext, keyId: entry.keyId }
  } catch { return { ok: false, code: 'VAULT_DECRYPT_FAILED', reason: 'vault entry failed authentication (wrong key, tampered ciphertext or mismatched version)' } }
}

export interface SecretLocator { readonly provider: SecretReferenceProvider; readonly reference: string; readonly name?: string }
export interface SecretResolutionDeps {
  /** Team state root; required to resolve provider "vault" locators. */
  readonly teamRoot?: string
  readonly keyProvider?: VaultKeyProvider
  readonly env?: NodeJS.ProcessEnv
  /** Host keychain/credential-store adapter. It is called only at redemption time; its return value is treated as plaintext. */
  readonly hostResolver?: (reference: string) => string | undefined | Promise<string | undefined>
}
export type SecretValueResolution = { readonly ok: true; readonly value: string; readonly provider: SecretReferenceProvider } | { readonly ok: false; readonly code: string; readonly reason: string }

/** Resolve a locator to plaintext for the execution boundary only. Never log or return the value to a model. */
export async function resolveSecretLocator(locator: SecretLocator, deps: SecretResolutionDeps): Promise<SecretValueResolution> {
  const { provider, reference } = locator
  if (provider === 'env') {
    const env = deps.env ?? process.env
    const value = env[reference]
    if (typeof value !== 'string' || value.length === 0) return { ok: false, code: 'SECRET_VALUE_UNAVAILABLE', reason: `environment variable ${reference} is not set` }
    return { ok: true, value, provider }
  }
  if (provider === 'host') {
    if (deps.hostResolver === undefined) return { ok: false, code: 'SECRET_RESOLVER_UNAVAILABLE', reason: 'host secret provider requires a mounted hostResolver adapter; none is configured' }
    try {
      const value = await deps.hostResolver(reference)
      if (typeof value !== 'string' || value.length === 0) return { ok: false, code: 'SECRET_VALUE_UNAVAILABLE', reason: `host resolver returned no value for ${reference}` }
      return { ok: true, value, provider }
    } catch (error: unknown) { return { ok: false, code: 'SECRET_RESOLVER_FAILED', reason: `host resolver failed: ${String(error instanceof Error ? error.message : error).slice(0, 160)}` } }
  }
  if (provider === 'vault') {
    if (deps.teamRoot === undefined) return { ok: false, code: 'VAULT_STATE_ROOT_REQUIRED', reason: 'resolving a vault locator requires the team state root (use createExecutionSecretBroker or pass teamRoot)' }
    const resolved = resolveVaultReference(deps.teamRoot, deps.keyProvider, reference)
    return resolved.ok ? { ok: true, value: resolved.value, provider } : { ok: false, code: resolved.code, reason: resolved.reason }
  }
  return { ok: false, code: 'SECRET_PROVIDER_UNSUPPORTED', reason: 'opaque references require an external resolver adapter that this broker does not implement' }
}

/** Replace every occurrence of known plaintext secrets in a returned value. Defensive scrub for execution-boundary results. */
export function scrubSecretValues<T>(value: T, secrets: readonly string[], depth = 0): T {
  if (depth > 12) return value
  if (typeof value === 'string') {
    let out: string = value as unknown as string
    for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join('[REDACTED]')
    return out as unknown as T
  }
  if (Array.isArray(value)) return value.map(item => scrubSecretValues(item, secrets, depth + 1)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[scrubSecretValues(key, secrets, depth + 1)] = scrubSecretValues(item, secrets, depth + 1)
    return out as T
  }
  return value
}

export interface ExecutionSecretBrokerDeps extends SecretResolutionDeps {
  readonly teamRoot: string
  /** Optional lease redemption hook (the runtime routes this through its audited useSecretLease). */
  readonly useLease?: (leaseId: string, request: { agentId: string; taskId?: string; now?: number }) => UseSecretLeaseResult
}
export interface WithSecretRequest { readonly leaseId: string; readonly agentId: string; readonly taskId?: string; readonly now?: number }
export type ExecutionSecretResult<T> = { readonly ok: true; readonly value: T; readonly scrubbed: boolean; readonly secretName: string } | { readonly ok: false; readonly code: string; readonly reason: string }

export interface ExecutionSecretBroker {
  withSecret<T>(request: WithSecretRequest, consumer: (value: string, info: { readonly name: string; readonly leaseId: string }) => T | Promise<T>): Promise<ExecutionSecretResult<T>>
  withSecretEnv<T>(request: { readonly agentId: string; readonly taskId?: string; readonly now?: number; readonly bindings: readonly { readonly leaseId: string; readonly envVar: string }[] }, consumer: (env: Readonly<Record<string, string>>, info: { readonly names: readonly string[] }) => T | Promise<T>): Promise<ExecutionSecretResult<T>>
}

/**
 * Execution-boundary broker: redeems a single-use, TTL-bound, agent/task-bound lease,
 * resolves the locator, invokes the consumer with the plaintext in memory only, and scrubs
 * the consumer's return value (and any thrown message) of the plaintext before returning.
 */
export function createExecutionSecretBroker(deps: ExecutionSecretBrokerDeps): ExecutionSecretBroker {
  const redeem = deps.useLease ?? ((leaseId, request) => useBrokerLease(deps.teamRoot, leaseId, request))
  const resolve = async (locator: SecretLocator): Promise<SecretValueResolution> => {
    if (locator.provider === 'vault') {
      const resolved = resolveVaultReference(deps.teamRoot, deps.keyProvider, locator.reference)
      return resolved.ok ? { ok: true, value: resolved.value, provider: 'vault' } : { ok: false, code: resolved.code, reason: resolved.reason }
    }
    return resolveSecretLocator(locator, deps)
  }
  const scrubResult = <T>(result: T, secrets: readonly string[]): { value: T; scrubbed: boolean } => {
    const value = scrubSecretValues(result, secrets)
    let scrubbed = false
    try { scrubbed = JSON.stringify(value) !== JSON.stringify(result) } catch { scrubbed = true }
    return { value, scrubbed }
  }
  return {
    async withSecret<T>(request: WithSecretRequest, consumer: (value: string, info: { readonly name: string; readonly leaseId: string }) => T | Promise<T>): Promise<ExecutionSecretResult<T>> {
      if (request === null || typeof request !== 'object' || typeof request.leaseId !== 'string' || typeof request.agentId !== 'string') return { ok: false, code: 'INVALID_REQUEST', reason: 'withSecret requires leaseId and agentId' }
      let lease: UseSecretLeaseResult
      try { lease = redeem(request.leaseId, { agentId: request.agentId, ...request.taskId === undefined ? {} : { taskId: request.taskId }, ...request.now === undefined ? {} : { now: request.now } }) }
      catch (error: unknown) { return { ok: false, code: 'LEASE_STORE_UNAVAILABLE', reason: String(error instanceof Error ? error.message : error).slice(0, 200) } }
      if (!lease.ok) return { ok: false, code: lease.code, reason: lease.reason }
      const locator: SecretLocator = { provider: lease.provider, reference: lease.reference, name: lease.name }
      const resolved = await resolve(locator)
      if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason }
      const secrets = [resolved.value]
      let output: T
      try { output = await consumer(resolved.value, { name: lease.name, leaseId: lease.leaseId }) }
      catch (error: unknown) {
        const message = String(error instanceof Error ? error.message : error)
        return { ok: false, code: 'SECRET_CONSUMER_FAILED', reason: scrubSecretValues(message, secrets).slice(0, 400) }
      }
      const cleaned = scrubResult(output, secrets)
      return { ok: true, value: cleaned.value, scrubbed: cleaned.scrubbed, secretName: lease.name }
    },
    async withSecretEnv<T>(request: { readonly agentId: string; readonly taskId?: string; readonly now?: number; readonly bindings: readonly { readonly leaseId: string; readonly envVar: string }[] }, consumer: (env: Readonly<Record<string, string>>, info: { readonly names: readonly string[] }) => T | Promise<T>): Promise<ExecutionSecretResult<T>> {
      if (request === null || typeof request !== 'object' || typeof request.agentId !== 'string' || !Array.isArray(request.bindings) || request.bindings.length === 0) return { ok: false, code: 'INVALID_REQUEST', reason: 'withSecretEnv requires agentId and at least one binding' }
      const env: Record<string, string> = {}
      const values: string[] = []
      const names: string[] = []
      for (const binding of request.bindings) {
        if (binding === null || typeof binding !== 'object' || typeof binding.leaseId !== 'string' || typeof binding.envVar !== 'string' || !ENV_VAR.test(binding.envVar)) return { ok: false, code: 'INVALID_REQUEST', reason: 'each binding requires a leaseId and a valid uppercase environment variable name' }
        if (Object.prototype.hasOwnProperty.call(env, binding.envVar)) return { ok: false, code: 'INVALID_REQUEST', reason: `duplicate environment variable binding ${binding.envVar}` }
        let lease: UseSecretLeaseResult
        try { lease = redeem(binding.leaseId, { agentId: request.agentId, ...request.taskId === undefined ? {} : { taskId: request.taskId }, ...request.now === undefined ? {} : { now: request.now } }) }
        catch (error: unknown) { return { ok: false, code: 'LEASE_STORE_UNAVAILABLE', reason: String(error instanceof Error ? error.message : error).slice(0, 200) } }
        if (!lease.ok) return { ok: false, code: lease.code, reason: lease.reason }
        const resolved = await resolve({ provider: lease.provider, reference: lease.reference, name: lease.name })
        if (!resolved.ok) return { ok: false, code: resolved.code, reason: resolved.reason }
        env[binding.envVar] = resolved.value
        values.push(resolved.value)
        names.push(lease.name)
      }
      const frozen = Object.freeze(env)
      let output: T
      try { output = await consumer(frozen, { names }) }
      catch (error: unknown) {
        const message = String(error instanceof Error ? error.message : error)
        return { ok: false, code: 'SECRET_CONSUMER_FAILED', reason: scrubSecretValues(message, values).slice(0, 400) }
      }
      const cleaned = scrubResult(output, values)
      return { ok: true, value: cleaned.value, scrubbed: cleaned.scrubbed, secretName: names.join(',') || '(none)' }
    },
  }
}

/** Summurize active leases without exposing references. */
export function activeLeaseIds(teamStateRoot: string, now = Date.now()): readonly string[] {
  const store = readSecretStore(teamStateRoot)
  return store.leases.filter(lease => secretLeaseStatus(lease, now) === 'active').map(lease => lease.leaseId)
}

/** Best-effort revoke of every still-active lease; returns the revoked lease ids. */
export function revokeAllActiveLeases(teamStateRoot: string, options: { reason?: string; now?: number; actor?: string } = {}): readonly string[] {
  const revoked: string[] = []
  for (const leaseId of activeLeaseIds(teamStateRoot, options.now ?? Date.now())) {
    try { revokeSecretLease(teamStateRoot, leaseId, options.now === undefined ? {} : { now: options.now }); revoked.push(leaseId) } catch { /* report only leases actually revoked */ }
  }
  return revoked
}

export const VAULT_LIMITATIONS: readonly string[] = [
  'The vault encrypts values at rest with AES-256-GCM. Anyone who can read both the vault file and the host-protected key file (or environment of the host process) can decrypt them; encryption at rest is not a boundary against a fully compromised host account.',
  'Plaintext is present in host process memory during put/redeem and in the consumer execution boundary (for example a child-process environment). It is never written to the vault file, secret lease store or audit log by this module.',
  'Windows key-file protection uses icacls to restrict the DACL to the current user; administrators and SYSTEM can still take ownership. POSIX protection relies on file mode 0600.',
  'Execution-boundary scrubbing only removes exact plaintext occurrences (and base64/JSON-escaped forms are not detected) from the consumer return value. Consumers must not log or echo secrets; a secret transformed by the consumer cannot be scrubbed.',
  'Only vault://agent-teams/<name>#<version> references and environment/host-resolver/custom consumer adapters are implemented here. Opaque ref:// locators fail closed until a host adapter resolves them.',
]
