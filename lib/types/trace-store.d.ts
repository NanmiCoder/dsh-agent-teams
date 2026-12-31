export declare const TRACE_RECORD_VERSION: 1;
export declare const TRACE_BUNDLE_SCHEMA: "agent-teams-trace-bundle";
export declare const TRACE_BUNDLE_VERSION: 1;
export declare const TRACE_REDACTED: "[REDACTED]";
export declare const TRACE_TRUNCATED_SUFFIX: "[truncated]";
export declare const TRACE_EVENT_KINDS: readonly ["model", "tool", "approval", "retry", "task", "status"];
export type TraceEventKind = (typeof TRACE_EVENT_KINDS)[number];
export declare const TRACE_EVENT_STATUSES: readonly ["ok", "error", "pending", "cancelled", "skipped"];
export type TraceEventStatus = (typeof TRACE_EVENT_STATUSES)[number];
export declare const TRACE_APPROVAL_DECISIONS: readonly ["approved", "denied", "expired", "pending"];
export type TraceApprovalDecision = (typeof TRACE_APPROVAL_DECISIONS)[number];
export declare const TRACE_DEFAULT_MAX_SEGMENT_BYTES = 1048576;
export declare const TRACE_DEFAULT_MAX_SEGMENTS = 8;
export declare const TRACE_DEFAULT_MAX_EVENT_BYTES = 32768;
export declare const TRACE_DEFAULT_MAX_QUERY_LIMIT = 1000;
export declare const TRACE_DEFAULT_QUERY_LIMIT = 100;
export declare const TRACE_DEFAULT_LOCK_TIMEOUT_MS = 10000;
export declare const TRACE_DEFAULT_LOCK_STALE_MS = 30000;
export declare const TRACE_MAX_METADATA_KEYS = 64;
export declare const TRACE_MAX_METADATA_KEY_LENGTH = 64;
export declare const TRACE_MAX_METADATA_VALUE_LENGTH = 512;
export declare const TRACE_MAX_STRING_FIELD_LENGTH = 256;
export declare const TRACE_MAX_IDENTIFIER_LENGTH = 160;
export type TraceStoreErrorCode = 'invalid_config' | 'invalid_event' | 'invalid_query' | 'event_too_large' | 'lock_timeout' | 'invalid_bundle';
/** Typed error thrown for malformed configuration, events, queries, bundles or lock timeout. */
export declare class TraceStoreError extends Error {
    readonly code: TraceStoreErrorCode;
    /** Offending logical field (for example metadata.apiKey) when one is known. */
    readonly field?: string;
    constructor(code: TraceStoreErrorCode, message: string, field?: string);
}
/** Metadata accepts only flat scalar values. */
export type TraceMetadataValue = string | number | boolean | null;
export type TraceMetadata = Readonly<Record<string, TraceMetadataValue>>;
export interface TraceEventBase {
    /** Caller-supplied epoch milliseconds. Stored verbatim; ordering is by append sequence, not by at. */
    readonly at: number;
    readonly status: TraceEventStatus;
    readonly teamId: string;
    readonly memberId?: string;
    readonly taskId?: string;
    readonly attemptId?: string;
    readonly requestId?: string;
    readonly spanId?: string;
    readonly parentSpanId?: string;
    /** Optional non-negative duration in milliseconds. */
    readonly durationMs?: number;
    readonly metadata?: TraceMetadata;
}
export interface ModelTraceEvent extends TraceEventBase {
    readonly kind: 'model';
    readonly model?: string;
    readonly provider?: string;
}
export interface ToolTraceEvent extends TraceEventBase {
    readonly kind: 'tool';
    readonly toolName?: string;
}
export interface ApprovalTraceEvent extends TraceEventBase {
    readonly kind: 'approval';
    readonly approvalId?: string;
    readonly decision?: TraceApprovalDecision;
}
export interface RetryTraceEvent extends TraceEventBase {
    readonly kind: 'retry';
    readonly retryIndex?: number;
    readonly errorCode?: string;
}
export interface TaskTraceEvent extends TraceEventBase {
    readonly kind: 'task';
    readonly taskAction?: string;
}
export interface StatusTraceEvent extends TraceEventBase {
    readonly kind: 'status';
    readonly state?: string;
}
export type TraceEvent = ModelTraceEvent | ToolTraceEvent | ApprovalTraceEvent | RetryTraceEvent | TaskTraceEvent | StatusTraceEvent;
/** Input accepted by append(); same shape as a validated TraceEvent. */
export type TraceEventInput = TraceEvent;
/** A persisted trace event with its store-assigned total-order sequence number (>= 1). */
export type TraceRecord = TraceEvent & {
    readonly seq: number;
};
export interface TraceStoreOptions {
    /** Directory that holds segment-*.jsonl files and the advisory lock. */
    readonly dir: string;
    readonly maxSegmentBytes?: number;
    readonly maxSegments?: number;
    readonly maxEventBytes?: number;
    readonly maxQueryLimit?: number;
    readonly lockTimeoutMs?: number;
    readonly lockStaleMs?: number;
}
export interface TraceAppendResult {
    readonly seq: number;
    /** Segment file name only (never an absolute path). */
    readonly segment: string;
    /** Serialized line size in bytes including the trailing newline. */
    readonly bytes: number;
    /** True when this event was written into a newly rotated segment. */
    readonly rotated: boolean;
    /** True when this operation repaired a partial or corrupt tail before writing. */
    readonly repairedTail: boolean;
    /** Number of invalid trailing bytes removed by tail repair during this operation. */
    readonly recoveredTailBytes: number;
    /** Number of oldest segments deleted to respect maxSegments during this operation. */
    readonly prunedSegments: number;
}
export interface TraceQueryFilter {
    readonly kinds?: readonly TraceEventKind[];
    readonly statuses?: readonly TraceEventStatus[];
    readonly teamId?: string;
    readonly memberId?: string;
    readonly taskId?: string;
    readonly attemptId?: string;
    readonly requestId?: string;
    readonly spanId?: string;
    readonly parentSpanId?: string;
    /** Inclusive lower bound on event.at. */
    readonly from?: number;
    /** Inclusive upper bound on event.at. */
    readonly to?: number;
    /** Exclusive lower bound on seq. */
    readonly afterSeq?: number;
    /** Opaque cursor returned by a previous page. */
    readonly cursor?: string | null;
    /** Page size, 1..maxQueryLimit; defaults to min(100, maxQueryLimit). */
    readonly limit?: number;
}
export type TraceExportFilter = Omit<TraceQueryFilter, 'limit' | 'cursor'>;
export interface TraceStoreDiagnostics {
    readonly segmentsScanned: number;
    readonly linesScanned: number;
    readonly corruptLines: number;
    readonly oversizeLines: number;
    readonly outOfOrderLines: number;
}
export interface TraceQueryPage {
    readonly records: TraceRecord[];
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
    readonly diagnostics: TraceStoreDiagnostics;
}
export interface TraceBundleDigest {
    readonly algorithm: 'sha256';
    readonly value: string;
}
export interface TraceBundle {
    readonly schema: typeof TRACE_BUNDLE_SCHEMA;
    readonly version: typeof TRACE_BUNDLE_VERSION;
    readonly digest: TraceBundleDigest;
    readonly eventCount: number;
    readonly firstSeq: number | null;
    readonly lastSeq: number | null;
    /** Canonical records in strictly increasing seq order; replay consumes them in this order. */
    readonly events: readonly TraceRecord[];
}
export interface TraceBundleWriteResult {
    readonly path: string;
    readonly eventCount: number;
    readonly firstSeq: number | null;
    readonly lastSeq: number | null;
    readonly digest: string;
    readonly bytes: number;
}
/**
 * True when a metadata key names raw model / prompt / message content or
 * private reasoning. Such keys are dropped before anything is stored.
 */
