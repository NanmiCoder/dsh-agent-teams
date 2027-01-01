import { type SecretReferenceProvider, type UseSecretLeaseResult } from './security-hardening-secrets.ts';
export declare const VAULT_VERSION = 1;
export declare const VAULT_FILE = "vault.json";
export declare const VAULT_ALGORITHM = "aes-256-gcm";
export declare const VAULT_STORE_NAME = "agent-teams";
export declare const MAX_VAULT_VALUE_BYTES = 65536;
export declare const MAX_VAULT_ENTRIES = 500;
export type VaultErrorCode = 'VAULT_KEY_UNAVAILABLE' | 'VAULT_KEY_INVALID' | 'VAULT_KEY_UNPROTECTED' | 'VAULT_KEY_MISMATCH' | 'VAULT_INVALID_REQUEST' | 'VAULT_SECRET_EXISTS' | 'VAULT_SECRET_NOT_FOUND' | 'VAULT_LIMIT_REACHED' | 'VAULT_CORRUPT' | 'VAULT_REFERENCE_UNSUPPORTED' | 'VAULT_DECRYPT_FAILED' | 'VAULT_LOCK_UNAVAILABLE';
export declare class VaultError extends Error {
    readonly code: VaultErrorCode;
    constructor(code: VaultErrorCode, message: string);
}
export interface VaultKeyProvider {
    readonly keyId: string;
    /** Human-readable provenance of where the key lives (never the key itself). */
    readonly source: string;
    getKey(): Buffer;
}
export interface VaultFileKeyProviderOptions {
    readonly keyFile: string;
    /** Defaults to process.platform. 'win32' applies a current-user-only DACL with icacls; POSIX requires mode 0600. */
    readonly platform?: NodeJS.Platform;
    /** Override the account used for the Windows DACL (defaults to the current user). */
    readonly windowsAccount?: string;
    /** Timeout for the icacls call. */
    readonly aclTimeoutMs?: number;
}
/**
 * Pure parser for real `icacls <keyFile>` output. Exported for regression tests: Windows prints
 * the echoed path and the first ACE on one line (`<path> DOMAIN\user:(F)`). Returns true only
 * when at least one ACE is present, every ACE is granted to exactly `account`, and no ACE
 * carries the inherited `(I)` flag. Anything unparseable fails closed.
 */
export declare function windowsAclRestrictedToAccount(out: string, keyFile: string, account: string): boolean;
/**
 * Key file provider. On first use a random 32-byte key is created with exclusive-create (0600)
 * and, on Windows, immediately restricted with icacls to the current user only. If that
 * protection cannot be established the just-created file is deleted and the provider fails closed.
 */
