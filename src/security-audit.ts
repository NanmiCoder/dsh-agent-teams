/** Append-only, bounded, redacted security audit segments. No tool arguments or results are accepted here. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const SECURITY_AUDIT_VERSION = 1
export const MAX_AUDIT_SEGMENTS = 4
export const MAX_AUDIT_SEGMENT_BYTES = 131_072
export const MAX_AUDIT_RECORD_BYTES = 2_048
export const MAX_AUDIT_SNAPSHOT_EVENTS = 500

export type AuditEventType =
  | 'tool_attempt' | 'tool_allowed' | 'tool_failed' | 'tool_denied'
  | 'approval_requested' | 'approval_allowed' | 'approval_rejected'
  | 'approval_cancelled' | 'approval_unavailable'

export interface SecurityAuditEvent {
  readonly version: 1
  readonly id: string
  readonly ts: string
  readonly type: AuditEventType
  readonly mode: 'standard' | 'hardened'
  readonly teamId: string
  readonly memberName: string
  readonly sessionId: string
  readonly callId: string
  readonly tool: string
  readonly risk?: SecurityRiskClass
  readonly approvalRequired?: boolean
  readonly code?: string
  readonly reason?: string
}
export type SecurityRiskClass = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown'

const REDACTIONS: readonly [RegExp, string][] = [
  [/(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [REDACTED]'],
  [/(https?:\/\/)[^\/\s:@]+:[^\/\s@]+@/gi, '$1[REDACTED]@'],
  [/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]'],
  [/\b(?:ghp|gho|github_pat|xox[baprs])_[A-Za-z0-9_]{8,}/g, '[REDACTED]'],
]

/** Bound and redact arbitrary diagnostic text before it can enter an audit record. */
export function redactAuditText(value: unknown, max = 240): string {
  let text = typeof value === 'string' ? value : String(value ?? '')
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement)
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

export function auditFilePath(stateRoot: string): string { return join(stateRoot, 'security-audit.jsonl') }
export function auditSegmentPath(stateRoot: string, index: number): string {
  const active = auditFilePath(stateRoot)
  return index === 0 ? active : active.replace(/\.jsonl$/, `.${index}.jsonl`)
}

function rotateAudit(stateRoot: string): void {
  const oldest = auditSegmentPath(stateRoot, MAX_AUDIT_SEGMENTS - 1)
  rmSync(oldest, { force: true })
  for (let i = MAX_AUDIT_SEGMENTS - 2; i >= 1; i -= 1) {
    const from = auditSegmentPath(stateRoot, i)
    if (existsSync(from)) renameSync(from, auditSegmentPath(stateRoot, i + 1))
  }
  const active = auditFilePath(stateRoot)
  if (existsSync(active)) renameSync(active, auditSegmentPath(stateRoot, 1))
}

/** Append one bounded JSONL record, rotating whole segments when the active segment is full. */
export function appendSecurityAudit(stateRoot: string, event: Omit<SecurityAuditEvent, 'version' | 'id' | 'ts'>): SecurityAuditEvent {
  const full: SecurityAuditEvent = {
    version: SECURITY_AUDIT_VERSION,
    id: randomUUID(),
    ts: new Date().toISOString(),
    ...event,
    type: event.type,
    mode: event.mode,
    teamId: redactAuditText(event.teamId, 100),
    memberName: redactAuditText(event.memberName, 100),
    sessionId: redactAuditText(event.sessionId, 160),
    callId: redactAuditText(event.callId, 160),
    tool: redactAuditText(event.tool, 160),
    ...event.code === undefined ? {} : { code: redactAuditText(event.code, 80) },
    ...event.reason === undefined ? {} : { reason: redactAuditText(event.reason, 240) },
  }
  mkdirSync(stateRoot, { recursive: true })
  let line = `${JSON.stringify(full)}\n`
  if (Buffer.byteLength(line, 'utf8') > MAX_AUDIT_RECORD_BYTES) {
    line = `${JSON.stringify({ ...full, reason: redactAuditText(full.reason, 40) }).slice(0, MAX_AUDIT_RECORD_BYTES - 2)}\n`
  }
  const active = auditFilePath(stateRoot)
  const current = existsSync(active) ? statSync(active).size : 0
  if (current > 0 && current + Buffer.byteLength(line, 'utf8') > MAX_AUDIT_SEGMENT_BYTES) rotateAudit(stateRoot)
  appendFileSync(active, line, { encoding: 'utf8', mode: 0o600 })
  return full
}

export interface AuditReadResult {
  readonly events: readonly SecurityAuditEvent[]
  readonly stored: number
  readonly truncated: boolean
}

/** Read valid records from retained segments, optionally scoped to one team, returning the newest limit in chronological order. */
export function readSecurityAudit(stateRoot: string, options: { teamId?: string; limit?: number } = {}): AuditReadResult {
  const limit = Math.min(MAX_AUDIT_SNAPSHOT_EVENTS, Math.max(1, Math.trunc(options.limit ?? 100)))
  const events: SecurityAuditEvent[] = []
  for (let i = MAX_AUDIT_SEGMENTS - 1; i >= 0; i -= 1) {
    const file = auditSegmentPath(stateRoot, i)
    if (!existsSync(file)) continue
    let text: string
    try { text = readFileSync(file, 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const event = JSON.parse(line) as SecurityAuditEvent
        if (event.version !== 1 || typeof event.type !== 'string' || typeof event.ts !== 'string') continue
        if (options.teamId !== undefined && event.teamId !== options.teamId) continue
        events.push(event)
      } catch { /* a torn line never hides other valid records */ }
    }
  }
  const truncated = events.length > limit
  return { events: events.slice(-limit), stored: events.length, truncated }
}
