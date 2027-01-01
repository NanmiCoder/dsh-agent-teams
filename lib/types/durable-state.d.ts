export declare const DURABLE_STATE_SCHEMA = "agent-teams-durable-state";
export declare const DURABLE_STATE_SCHEMA_VERSION = 1;
export declare const DURABLE_STATE_FILE = "durable-state.sqlite";
export declare const DURABLE_GENESIS_CHECKSUM: string;
export declare const DURABLE_STATE_FORMAT = "agent-teams-durable-state@1";
export declare const DURABLE_ANCHOR_SCHEMA = "agent-teams-durable-anchor";
export declare const DURABLE_ANCHOR_VERSION = 1;
export declare const DURABLE_ANCHOR_FILE_SUFFIX = ".anchor.json";
export declare const DURABLE_STATE_LIMITATIONS: readonly string[];
export type DurableStateErrorCode = 'DURABLE_INVALID_ARGUMENT' | 'DURABLE_OPEN_FAILED' | 'DURABLE_IO' | 'DURABLE_BUSY' | 'DURABLE_SCHEMA_UNSUPPORTED' | 'DURABLE_CHECKSUM_MISMATCH' | 'DURABLE_RECORD_EXISTS' | 'DURABLE_REVISION_CONFLICT' | 'DURABLE_STORE_CLOSED' | 'DURABLE_CORRUPT' | 'DURABLE_MIGRATION_SOURCE_MISSING' | 'DURABLE_MIGRATION_SOURCE_INVALID';
export declare class DurableStateError extends Error {
    readonly name = "DurableStateError";
    readonly code: DurableStateErrorCode;
    constructor(code: DurableStateErrorCode, message: string, options?: {
        cause?: unknown;
    });
}
export type DurableJsonValue = null | boolean | number | string | DurableJsonValue[] | {
    [key: string]: DurableJsonValue;
};
export interface DurableRecord<T = unknown> {
    readonly namespace: string;
    readonly key: string;
    /** Monotonic per-key revision. Deletes leave tombstones, so a recreated key never reuses an old revision. */
    readonly revision: number;
    readonly value: T;
    readonly checksum: string;
    readonly updatedAt: number;
}
export interface DurableMutation {
    readonly namespace: string;
    readonly key: string;
    readonly operation: 'put' | 'delete';
    readonly revision: number;
    readonly checksum: string | null;
}
export interface DurableCommit {
    readonly seq: number;
    readonly prevChecksum: string;
    readonly checksum: string;
    readonly actor: string;
    readonly createdAt: number;
    readonly mutations: readonly DurableMutation[];
}
export interface DurableHead {
    readonly seq: number;
    readonly checksum: string;
}
export interface DurableIntegrityIssue {
    readonly code: string;
    readonly detail: string;
    readonly namespace?: string;
    readonly key?: string;
    readonly seq?: number;
}
export interface DurableIntegrityReport {
    readonly ok: boolean;
    readonly schemaVersion: number;
    readonly sqliteVersion: string;
    readonly records: number;
    readonly commits: number;
    readonly head: DurableHead | null;
    readonly issues: readonly DurableIntegrityIssue[];
    readonly note: string;
}
export interface DurableWalCheckpoint {
    readonly mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';
    readonly busy: number;
    readonly log: number;
    readonly checkpointed: number;
}
export interface DurableRecoveryReport {
    readonly ok: boolean;
    readonly integrity: DurableIntegrityReport;
    readonly checkpoint?: DurableWalCheckpoint;
    readonly checkpointError?: string;
    readonly note: string;
}
export interface DurableTransactionOptions {
    /** Fixed commit/write timestamp; defaults to Date.now(). */
    now?: number;
    /** Diagnostic hook invoked after SQL changes are applied inside the open transaction and before the commit row/COMMIT. Throwing rolls everything back. */
    beforeCommit?: () => void;
}
export interface DurableTransaction {
    get<T = unknown>(namespace: string, key: string): DurableRecord<T> | undefined;
    list<T = unknown>(namespace: string, prefix?: string): DurableRecord<T>[];
    /** Unconditional upsert; revision increments from the latest record or tombstone. */
    put<T>(namespace: string, key: string, value: T): DurableRecord<T>;
    /** Create only when no active record exists (a tombstone is not active). */
    create<T>(namespace: string, key: string, value: T): DurableRecord<T>;
    /** expectedRevision=null means create only; a number must equal the active record revision. */
    compareAndSwap<T>(namespace: string, key: string, expectedRevision: number | null, value: T): DurableRecord<T>;
    /** Delete an active record. With expectedRevision, mismatch (including missing) throws conflict. Returns whether an active record was deleted. */
    delete(namespace: string, key: string, expectedRevision?: number): boolean;
}
export interface OpenDurableStateOptions {
    /** Bound for SQLite's in-process busy wait on BEGIN/COMMIT. */
    busyTimeoutMs?: number;
}
/**
 * Deterministic JSON with recursively sorted object keys. Rejects non-JSON
 * values instead of silently dropping undefined, coercing NaN or calling toJSON.
 */
