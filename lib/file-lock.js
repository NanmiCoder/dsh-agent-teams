/**
 * Shared, bounded contention handling for AgentTeams local advisory lock files.
 *
 * On Windows an exclusive create or unlink can transiently fail with
 * EPERM/EACCES/EBUSY while another process is releasing, deleting or scanning
 * a file. These codes are ambiguous: they can also be a genuine permanent
 * permission failure. Callers therefore retry only within their existing
 * lock deadline/retry budget, verify that a lock they remove is still stale,
 * and rethrow the original error when the budget is exhausted. No error is
 * ever treated as proof that a lock was acquired or released.
 */
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, readFile, rename, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
/** Error codes a local lock operation may see transiently on Windows. */
export const LOCK_CONTENTION_CODES = Object.freeze(['EPERM', 'EACCES', 'EBUSY', 'EAGAIN', 'EWOULDBLOCK']);
export function lockFileErrorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
}
export function isLockContentionError(error) {
    const code = lockFileErrorCode(error);
    return code !== undefined && LOCK_CONTENTION_CODES.includes(code);
}
export function lockRetryDelay(ms) {
    return new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });
}
/**
 * Retry only ambiguous lock-contention errors, with bounded linear backoff.
 * Every other error keeps its identity and is thrown immediately. After the
 * attempt/deadline budget the last original error is rethrown unchanged.
 */
export async function retryLockFilesystemOperation(operation, policy = {}) {
    const maxAttempts = policy.maxAttempts ?? 12;
    const baseDelayMs = policy.baseDelayMs ?? 2;
    const maxDelayMs = policy.maxDelayMs ?? 20;
    for (let attempt = 1;; attempt += 1) {
        try {
            return await operation();
        }
        catch (error) {
            if (!isLockContentionError(error) || attempt >= maxAttempts)
                throw error;
            if (policy.deadline !== undefined && Date.now() >= policy.deadline)
                throw error;
            await lockRetryDelay(Math.min(maxDelayMs, baseDelayMs * attempt));
        }
    }
}
/**
 * Cleanup for a lock file this attempt created with exclusive (wx) open but
 * could not initialize with a complete owner token. No handle was ever
 * returned, so no caller can mistake it for ownership. Deletion is retried
 * only across transient sharing errors; ENOENT means it is already gone.
 * This helper never masks the original write/close failure: if cleanup is
 * persistently denied, the original failure propagates and stale-lock
 * recovery remains the fallback once the incomplete file is old enough.
 */
export async function discardIncompleteLockFile(lockPath) {
    try {
        await retryLockFilesystemOperation(async () => {
            try {
                await unlink(lockPath);
            }
            catch (error) {
                if (lockFileErrorCode(error) === 'ENOENT')
                    return;
                throw error;
            }
        }, { maxAttempts: 12, baseDelayMs: 1, maxDelayMs: 20 });
    }
    catch {
        // Best effort only. The caller still throws its original initialization error.
    }
}
/**
 * Release a JSON lock file only when its ownership token still matches ours.
 * Read/unlink sharing violations are retried for a short bounded interval.
 * A permanent error is thrown; a missing, unreadable or foreign lock is never
 * deleted and is reported distinctly from a successful release.
 */
export async function releaseOwnedLockFile(lockPath, token) {
    const retry = { maxAttempts: 12, baseDelayMs: 2, maxDelayMs: 20 };
    let raw;
    try {
        raw = await retryLockFilesystemOperation(() => readFile(lockPath, 'utf8'), retry);
    }
    catch (error) {
        if (lockFileErrorCode(error) === 'ENOENT')
            return { outcome: 'missing' };
        throw error;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return { outcome: 'unreadable' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        return { outcome: 'unreadable' };
    if (parsed.token !== token)
        return { outcome: 'not-owner' };
    try {
        await retryLockFilesystemOperation(async () => {
            try {
                await unlink(lockPath);
            }
            catch (error) {
                if (lockFileErrorCode(error) !== 'ENOENT')
                    throw error;
            }
        }, retry);
    }
    catch (error) {
        if (lockFileErrorCode(error) === 'ENOENT')
            return { outcome: 'missing' };
        throw error;
    }
    return { outcome: 'released' };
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
export async function reclaimStaleLockFile(lockPath, options) {
    const now = options.now ?? Date.now;
    const retry = { deadline: options.deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 1, maxDelayMs: 15 };
    let observed;
    try {
        observed = await retryLockFilesystemOperation(() => stat(lockPath), retry);
    }
    catch (error) {
        if (lockFileErrorCode(error) === 'ENOENT')
            return false;
        throw error;
    }
    if (!(now() - observed.mtimeMs > options.staleMs))
        return false;
    const tombstone = lockPath + '.stale-' + String(process.pid) + '-' + randomUUID().slice(0, 12);
    try {
        await retryLockFilesystemOperation(() => rename(lockPath, tombstone), retry);
    }
    catch (error) {
        if (lockFileErrorCode(error) === 'ENOENT')
            return false;
        // The entry was actively sharing/removing: leave it for the caller to re-observe.
        if (isLockContentionError(error))
            return false;
        throw error;
    }
    let moved;
    try {
        moved = await retryLockFilesystemOperation(() => stat(tombstone), retry);
    }
    catch (error) {
        if (lockFileErrorCode(error) === 'ENOENT')
            return true;
        throw error;
    }
    if (now() - moved.mtimeMs > options.staleMs) {
        try {
            await retryLockFilesystemOperation(async () => {
                try {
                    await unlink(tombstone);
                }
                catch (error) {
                    if (lockFileErrorCode(error) !== 'ENOENT')
                        throw error;
                }
            }, retry);
        }
        catch (error) {
            // The stale entry is no longer at lockPath, but never claim cleanup succeeded.
            throw error;
        }
        return true;
    }
    // The observed entry was renewed (or replaced) between stat and rename.
    // Restore its bytes without replacing a newer lock, and never delete it.
    let restored = false;
    try {
        await retryLockFilesystemOperation(async () => { await link(tombstone, lockPath); }, { deadline: options.deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 10 });
        restored = true;
    }
    catch (error) {
        const code = lockFileErrorCode(error);
        if (code === 'EEXIST')
            return false;
        if (isLockContentionError(error) || code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'EXDEV') {
            try {
                await retryLockFilesystemOperation(() => copyFile(tombstone, lockPath, fsConstants.COPYFILE_EXCL), { deadline: options.deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 10 });
                restored = true;
            }
            catch (copyError) {
                if (lockFileErrorCode(copyError) === 'EEXIST')
                    return false;
                throw copyError;
            }
        }
        else {
            throw error;
        }
    }
    if (restored) {
        try {
            await retryLockFilesystemOperation(async () => {
                try {
                    await unlink(tombstone);
                }
                catch (error) {
                    if (lockFileErrorCode(error) !== 'ENOENT')
                        throw error;
                }
            }, { deadline: options.deadline, maxAttempts: 6, baseDelayMs: 1, maxDelayMs: 10 });
        }
        catch (error) {
            // lockPath is restored; leave any extra hard-link name rather than hiding the error.
            throw error;
        }
    }
    return false;
}
