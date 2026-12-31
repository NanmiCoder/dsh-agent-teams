export declare const SIDE_EFFECT_JOURNAL_SCHEMA = "agent-teams-side-effect-journal";
export declare const SIDE_EFFECT_JOURNAL_HEAD_SCHEMA = "agent-teams-side-effect-journal-head";
export declare const SIDE_EFFECT_JOURNAL_VERSION = 1;
export declare const SIDE_EFFECT_GENERATIONS_DIR = "generations";
export declare const SIDE_EFFECT_BLOBS_DIR = "blobs";
export declare const SIDE_EFFECT_HEAD_FILE = "head.json";
export declare const DEFAULT_MAX_RETAINED_BLOBS = 256;
export declare const DEFAULT_MAX_BLOB_BYTES: number;
export declare const SIDE_EFFECT_RECEIPT_STATES: readonly ["pending", "committed", "unknown", "rolled_back"];
export type SideEffectReceiptStatus = typeof SIDE_EFFECT_RECEIPT_STATES[number];
export declare const SIDE_EFFECT_FILE_OPERATIONS: readonly ["modify", "create", "delete"];
export type SideEffectFileOperation = typeof SIDE_EFFECT_FILE_OPERATIONS[number];
export declare const SIDE_EFFECT_RECEIPT_ID_PATTERN: RegExp;
export type SideEffectErrorCode = 'invalid_options' | 'invalid_receipt_id' | 'receipt_not_found' | 'idempotency_conflict' | 'invalid_target' | 'path_traversal' | 'symlink_rejected' | 'target_is_directory' | 'target_not_regular_file' | 'pre_image_too_large' | 'pre_image_state_mismatch' | 'blob_corrupt' | 'blob_retention_limit' | 'journal_corrupt' | 'journal_write_failed' | 'journal_stale' | 'journal_closed' | 'invalid_transition' | 'receipt_committed' | 'receipt_terminal' | 'commit_mismatch' | 'post_image_drift' | 'post_image_unverified' | 'restore_failed' | 'restore_verification_failed';
/** Typed, non-HTTP error raised by every side-effect journal operation. */
export declare class SideEffectJournalError extends Error {
    readonly code: SideEffectErrorCode;
    readonly details?: Readonly<Record<string, unknown>> | undefined;
    constructor(code: SideEffectErrorCode, message: string, details?: Readonly<Record<string, unknown>> | undefined);
}
export interface SideEffectPreImagePresent {
    readonly exists: true;
    readonly sha256: string;
    readonly size: number;
    /** Permission bits (mode & 0o777) observed before mutation; restored best-effort. */
    readonly mode?: number;
}
export interface SideEffectPreImageAbsent {
    readonly exists: false;
}
export type SideEffectPreImage = SideEffectPreImagePresent | SideEffectPreImageAbsent;
export interface SideEffectImagePresent {
    readonly exists: true;
    readonly sha256: string;
    readonly size: number;
}
export interface SideEffectImageAbsent {
    readonly exists: false;
}
export type SideEffectImage = SideEffectImagePresent | SideEffectImageAbsent;
export interface SideEffectReceipt {
    readonly id: string;
    readonly operation: SideEffectFileOperation;
    /** Normalized root-relative POSIX path (never absolute, never contains '..'). */
    readonly target: string;
    readonly status: SideEffectReceiptStatus;
    readonly preImage: SideEffectPreImage;
    /** Optional predicted post-image declared at prepare; used as a crash baseline. */
    readonly expectedPostImage?: SideEffectImage;
    /** Actual post-image observed at commit (or carried from explicit evidence). */
    readonly postImage?: SideEffectImage;
    readonly intentDigest: string;
    readonly clientIntent?: string;
    readonly note?: string;
    /** Random id of the journal handle that prepared the receipt. */
    readonly ownerSession: string;
    readonly ownerPid: number;
    readonly preparedAt: number;
    readonly updatedAt: number;
    readonly committedAt?: number;
    readonly unknownAt?: number;
    readonly unknownReason?: string;
    readonly rolledBackAt?: number;
    readonly restoreCount: number;
}
export interface PrepareFileEffectInput {
    /** Caller-supplied idempotency key (e.g. tool call id). Random id when omitted. */
    readonly id?: string;
    readonly operation: SideEffectFileOperation;
    /** Root-relative path. Backslashes are accepted as separators; absolute paths are refused. */
    readonly target: string;
    /** Optional caller intent fingerprint (for example a hash of planned tool arguments). */
    readonly intent?: string;
    /** Optional predicted post-image; the only baseline available for a crashed pending receipt. */
    readonly expectedPostImage?: SideEffectImage;
    /** Optional bounded audit note (for example a tool name; never put secrets here). */
    readonly note?: string;
}
export interface SideEffectRestoreOptions {
    /** Explicitly accept overwriting a drifted or unverified current target. Never bypasses path/symlink/blob checks. */
    readonly force?: boolean;
    /** Caller-supplied expected post-image baseline when the receipt has none (or to confirm an observed post state). */
    readonly expectedPostImage?: SideEffectImage;
}
export type SideEffectRestoreOutcome = 'restored' | 'already_at_pre_image' | 'already_rolled_back';
export interface SideEffectRestoreResult {
    readonly receipt: SideEffectReceipt;
    readonly outcome: SideEffectRestoreOutcome;
    readonly changed: boolean;
}
export interface OpenSideEffectJournalOptions {
    /** Directory holding generations/, blobs/ and head.json. */
    readonly dir: string;
    /** Workspace/root that tracked targets are relative to. Created when missing. */
    readonly root: string;
    /** Strict upper bound on retained blobs (referenced + unreferenced). Default 256. */
    readonly maxRetainedBlobs?: number;
    /** Maximum pre-image size in bytes; larger files are refused. Default 16 MiB. */
    readonly maxBlobBytes?: number;
}
export type SideEffectJournalStatus = 'empty' | 'valid' | 'corrupt';
export interface SideEffectJournalInspection {
    readonly status: SideEffectJournalStatus;
    readonly dir: string;
    /** Highest verified generation; 0 when empty or corrupt. */
    readonly generation: number;
    /** SHA-256 of the raw bytes of the highest verified generation file. */
    readonly revisionDigest: string | null;
    readonly receiptCount: number;
    readonly pendingReceiptIds: readonly string[];
    readonly receipts?: readonly SideEffectReceipt[];
    readonly reason?: string;
    readonly corruptGeneration?: number;
}
export interface SideEffectJournalPaths {
    readonly dir: string;
    readonly generations: string;
    readonly blobs: string;
    readonly head: string;
}
/** Deterministic JSON with recursively sorted object keys and undefined fields omitted. */
export declare function canonicalSideEffectJson(value: unknown): string;
/** Lowercase hex SHA-256 over the UTF-8 canonical JSON encoding. */
export declare function sideEffectSha256(value: unknown): string;
/** Lowercase hex SHA-256 over raw bytes (or a UTF-8 string). */
export declare function sideEffectContentSha256(value: Uint8Array | string): string;
export declare function sideEffectJournalPaths(dir: string): SideEffectJournalPaths;
export declare const TRACKED_SIDE_EFFECT_SURFACES: readonly ["filesystem"];
export declare const NON_REVERSIBLE_SIDE_EFFECT_SURFACES: readonly ["shell", "network", "mcp"];
export interface SideEffectClassification {
    readonly surface: string;
    /** Whether the journal can hold a pre-image receipt for this surface. */
    readonly tracked: boolean;
    /** Whether restore can undo the effect. Only prepared regular-file content is restorable. */
    readonly reversible: boolean;
    /** Whether a rollback action exists for this surface. Always false for untracked effects. */
    readonly rollbackAvailable: boolean;
    readonly evidence: 'pre-image-journal' | 'none';
    readonly reason: string;
}
/** Classify one effect surface. Unknown surfaces fail closed as untracked and non-reversible. */
export declare function classifySideEffect(surface: string): SideEffectClassification;
/** All surfaces in a stable order: filesystem (conditionally tracked) then shell, network and MCP (never reversible). */
export declare function listSideEffectClassifications(): SideEffectClassification[];
export declare const SIDE_EFFECT_RECOVERY_BOUNDARY: Readonly<{
    trackedSurfaces: readonly ["filesystem"];
    nonReversibleSurfaces: readonly ["shell", "network", "mcp"];
    statement: "This journal restores only recorded pre-image bytes of explicitly prepared regular files. Shell commands, network calls and MCP effects are untracked and non-reversible; no rollback is available or implied for them.";
}>;
/**
 * Normalize a caller target to a root-relative POSIX path and refuse anything
 * that could escape the root: absolute paths, drive/UNC forms, alternate data
 * streams (colons), NUL/control characters and '..' that climbs past the root.
 */