export declare function createFileVaultKeyProvider(options: VaultFileKeyProviderOptions): VaultKeyProvider;
/** Key from an operator-provided environment variable containing 64 hex characters or base64 for 32 bytes. */
export declare function createEnvVaultKeyProvider(envVar: string, env?: NodeJS.ProcessEnv): VaultKeyProvider;
/** In-memory key provider for tests and embedding hosts that supply their own key. */
export declare function createMemoryVaultKeyProvider(key: Buffer, keyId?: string): VaultKeyProvider;
export interface VaultEntry {
    readonly name: string;
    readonly version: number;
    readonly keyId: string;
    readonly algorithm: 'aes-256-gcm';
    readonly iv: string;
    readonly ciphertext: string;
    readonly tag: string;
    readonly bytes: number;
    readonly createdAt: string;
    readonly updatedAt: string;
}
export interface VaultFile {
    readonly version: 1;
    readonly entries: readonly VaultEntry[];
}
export interface VaultSecretMetadata {
    readonly name: string;
    readonly version: number;
    readonly keyId: string;
    readonly algorithm: 'aes-256-gcm';
    readonly bytes: number;
    readonly createdAt: string;
    readonly updatedAt: string;
}
export declare function vaultStorePath(teamStateRoot: string): string;
export declare function vaultStoreDir(teamStateRoot: string): string;
/** Store a new (encrypted) version of a secret. Returns metadata only; the plaintext is never persisted. */
export declare function putVaultSecret(teamStateRoot: string, keyProvider: VaultKeyProvider, request: {
    readonly name: string;
    readonly value: string;
    readonly now?: number;
}): VaultSecretMetadata;
export declare function listVaultSecrets(teamStateRoot: string): readonly VaultSecretMetadata[];
/** Delete every version of a named secret. Returns the number of removed versions. */
export declare function deleteVaultSecret(teamStateRoot: string, name: string): number;
/** Delete one specific version of a secret (used to roll back a hardened-store write whose audit record could not be persisted). */
export declare function deleteVaultSecretVersion(teamStateRoot: string, name: string, version: number): boolean;
export type VaultResolution = {
    readonly ok: true;
    readonly name: string;
    readonly version: number;
    readonly value: string;
    readonly keyId: string;
} | {
    readonly ok: false;
    readonly code: 'VAULT_REFERENCE_UNSUPPORTED' | 'VAULT_SECRET_NOT_FOUND' | 'VAULT_KEY_MISMATCH' | 'VAULT_DECRYPT_FAILED' | 'VAULT_CORRUPT' | 'VAULT_KEY_UNAVAILABLE';
    readonly reason: string;
};
/** Decrypt one pinned vault reference. The plaintext is returned only to the calling execution-boundary resolver. */
export declare function resolveVaultReference(teamStateRoot: string, keyProvider: VaultKeyProvider | undefined, reference: string): VaultResolution;
export interface SecretLocator {
    readonly provider: SecretReferenceProvider;
    readonly reference: string;
    readonly name?: string;
}
export interface SecretResolutionDeps {
    /** Team state root; required to resolve provider "vault" locators. */
    readonly teamRoot?: string;
    readonly keyProvider?: VaultKeyProvider;
    readonly env?: NodeJS.ProcessEnv;
    /** Host keychain/credential-store adapter. It is called only at redemption time; its return value is treated as plaintext. */
    readonly hostResolver?: (reference: string) => string | undefined | Promise<string | undefined>;
}
export type SecretValueResolution = {
    readonly ok: true;
    readonly value: string;
    readonly provider: SecretReferenceProvider;
} | {
    readonly ok: false;
    readonly code: string;
    readonly reason: string;
};
/** Resolve a locator to plaintext for the execution boundary only. Never log or return the value to a model. */
export declare function resolveSecretLocator(locator: SecretLocator, deps: SecretResolutionDeps): Promise<SecretValueResolution>;
/** Replace every occurrence of known plaintext secrets in a returned value. Defensive scrub for execution-boundary results. */
export declare function scrubSecretValues<T>(value: T, secrets: readonly string[], depth?: number): T;
export interface ExecutionSecretBrokerDeps extends SecretResolutionDeps {
    readonly teamRoot: string;
    /** Optional lease redemption hook (the runtime routes this through its audited useSecretLease). */
    readonly useLease?: (leaseId: string, request: {
        agentId: string;
        taskId?: string;
        now?: number;
    }) => UseSecretLeaseResult;
}
export interface WithSecretRequest {
    readonly leaseId: string;
    readonly agentId: string;
    readonly taskId?: string;
    readonly now?: number;
}
export type ExecutionSecretResult<T> = {
    readonly ok: true;
    readonly value: T;
    readonly scrubbed: boolean;
    readonly secretName: string;
} | {
    readonly ok: false;
    readonly code: string;
    readonly reason: string;
};
export interface ExecutionSecretBroker {
    withSecret<T>(request: WithSecretRequest, consumer: (value: string, info: {
        readonly name: string;
        readonly leaseId: string;
    }) => T | Promise<T>): Promise<ExecutionSecretResult<T>>;
    withSecretEnv<T>(request: {
        readonly agentId: string;
        readonly taskId?: string;
        readonly now?: number;
        readonly bindings: readonly {
            readonly leaseId: string;
            readonly envVar: string;
        }[];
    }, consumer: (env: Readonly<Record<string, string>>, info: {
        readonly names: readonly string[];
    }) => T | Promise<T>): Promise<ExecutionSecretResult<T>>;
}
/**
 * Execution-boundary broker: redeems a single-use, TTL-bound, agent/task-bound lease,
 * resolves the locator, invokes the consumer with the plaintext in memory only, and scrubs
 * the consumer's return value (and any thrown message) of the plaintext before returning.
 */
export declare function createExecutionSecretBroker(deps: ExecutionSecretBrokerDeps): ExecutionSecretBroker;
/** Summurize active leases without exposing references. */
export declare function activeLeaseIds(teamStateRoot: string, now?: number): readonly string[];
/** Best-effort revoke of every still-active lease; returns the revoked lease ids. */
export declare function revokeAllActiveLeases(teamStateRoot: string, options?: {
    reason?: string;
    now?: number;
    actor?: string;
}): readonly string[];
export declare const VAULT_LIMITATIONS: readonly string[];