export declare function durableCanonicalJson(value: unknown): string;
/** Path of the committed-history anchor that accompanies a durable state file. */
export declare function durableAnchorPathFor(stateFile: string): string;
/**
 * Open (creating if absent) the crash-safe durable state store at a file path.
 * WAL mode and synchronous=FULL are enforced on every open.
 */
export declare class DurableStateStore {
    readonly file: string;
    private readonly db;
    private closed;
    private inTransaction;
    private anchorSuspect;
    constructor(file: string, options?: OpenDurableStateOptions);
    private initializeSchema;
    private assertOpen;
    private assertHealthy;
    /**
     * Compare the separately persisted committed head with the state SQLite
     * actually recovered. Called inside BEGIN IMMEDIATE while opening. A database
     * ahead of its anchor is the honest crash window after COMMIT and before the
     * anchor rename (or a stale concurrent anchor write); accept it only when the
     * anchor is a real ancestor in the recovered commit chain, then catch it up.
     * Any anchor ahead of recovered state, or on a different chain, is a suspect
     * integrity event and is never repaired or overwritten here.
     */
    private reconcileAnchorLocked;
    /** Current commit-chain head. seq 0 means no commit has happened yet. */
    head(): DurableHead;
    get<T = unknown>(namespace: string, key: string): DurableRecord<T> | undefined;
    list<T = unknown>(namespace: string, prefix?: string): DurableRecord<T>[];
    /**
     * Run a synchronous ACID transaction. All writes commit together or roll back
     * together. A thrown callback/hook, a constraint failure or a process exit
     * before COMMIT leaves no partial records and no commit-log entry.
     */
    transact<T>(actor: string, fn: (tx: DurableTransaction) => T, options?: DurableTransactionOptions): T;
    /**
     * Publish our committed head, then read the current database head again and
     * catch up if concurrent writers committed ahead of us. Without that second
     * step a slow writer could overwrite a newer writer's anchor with its older
     * head. Bounded so a hot writer cannot hold this caller indefinitely; a
     * remaining lag is the ordinary database-ahead-of-anchor crash window and is
     * reconciled on the next open only after ancestor verification.
     */
    private publishAnchor;
    /** SQLite WAL checkpoint helper for tests, shutdown and external backup coordination. */
    checkpoint(mode?: DurableWalCheckpoint['mode']): DurableWalCheckpoint;
    /**
     * Read-only verification of SQLite pages, record checksums and the complete
     * commit checksum chain against the declared head. Never repairs silently.
     */
    integrityCheck(): DurableIntegrityReport;
    /**
     * Re-run integrity verification and force a TRUNCATE WAL checkpoint. SQLite
     * already auto-recovers valid committed frames and ignores a torn WAL tail
     * when opening/first reading this connection.
     */
    recover(): DurableRecoveryReport;
    /** Close the connection. SQLite releases OS locks and checkpoints the WAL for the last connection. */
    close(): void;
}
/** Open a DurableStateStore for a file path. */
export declare function openDurableStateStore(file: string, options?: OpenDurableStateOptions): DurableStateStore;
/** Conventional per-team state path: <stateRoot>/<teamId>/durable-state.sqlite. */
export declare function durableStatePathFor(stateRoot: string, teamId: string): string;