export declare function isTraceContentKey(key: string): boolean;
/** True when a metadata or env-like assignment key names a credential carrier. */
export declare function isTraceSecretKey(key: string): boolean;
/**
 * Redact recognizable secrets from a telemetry string.
 *
 * Covers URL userinfo (scheme://user:pass@host), env-like or header-like
 * secret assignments (KEY=value, key: value, quoted values, Bearer/Basic/Token
 * values), standalone bearer/basic/token credentials, JWTs, PEM private key
 * blocks and well-known provider key formats (sk-*, gh*_*, github_pat_*,
 * glpat-*, npm_*, xox*-*, AKIA*, AIza*, hf_*). The placeholder is [REDACTED].
 * This is pattern-based defense in depth, not a general DLP engine.
 */
export declare function redactTraceString(value: string): string;
/**
 * Sanitize arbitrary metadata into flat, redacted, key-sorted metadata.
 * Content-like keys are dropped; secret-like keys get [REDACTED]; other
 * strings are redacted and truncated to TRACE_MAX_METADATA_VALUE_LENGTH
 * characters; non-scalar values and non-finite numbers throw invalid_event.
 */
export declare function sanitizeTraceMetadata(metadata: unknown, field?: string): TraceMetadata;
/**
 * Validate and canonicalize one trace event: allow-list top-level fields,
 * redact strings, sanitize metadata and drop content-like keys. Throws
 * TraceStoreError with code invalid_event on malformed input.
 */
