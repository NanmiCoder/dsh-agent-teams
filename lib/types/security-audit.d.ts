export declare const SECURITY_AUDIT_VERSION = 1;
export declare const MAX_AUDIT_SEGMENTS = 4;
export declare const MAX_AUDIT_SEGMENT_BYTES = 131072;
export declare const MAX_AUDIT_RECORD_BYTES = 2048;
export declare const MAX_AUDIT_SNAPSHOT_EVENTS = 500;
export type AuditEventType = 'tool_attempt' | 'tool_allowed' | 'tool_failed' | 'tool_denied' | 'approval_requested' | 'approval_allowed' | 'approval_rejected' | 'approval_cancelled' | 'approval_unavailable';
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
}
export type SecurityRiskClass = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown';
/** Bound and redact arbitrary diagnostic text before it can enter an audit record. */
export declare function redactAuditText(value: unknown, max?: number): string;
export declare function auditFilePath(stateRoot: string): string;
export declare function auditSegmentPath(stateRoot: string, index: number): string;
/** Append one bounded JSONL record, rotating whole segments when the active segment is full. */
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