export declare function normalizeSideEffectTarget(input: string): string;
/** Read-only journal inspection. Never creates, repairs, quarantines or trusts corrupt state. */
export declare function inspectSideEffectJournal(dir: string): Promise<SideEffectJournalInspection>;
export declare class SideEffectJournal {
    readonly dir: string;
    /** Canonical absolute root that targets are resolved under. */
    readonly root: string;
    /** Random owner id of this open handle; bound into every receipt it prepares. */
    readonly sessionId: string;
    readonly maxRetainedBlobs: number;
    readonly maxBlobBytes: number;
    private state;
    private generation;
    private headDigest;
    private queue;
    private closed;
    private constructor();
    /**
     * Open (or create) a journal directory. Throws SideEffectJournalError with
     * code 'journal_corrupt' when any generation, chain link or head is invalid;
     * corrupt state is never repaired or trusted automatically.
     */
    static open(options: OpenSideEffectJournalOptions): Promise<SideEffectJournal>;
    /** Number of the highest durable generation. */
    get generationNumber(): number;
    /** Raw SHA-256 of the highest durable generation file. */
    get revisionDigest(): string | null;
    /** Snapshot copies of receipts, optionally filtered by status. */
    listReceipts(status?: SideEffectReceiptStatus): SideEffectReceipt[];
    getReceipt(id: string): SideEffectReceipt | undefined;
    /**
     * Pending receipts prepared by a different owner session than this handle.
     * After a crash (or any reopen) these are the unconfirmed receipts: the
     * effect may or may not have landed. Read-only.
     */
    unconfirmedReceipts(): SideEffectReceipt[];
    /**
     * Durably snapshot the pre-image and create a pending receipt BEFORE the
     * caller mutates the target. Idempotent by id: replaying the same id for the
     * same operation/target returns the existing receipt without re-snapshotting
     * or writing a generation. Reusing the id for a different operation,
     * target or client intent raises 'idempotency_conflict'.
     */
    prepareFileEffect(input: PrepareFileEffectInput): Promise<SideEffectReceipt>;
    /**
     * Confirm that the effect completed. Records the actual observed post-image
     * at commit time, so later drift can be detected. Idempotent on committed
     * receipts. If the receipt declared expectedPostImage and the target does
     * not match it, commit is refused with 'commit_mismatch' and nothing changes.
     */
    commitSideEffect(id: string): Promise<SideEffectReceipt>;
    /**
     * Mark a pending receipt as unknown: the effect may or may not have landed
     * (for example a timed-out tool call). Idempotent on unknown receipts.
     */
    markSideEffectUnknown(id: string, reason?: string): Promise<SideEffectReceipt>;
    /**
     * Mark every pending receipt owned by another (inactive) session as unknown.
     * Call once at recovery startup after opening the journal. Returns the
     * receipts transitioned to unknown; a single generation is written when any
     * receipt changes and nothing is written otherwise.
     */
    recoverUnconfirmedReceipts(options?: {
        reason?: string;
    }): Promise<SideEffectReceipt[]>;
    /**
     * Cancel a receipt that has not been committed (pending or unknown).
     * Idempotent on rolled_back receipts. A committed receipt must be restored
     * explicitly with restoreSideEffect() instead; aborting it raises
     * 'receipt_committed'. When the target already equals the pre-image the
     * receipt is marked rolled_back without writing any file.
     */
    abortSideEffect(id: string, options?: SideEffectRestoreOptions): Promise<SideEffectRestoreResult>;
    /**
     * Controlled restore of the recorded pre-image for a committed, unknown or
     * pending receipt. Idempotent on rolled_back receipts. Refusal-first:
     * - a live pending receipt owned by this session may be cancelled directly
     *   (its in-flight/partial target is attributed to that pending effect);
     * - otherwise the current target must equal the recorded baseline
     *   (postImage, else expectedPostImage, else options.expectedPostImage),
     *   or options.force must be true. No baseline means 'post_image_unverified';
     *   a baseline mismatch means 'post_image_drift';
     * - path traversal, symlinks/junctions, directories, non-regular targets and
     *   corrupt/missing blobs are always refused, even with force.
     */
    restoreSideEffect(id: string, options?: SideEffectRestoreOptions): Promise<SideEffectRestoreResult>;
    /** Delete every blob not referenced by a pending, committed or unknown receipt. */
    pruneBlobs(): Promise<string[]>;
    /** Read and verify one pre-image blob by its content digest. */
    readBlob(sha256: string): Promise<Buffer>;
    /** Stop accepting mutations. Already durable state remains readable. */
    close(): Promise<void>;
    private runExclusive;
    private requireReceipt;
    private referencedDigests;
    private pruneUnreferenced;
    /**
     * Refuse to write through a handle whose in-memory generation is no longer
     * the durable tip (another handle advanced the journal). This prevents a
     * stale handle from overwriting a successor generation or mutating a target
     * under state it has not observed; reopen the journal to continue.
     */
    private assertFresh;
    private persist;
    private performRestore;
    private markRolledBack;
    private writePreImage;
    private removeCreatedTarget;
}
