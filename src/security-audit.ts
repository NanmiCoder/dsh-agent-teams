/** Append-only, bounded, redacted, hash-chained security audit segments. No tool arguments or results are accepted here. */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export const SECURITY_AUDIT_VERSION = 1
export const MAX_AUDIT_SEGMENTS = 4
export const MAX_AUDIT_SEGMENT_BYTES = 131_072
export const MAX_AUDIT_RECORD_BYTES = 2_048
export const MAX_AUDIT_SNAPSHOT_EVENTS = 500
export const AUDIT_HASH_ALGORITHM = 'sha256'
export const AUDIT_GENESIS_HASH = '0'.repeat(64)
const AUDIT_ANCHOR_FILE = '.security-audit-anchor.json'
const AUDIT_LOCK_FILE = '.security-audit.lock'
const AUDIT_LOCK_STALE_MS = 10_000
const AUDIT_LOCK_TIMEOUT_MS = 3_000

export type AuditEventType =
  | 'tool_attempt' | 'tool_allowed' | 'tool_failed' | 'tool_denied'
  | 'approval_requested' | 'approval_allowed' | 'approval_rejected'
  | 'approval_cancelled' | 'approval_unavailable'
  | 'secret_reference_registered' | 'secret_lease_issued' | 'secret_lease_used'
  | 'secret_lease_denied' | 'secret_lease_revoked'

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
  /** 1-based monotonic sequence number of the hash chain (absent in legacy v0.3 records). */
  readonly seq?: number
  /** SHA-256 of the previous chained record; all-zero genesis for seq 1. */
  readonly prev?: string
  /** SHA-256 over the canonical record without this field. */
  readonly hash?: string
}
export type SecurityRiskClass = 'read_only' | 'coordination' | 'shell' | 'filesystem_write' | 'network' | 'code_execution' | 'unknown'

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g

