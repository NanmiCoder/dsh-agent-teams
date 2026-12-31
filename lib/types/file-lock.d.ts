/** Error codes a local lock operation may see transiently on Windows. */
export declare const LOCK_CONTENTION_CODES: readonly string[];
export declare function lockFileErrorCode(error: unknown): string | undefined;
export declare function isLockContentionError(error: unknown): boolean;
export declare function lockRetryDelay(ms: number): Promise<void>;
export interface LockIoRetryPolicy {
    /** Maximum operation attempts. Defaults to 12. Use a large value with deadline for deadline-bounded probes. */
    readonly maxAttempts?: number;
    /** Extra wall-clock budget for ambiguous contention errors. */
    readonly deadline?: number;
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
}
/**
 * Retry only ambiguous lock-contention errors, with bounded linear backoff.
 * Every other error keeps its identity and is thrown immediately. After the
 * attempt/deadline budget the last original error is rethrown unchanged.
 */
export declare function retryLockFilesystemOperation<T>(operation: () => Promise<T>, policy?: LockIoRetryPolicy): Promise<T>;
/**
 * Cleanup for a lock file this attempt created with exclusive (wx) open but
 * could not initialize with a complete owner token. No handle was ever
 * returned, so no caller can mistake it for ownership. Deletion is retried
 * only across transient sharing errors; ENOENT means it is already gone.
 * This helper never masks the original write/close failure: if cleanup is
 * persistently denied, the original failure propagates and stale-lock
 * recovery remains the fallback once the incomplete file is old enough.
 */
export declare function discardIncompleteLockFile(lockPath: string): Promise<void>;
export interface OwnedLockReleaseResult {
    readonly outcome: 'released' | 'missing' | 'not-owner' | 'unreadable';
}
/**
 * Release a JSON lock file only when its ownership token still matches ours.
 * Read/unlink sharing violations are retried for a short bounded interval.
 * A permanent error is thrown; a missing, unreadable or foreign lock is never
 * deleted and is reported distinctly from a successful release.
 */
export declare function releaseOwnedLockFile(lockPath: string, token: string): Promise<OwnedLockReleaseResult>;
export interface ReclaimStaleLockOptions {
    readonly staleMs: number;
    readonly deadline: number;
    readonly now?: () => number;
}
/**
 * Try once to recover a lock whose observed mtime is strictly older than
 * staleMs. Recovery atomically renames the observed entry to a unique
 * tombstone, then re-checks the moved file: only a file that is STILL stale is
 * deleted. If the owner renewed it between stat and rename, it is restored
 * without overwriting a newer owner and is never deleted.
 *
 * Returns true when a stale lock was removed (the caller may retry create),
 * false when there was nothing safe to remove or rename/tombstone inspection
 * hit transient contention. Persistent permission failures during tombstone
 * cleanup/restoration are thrown: they are never reported as recovered.
 */
export declare function reclaimStaleLockFile(lockPath: string, options: ReclaimStaleLockOptions): Promise<boolean>;
