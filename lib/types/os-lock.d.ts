export declare const OS_LOCK_METADATA_VERSION = 1;
export declare const OS_LOCK_SCHEMA = "agent-teams-os-lock-owner";
export declare const OS_LOCK_LIMITATIONS: readonly string[];
export type OsLockErrorCode = 'OS_LOCK_INVALID_ARGUMENT' | 'OS_LOCK_IO' | 'OS_LOCK_TIMEOUT' | 'OS_LOCK_LOST';
export declare class OsLockError extends Error {
    readonly name = "OsLockError";
    readonly code: OsLockErrorCode;
    readonly lockPath?: string;
    readonly holder?: OsLockOwner;
    constructor(code: OsLockErrorCode, message: string, details?: {
        lockPath?: string;
        holder?: OsLockOwner;
        cause?: unknown;
    });
}
export interface OsLockOwner {
    readonly schema: typeof OS_LOCK_SCHEMA;
    readonly version: typeof OS_LOCK_METADATA_VERSION;
    readonly name: string;
    /** Opaque 128-bit ownership token; release refuses a handle whose token is no longer current. */
    readonly token: string;
    readonly pid: number;
    readonly hostname: string;
    readonly acquiredAt: string;
    readonly acquiredAtMs: number;
    readonly backend: 'sqlite-begin-exclusive';
}
export interface OsLockMetadataInspection {
    readonly state: 'missing' | 'valid' | 'corrupt';
    readonly owner?: OsLockOwner;
    /** Present only for corrupt metadata; bounded, never contains unbounded file content. */
    readonly reason?: string;
}
export interface OsLockOptions {
    /** Maximum time to wait for another process to release; 0 makes exactly one attempt. */
    acquireTimeoutMs?: number;
    pollMinMs?: number;
    pollMaxMs?: number;
}
export interface OsLockHandle {
    readonly lockPath: string;
    readonly metadataPath: string;
    readonly name: string;
    readonly token: string;
    readonly owner: OsLockOwner;
    readonly acquiredAtMs: number;
    readonly waitedMs: number;
    /** Present when acquisition found leftover owner metadata from a crashed or unclean prior holder and replaced it after taking the kernel lock. */
    readonly recoveredStaleOwner?: OsLockOwner;
    /** True only while this handle has not released and the sidecar still carries its token. */
    isHeldByOwner(): boolean;
    /** Release the kernel lock. Throws OS_LOCK_LOST when the metadata token is no longer ours, after still releasing our own kernel lock. Idempotent after a successful release. */
    release(): Promise<void>;
    releaseSync(): void;
}
/** Read the diagnostic owner sidecar. Never proves the kernel lock is held or free. */
export declare function inspectOsLockMetadata(lockPath: string): OsLockMetadataInspection;
/** Resolve a named lock under a directory. Names allow letters, digits, dot, underscore, dash and colon. */
export declare function osLockPathFor(lockDir: string, name: string): string;
/**
 * Acquire an exclusive cross-process OS lock. Contention is bounded by
 * acquireTimeoutMs. A crashed owner's kernel lock is already gone; its
 * leftover metadata is reported in recoveredStaleOwner and replaced only
 * after this process owns the kernel lock.
 */
export declare function acquireOsLock(lockPath: string, options?: OsLockOptions): Promise<OsLockHandle>;