const SECRET_REDACTIONS: readonly [RegExp, string][] = [
  [PRIVATE_KEY_BLOCK, '[REDACTED PRIVATE KEY]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\b(?:npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g, '[REDACTED]'],
  // Scheme credentials first; the generic assignment rule must not consume only the scheme word and expose the token.
  [/(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [REDACTED]'],
  [/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\s*[:=]\s*)(?!(?:Bearer|Basic)\s)[^\s,;]+/gi, '$1[REDACTED]'],
  [/([A-Za-z0-9_]*key\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]'],
  [/(https?:\/\/)[^\/\s:@]+:[^\/\s@]+@/gi, '$1[REDACTED]@'],
  [/([?&](?:access_token|token|api_key|apikey|key|secret|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)=)[^&\s#'"]+/gi, '$1[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]'],
  [/\b(?:ghp|gho|ghs|ghu|ghr|github_pat|xox[baprs])_[A-Za-z0-9_]{8,}/g, '[REDACTED]'],
]

/** Apply the secret-redaction rules only, preserving whitespace and line structure for human previews. */
export function redactSecrets(value: string): string {
  let text = value
  for (const [pattern, replacement] of SECRET_REDACTIONS) text = text.replace(pattern, replacement)
  return text
}

/** Bound and redact arbitrary diagnostic text before it can enter an audit record. */
export function redactAuditText(value: unknown, max = 240): string {
  let text = typeof value === 'string' ? value : String(value ?? '')
  text = redactSecrets(text)
  text = text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

export function auditFilePath(stateRoot: string): string { return join(stateRoot, 'security-audit.jsonl') }
export function auditSegmentPath(stateRoot: string, index: number): string {
  const active = auditFilePath(stateRoot)
  return index === 0 ? active : active.replace(/\.jsonl$/, `.${index}.jsonl`)
}
export function auditAnchorPath(stateRoot: string): string { return join(stateRoot, AUDIT_ANCHOR_FILE) }

const HASHED_KEYS = ['version', 'id', 'ts', 'type', 'mode', 'teamId', 'memberName', 'sessionId', 'callId', 'tool', 'risk', 'approvalRequired', 'code', 'reason', 'seq', 'prev'] as const
const HASHED_KEY_SET: ReadonlySet<string> = new Set(HASHED_KEYS)
const HEX64 = /^[0-9a-f]{64}$/

function canonicalAuditRecord(record: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {}
  for (const key of HASHED_KEYS) if (record[key] !== undefined) ordered[key] = record[key]
  for (const key of Object.keys(record).sort()) {
    if (key === 'hash' || HASHED_KEY_SET.has(key)) continue
    if (record[key] !== undefined) ordered[key] = record[key]
  }
  return JSON.stringify(ordered)
}

/** SHA-256 digest of an audit record (all stored fields except \`hash\`, in canonical key order). */
export function hashAuditRecord(record: Record<string, unknown>): string {
  return createHash(AUDIT_HASH_ALGORITHM).update(canonicalAuditRecord(record), 'utf8').digest('hex')
}

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** Serialize append/rotation across processes sharing a state root with an exclusive lock file. */
function withAuditLock<T>(stateRoot: string, action: () => T): T {
  const lockPath = join(stateRoot, AUDIT_LOCK_FILE)
  const started = Date.now()
  let fd: number | undefined
  for (;;) {
    try { fd = openSync(lockPath, 'wx', 0o600); break } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > AUDIT_LOCK_STALE_MS) { rmSync(lockPath, { force: true }); continue }
      } catch { continue }
      if (Date.now() - started > AUDIT_LOCK_TIMEOUT_MS) throw new Error('agent-teams: security audit lock is unavailable; refusing concurrent append')
      sleepSync(15)
    }
  }
  try {
    try { writeFileSync(fd, `${process.pid}\n`) } catch { /* lock ownership remains the open descriptor */ }
    return action()
  } finally {
    try { closeSync(fd) } catch { /* already closed */ }
    try { rmSync(lockPath, { force: true }) } catch { /* best-effort release */ }
  }
}

interface AuditHead { readonly seq: number; readonly hash: string }
interface AuditAnchor { readonly version: 1; readonly algorithm: 'sha256'; readonly head: AuditHead; readonly dropped: AuditHead | null; readonly updatedAt: string }

function isChainedRecord(value: unknown): value is SecurityAuditEvent & { seq: number; prev: string; hash: string } {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq >= 1 && typeof row.prev === 'string' && HEX64.test(row.prev) && typeof row.hash === 'string' && HEX64.test(row.hash)
}

function validHead(value: unknown): value is AuditHead {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq >= 1 && typeof row.hash === 'string' && HEX64.test(row.hash)
}

function readAnchor(stateRoot: string): AuditAnchor | undefined {
  const file = auditAnchorPath(stateRoot)
  if (!existsSync(file)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (parsed.version !== 1 || parsed.algorithm !== AUDIT_HASH_ALGORITHM || !validHead(parsed.head)) return undefined
    const dropped = parsed.dropped === null || parsed.dropped === undefined ? null : validHead(parsed.dropped) ? { seq: parsed.dropped.seq, hash: parsed.dropped.hash } : undefined
    if (dropped === undefined) return undefined
    return { version: 1, algorithm: 'sha256', head: { seq: parsed.head.seq, hash: parsed.head.hash }, dropped, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '' }
  } catch { return undefined }
}

function writeAnchor(stateRoot: string, anchor: AuditAnchor): void {
  const file = auditAnchorPath(stateRoot)
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(anchor)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/** Last hash-chained record physically present, scanning from the active segment towards older segments. */
function physicalChainHead(stateRoot: string): AuditHead | undefined {
  for (let i = 0; i < MAX_AUDIT_SEGMENTS; i += 1) {
    let text: string
    try { text = readFileSync(auditSegmentPath(stateRoot, i), 'utf8') } catch { continue }
    let head: AuditHead | undefined
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (isChainedRecord(parsed)) head = { seq: parsed.seq, hash: parsed.hash }
      } catch { /* a torn line never becomes the chain head */ }
    }
    if (head !== undefined) return head
  }
  return undefined
}

function rotateAudit(stateRoot: string, droppedBefore: AuditHead | null): AuditHead | null {
  let dropped = droppedBefore
  const oldest = auditSegmentPath(stateRoot, MAX_AUDIT_SEGMENTS - 1)
  if (existsSync(oldest)) {
    try {
      for (const line of readFileSync(oldest, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try { const parsed: unknown = JSON.parse(line); if (isChainedRecord(parsed)) dropped = { seq: parsed.seq, hash: parsed.hash } } catch { /* ignore torn lines */ }
      }
    } catch { /* dropping an unreadable oldest segment still respects retention */ }
    rmSync(oldest, { force: true })
  }
  for (let i = MAX_AUDIT_SEGMENTS - 2; i >= 1; i -= 1) {
    const from = auditSegmentPath(stateRoot, i)
    if (existsSync(from)) renameSync(from, auditSegmentPath(stateRoot, i + 1))
  }
  const active = auditFilePath(stateRoot)
  if (existsSync(active)) renameSync(active, auditSegmentPath(stateRoot, 1))
  return dropped
}

/** Append one bounded JSONL record, hash-chaining it and rotating whole segments when the active segment is full. */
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
  return withAuditLock(stateRoot, () => {
    const anchorBefore = readAnchor(stateRoot)
    const physical = physicalChainHead(stateRoot)
    const seq = Math.max(physical?.seq ?? 0, anchorBefore?.head.seq ?? 0) + 1
    const prev = physical?.hash ?? AUDIT_GENESIS_HASH
    // The persisted record is fitted under MAX_AUDIT_RECORD_BYTES with the chain
    // fields included. The logical event returned to callers keeps its full
    // bounded field values; only the at-rest copy is tightened when necessary.
    const stored: Record<string, unknown> = { ...full, seq, prev }
    const fits = (): boolean => Buffer.byteLength(`${JSON.stringify({ ...stored, hash: '0'.repeat(64) })}\n`, 'utf8') <= MAX_AUDIT_RECORD_BYTES
    if (!fits()) {
      stored.reason = redactAuditText(full.reason, 40)
      if (!fits()) delete stored.reason
      if (!fits()) { stored.code = redactAuditText(full.code, 32); if (!fits()) delete stored.code }
      if (!fits()) { stored.memberName = redactAuditText(full.memberName, 48); stored.tool = redactAuditText(full.tool, 96) }
      if (!fits()) { stored.sessionId = redactAuditText(full.sessionId, 64); stored.callId = redactAuditText(full.callId, 64) }
      if (!fits()) { stored.teamId = redactAuditText(full.teamId, 48); stored.memberName = redactAuditText(full.memberName, 24); stored.tool = redactAuditText(full.tool, 48) }
      if (!fits()) throw new Error('agent-teams: audit record cannot be bounded under MAX_AUDIT_RECORD_BYTES')
    }
    const hash = hashAuditRecord(stored)
    stored.hash = hash
    const line = `${JSON.stringify(stored)}\n`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (lineBytes > MAX_AUDIT_RECORD_BYTES) throw new Error('agent-teams: bounded audit record exceeded MAX_AUDIT_RECORD_BYTES')
    const active = auditFilePath(stateRoot)
    const current = existsSync(active) ? statSync(active).size : 0
    let dropped = anchorBefore?.dropped ?? null
    if (current > 0 && current + lineBytes > MAX_AUDIT_SEGMENT_BYTES) dropped = rotateAudit(stateRoot, dropped)
    appendFileSync(active, line, { encoding: 'utf8', mode: 0o600 })
    writeAnchor(stateRoot, { version: 1, algorithm: 'sha256', head: { seq, hash }, dropped, updatedAt: new Date().toISOString() })
    return { ...full, seq, prev, hash }
  })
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

export interface AuditVerificationIssue {
  readonly code: string
  readonly severity: 'tamper' | 'warning'
  readonly segment: string
  readonly line?: number
  readonly seq?: number
  readonly detail: string
}

export interface AuditVerificationResult {
  readonly ok: boolean
  readonly status: 'empty' | 'legacy' | 'intact' | 'tampered'
  readonly algorithm: 'sha256'
  readonly segments: number
  readonly records: number
  readonly chained: number
  readonly unchained: number
  readonly head?: AuditHead
  readonly dropped?: AuditHead | null
  readonly anchorHead?: AuditHead
  readonly issues: readonly AuditVerificationIssue[]
  readonly note: string
}

const AUDIT_VERIFY_NOTE = 'SHA-256 hash chain plus a local head anchor: edits, reordering, forged records and suffix truncation within retained data are detected. The anchor is an ordinary local file with the same filesystem permissions as the segments; it is not WORM or remote-attested, so an attacker who can rewrite both segments and anchor consistently can forge a self-consistent history. Rotation intentionally drops the oldest segment; its boundary is checked against the anchor.'

/**
 * Verify the retained audit log: per-record hashes, seq/prev linkage, retention boundary and the local head anchor.
 * Read-only and never throws for tampered content (filesystem read failures are reported as issues).
 */
export function verifySecurityAudit(stateRoot: string): AuditVerificationResult {
  const issues: AuditVerificationIssue[] = []
  let segments = 0
  let records = 0
  let chained = 0
  let unchained = 0
  let previous: (SecurityAuditEvent & { seq: number; prev: string; hash: string }) | undefined
  let firstChained: (SecurityAuditEvent & { seq: number; prev: string; hash: string }) | undefined
  const anchor = readAnchor(stateRoot)
  const anchorFile = auditAnchorPath(stateRoot)
  if (existsSync(anchorFile) && anchor === undefined) issues.push({ code: 'anchor_invalid', severity: 'tamper', segment: AUDIT_ANCHOR_FILE, detail: 'audit anchor exists but cannot be parsed as a v1 sha256 anchor' })
  const droppedRef = anchor?.dropped ?? undefined

  for (let i = MAX_AUDIT_SEGMENTS - 1; i >= 0; i -= 1) {
    const file = auditSegmentPath(stateRoot, i)
    if (!existsSync(file)) continue
    let text: string
    try { text = readFileSync(file, 'utf8') } catch (error: unknown) {
      issues.push({ code: 'segment_unreadable', severity: 'tamper', segment: String(i), detail: `retained segment cannot be read: ${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    segments += 1
    const endsWithNewline = text.endsWith('\n')
    const lines = text.split('\n')
    const lastNonEmpty = lines.reduce((last, line, index) => line.trim() === '' ? last : index, -1)
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex] ?? ''
      if (line.trim() === '') continue
      const lineNo = lineIndex + 1
      let parsed: Record<string, unknown>
      try {
        const value: unknown = JSON.parse(line)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
        parsed = value as Record<string, unknown>
      } catch {
        const finalTorn = i === 0 && lineIndex === lastNonEmpty && !endsWithNewline
        issues.push(finalTorn
          ? { code: 'torn_tail', severity: 'warning', segment: String(i), line: lineNo, detail: 'last line of the active segment is incomplete (torn write); it is ignored by readers' }
          : { code: 'malformed_record', severity: 'tamper', segment: String(i), line: lineNo, detail: 'non-empty audit line is not valid JSON' })
        continue
      }
      if (parsed.version !== 1 || typeof parsed.type !== 'string' || typeof parsed.ts !== 'string' || typeof parsed.id !== 'string') {
        issues.push({ code: 'malformed_record', severity: 'tamper', segment: String(i), line: lineNo, detail: 'audit line does not have the v1 record shape' })
        continue
      }
      records += 1
      const row = parsed as unknown as SecurityAuditEvent
      if (!isChainedRecord(row)) {
        unchained += 1
        issues.push({ code: 'legacy_unchained_record', severity: 'warning', segment: String(i), line: lineNo, detail: 'pre-v0.4 record without chain fields; its content integrity cannot be verified' })
        if (chained > 0) issues.push({ code: 'chain_order_violation', severity: 'tamper', segment: String(i), line: lineNo, detail: 'unchained legacy record appears after chained records' })
        continue
      }
      chained += 1
      if (firstChained === undefined) firstChained = row
      const expectedHash = hashAuditRecord(parsed)
      if (expectedHash !== row.hash) issues.push({ code: 'hash_mismatch', severity: 'tamper', segment: String(i), line: lineNo, seq: row.seq, detail: `record content hashes to ${expectedHash.slice(0, 16)}… but the record claims ${row.hash.slice(0, 16)}…` })
      if (previous === undefined) {
        if (droppedRef !== undefined && droppedRef !== null) {
          if (row.seq !== droppedRef.seq + 1 || row.prev !== droppedRef.hash) issues.push({ code: 'retention_gap', severity: 'tamper', segment: String(i), line: lineNo, seq: row.seq, detail: `first retained chained record (seq ${row.seq}) does not continue the anchored dropped head (seq ${droppedRef.seq}); retained history is missing or was reordered` })
        } else if (row.seq !== 1) {
          issues.push({ code: 'missing_history', severity: 'tamper', segment: String(i), line: lineNo, seq: row.seq, detail: `first retained chained record has seq ${row.seq} but no retention boundary is anchored` })
        } else if (row.prev !== AUDIT_GENESIS_HASH) {
          issues.push({ code: 'chain_break', severity: 'tamper', segment: String(i), line: lineNo, seq: row.seq, detail: 'first chained record does not reference the genesis hash' })
        }
      } else {
        if (row.seq !== previous.seq + 1) issues.push({ code: row.seq <= previous.seq ? 'sequence_repeated' : 'sequence_gap', severity: 'tamper', segment: String(i), line: lineNo, seq: row.seq, detail: `expected seq ${previous.seq + 1}, found seq ${row.seq}` })
        if (row.prev !== previous.hash) issues.push({ code: 'chain_break', severity: 'tamper', segment: String(i), line: lineNo, seq: row.seq, detail: `record seq ${row.seq} does not reference the stored hash of seq ${previous.seq}` })
      }
      previous = row
    }
  }

  let anchorHead: AuditHead | undefined
  if (anchor !== undefined) {
    anchorHead = anchor.head
    if (chained === 0) {
      if (records > 0 || anchor.head.seq > 0) issues.push({ code: 'chained_history_missing', severity: 'tamper', segment: AUDIT_ANCHOR_FILE, detail: `anchor records head seq ${anchor.head.seq}, but no chained records remain in retained segments` })
    } else if (previous !== undefined) {
      if (anchor.head.seq > previous.seq) issues.push({ code: 'tail_truncated', severity: 'tamper', segment: AUDIT_ANCHOR_FILE, seq: previous.seq, detail: `anchor records head seq ${anchor.head.seq} but the newest retained chained record is seq ${previous.seq}; trailing records are missing` })
      else if (anchor.head.seq < previous.seq) issues.push({ code: 'anchor_lag', severity: 'warning', segment: AUDIT_ANCHOR_FILE, seq: previous.seq, detail: `anchor is behind the log (anchor seq ${anchor.head.seq}, newest record seq ${previous.seq}); a crash between append and anchor update leaves this state` })
      else if (anchor.head.hash !== previous.hash) issues.push({ code: 'anchor_mismatch', severity: 'tamper', segment: AUDIT_ANCHOR_FILE, seq: previous.seq, detail: 'anchor head hash differs from the newest retained chained record' })
    }
  } else if (chained > 0 && !existsSync(anchorFile)) {
    issues.push({ code: 'anchor_missing', severity: 'warning', segment: AUDIT_ANCHOR_FILE, detail: 'head anchor is absent; record hashes still verify but suffix truncation cannot be detected' })
  }

  const tampered = issues.some(issue => issue.severity === 'tamper')
  const status: AuditVerificationResult['status'] = tampered ? 'tampered' : records === 0 ? 'empty' : chained === 0 ? 'legacy' : 'intact'
  return {
    ok: !tampered,
    status,
    algorithm: 'sha256',
    segments,
    records,
    chained,
    unchained,
    ...previous === undefined ? {} : { head: { seq: previous.seq, hash: previous.hash } },
    ...anchor === undefined ? {} : { dropped: anchor.dropped, anchorHead: anchor.head },
    issues,
    note: AUDIT_VERIFY_NOTE,
  }
}