export declare function normalizeTraceEvent(input: unknown): TraceEvent;
/**
 * Create a deterministic bundle from records. Records are canonicalized,
 * sorted by seq and must have unique seq values. Pure: no I/O, no clock.
 */
export declare function createTraceBundle(records: readonly TraceRecord[]): TraceBundle;
/** Serialize a bundle to canonical JSON plus a single trailing newline. Pure and deterministic. */
export declare function serializeTraceBundle(bundle: TraceBundle): string;
/**
 * Parse and verify a portable replay bundle. Rejects malformed JSON, unknown
 * or missing envelope fields, non-canonical event shapes, non-increasing seq,
 * count/first/last mismatches and SHA-256 digest mismatches with
 * TraceStoreError code invalid_bundle. Returned events are re-canonicalized
 * and re-redacted.
 */
export declare function parseTraceBundle(input: string | Uint8Array): TraceBundle;
/** True when parseTraceBundle accepts the input without throwing. */
export declare function verifyTraceBundle(input: string | Uint8Array): boolean;
/**
 * Durable bounded trace store rooted at options.dir.
 *
 * All operations are serialized per resolved directory in-process and by an
 * advisory lock file across processes. Append assigns strictly increasing
 * seq values starting at 1. Query and export always scan segments in index
 * order and return records in seq order.
 */
export declare class TraceStore {
    readonly dir: string;
    private readonly config;
    constructor(options: TraceStoreOptions);
    /** Append one validated, redacted event. */
    append(input: TraceEventInput): Promise<TraceAppendResult>;
    /**
     * Append a batch under one lock. Every event is validated and every
     * serialized line size is checked before the first byte is written, so an
     * invalid or oversize member rejects the whole batch. Sequence numbers are
     * consecutive within the batch. A crash mid-batch may leave a valid prefix
     * (each event is an individually durable JSONL line).
     */
    appendMany(inputs: readonly TraceEventInput[]): Promise<TraceAppendResult[]>;
    /** Filtered, seq-ordered, cursor-paginated query over the retained segments. */
    query(filter?: TraceQueryFilter): Promise<TraceQueryPage>;
    /**
     * Deterministic portable replay bundle as canonical JSON text with a
     * trailing newline. No timestamps, host information or absolute paths are
     * embedded, so the same retained events and filter always produce the same
     * bytes and digest.
     */
    exportBundle(filter?: TraceExportFilter): Promise<string>;
    /** Write the deterministic export bundle to a file outside the segment directory. */
    writeBundle(filePath: string, filter?: TraceExportFilter): Promise<TraceBundleWriteResult>;
    private withLock;
    private scanAllUnlocked;
    private appendUnderLock;
}
