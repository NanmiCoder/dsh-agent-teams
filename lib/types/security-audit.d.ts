export declare const SECURITY_AUDIT_VERSION = 1;
export declare const MAX_AUDIT_SEGMENTS = 4;
export declare const MAX_AUDIT_SEGMENT_BYTES = 131072;
export declare const MAX_AUDIT_RECORD_BYTES = 2048;
export declare const MAX_AUDIT_SNAPSHOT_EVENTS = 500;
export declare const AUDIT_HASH_ALGORITHM = "sha256";
export declare const AUDIT_GENESIS_HASH: string;
export type AuditEventType = 'tool_attempt' | 'tool_allowed' | 'tool_failed' | 'tool_denied' | 'approval_requested' | 'approval_allowed' | 'approval_rejected' | 'approval_cancelled' | 'approval_unavailable' | 'secret_reference_registered' | 'secret_lease_issued' | 'secret_lease_used' | 'secret_lease_denied' | 'secret_lease_revoked' | 'secret_lease_redeemed' | 'vault_secret_stored' | 'vault_secret_deleted' | 'emergency_stop_activated' | 'emergency_stop_cleared' | 'role_matrix_evaluated';
export interface SecurityAuditEvent {
    readonly version: 1;
    readonly id: string;
    readonly ts: string;
    readonly type: AuditEventType;
    readonly mode: 'standard' | 'hardened';
    readonly teamId: string;
    readonly memberName: string;
    readonly sessionId: string;
    readonly callId: string;
    readonly tool: string;
    readonly risk?: SecurityRiskClass;
    readonly approvalRequired?: boolean;
    readonly code?: string;
    readonly reason?: string;
    /** 1-based monotonic sequence number of the hash chain (absent in legacy v0.3 records). */
    readonly seq?: number;
    /** SHA-256 of the previous chained record; all-zero genesis for seq 1. */
    readonly prev?: string;
    /** SHA-256 over the canonical record without this field. */
    readonly hash?: string;
}
export type SecurityRiskClass = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown';
/** Apply the secret-redaction rules only, preserving whitespace and line structure for human previews. */
export declare function redactSecrets(value: string): string;
/** Bound and redact arbitrary diagnostic text before it can enter an audit record. */
export declare function redactAuditText(value: unknown, max?: number): string;
export declare function auditFilePath(stateRoot: string): string;
export declare function auditSegmentPath(stateRoot: string, index: number): string;
export declare function auditAnchorPath(stateRoot: string): string;
/** SHA-256 digest of an audit record (all stored fields except \`hash\`, in canonical key order). */
export declare function hashAuditRecord(record: Record<string, unknown>): string;
interface AuditHead {
    readonly seq: number;
    readonly hash: string;
}
/** Append one bounded JSONL record, hash-chaining it and rotating whole segments when the active segment is full. */
export declare function appendSecurityAudit(stateRoot: string, event: Omit<SecurityAuditEvent, 'version' | 'id' | 'ts'>): SecurityAuditEvent;
export interface AuditReadResult {
    readonly events: readonly SecurityAuditEvent[];
    readonly stored: number;
    readonly truncated: boolean;
}
/** Read valid records from retained segments, optionally scoped to one team, returning the newest limit in chronological order. */
export declare function readSecurityAudit(stateRoot: string, options?: {
    teamId?: string;
    limit?: number;
}): AuditReadResult;
export interface AuditVerificationIssue {
    readonly code: string;
    readonly severity: 'tamper' | 'warning';
    readonly segment: string;
    readonly line?: number;
    readonly seq?: number;
    readonly detail: string;
}
export interface AuditVerificationResult {
    readonly ok: boolean;
    readonly status: 'empty' | 'legacy' | 'intact' | 'tampered';
    readonly algorithm: 'sha256';
    readonly segments: number;
    readonly records: number;
    readonly chained: number;
    readonly unchained: number;
    readonly head?: AuditHead;
    readonly dropped?: AuditHead | null;
    readonly anchorHead?: AuditHead;
    readonly issues: readonly AuditVerificationIssue[];
    readonly note: string;
}
/**
 * Verify the retained audit log: per-record hashes, seq/prev linkage, retention boundary and the local head anchor.
 * Read-only and never throws for tampered content (filesystem read failures are reported as issues).
 */
export declare function verifySecurityAudit(stateRoot: string): AuditVerificationResult;
export interface AuditExportChain {
    readonly head?: AuditHead;
    readonly dropped?: AuditHead | null;
    readonly anchorHead?: AuditHead;
    /** True when the export is a team-filtered view: other-team records are omitted, so seq gaps are expected and reported as warnings. */
    readonly filtered?: boolean;
}
/** Redacted, portable audit export. Only bounded metadata fields that exist in the stored audit are copied; arguments, results and prompts were never stored. */
export interface ExportedSecurityAudit {
    readonly schema: 'agent-teams-security-audit-export';
    readonly version: 1;
    readonly exportedAt: string;
    readonly algorithm: 'sha256';
    readonly redaction: 'stored-records-already-redacted';
    readonly scope: {
        readonly teamId: string | null;
        readonly limit: number;
    };
    readonly events: readonly SecurityAuditEvent[];
    readonly stored: number;
    readonly truncated: boolean;
    readonly chain: AuditExportChain;
    readonly localVerification: Pick<AuditVerificationResult, 'ok' | 'status' | 'issues'>;
    readonly note: string;
}
export declare const AUDIT_EXPORT_NOTE = "Export contains only the bounded metadata records already stored in the local audit (never tool arguments, results or prompts). Records were redacted at append time and are copied verbatim so their hash chain can be re-verified. Integrity of the exported tail is anchored only to the declared head unless the verifier supplies an independently trusted head. A team-filtered export is a view: omitted other-team records make seq gaps expected warnings, individual record hashes remain verifiable, and a full-store trusted head ahead of the last filtered record cannot prove whether same-team records are missing.";
/**
 * Export retained audit records (optionally scoped to one team) together with chain metadata.
 * Read-only; performs no rotation and writes nothing. Events keep their original chain fields.
 */
export declare function exportSecurityAudit(stateRoot: string, options?: {
    teamId?: string;
    limit?: number;
    now?: Date;
}): ExportedSecurityAudit;
export interface ExportedAuditIssue {
    readonly code: string;
    readonly severity: 'tamper' | 'warning';
    readonly index?: number;
    readonly seq?: number;
    readonly line?: number;
    readonly detail: string;
}
export interface ExportedAuditVerification {
    readonly ok: boolean;
    readonly status: 'empty' | 'legacy' | 'intact' | 'tampered';
    readonly algorithm: 'sha256';
    readonly records: number;
    readonly chained: number;
    readonly unchained: number;
    readonly head?: AuditHead;
    readonly issues: readonly ExportedAuditIssue[];
    readonly trustedHeadChecked: boolean;
    readonly note: string;
}
/** Verify an exported audit object offline. Never throws for malformed input; reports issues instead. */
export declare function verifyExportedAudit(input: unknown, options?: {
    trustedHead?: AuditHead;
}): ExportedAuditVerification;
export {};
