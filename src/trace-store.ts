/**
 * Durable, bounded, redacted trace ledger for AgentTeams v0.4.
 *
 * This module is a self-contained domain/storage layer: it imports only Node
 * built-ins, never the host, never the team state files and never shared
 * runtime glue. Integration code feeds it caller-timestamped, metadata-only
 * trace events and reads correlated pages or portable replay bundles back.
 *
 * Guarantees:
 * - Typed events for model / tool / approval / retry / task / status with
 *   callers' timestamps, optional duration and status, plus team / member /
 *   task / attempt / request / span correlation.
 * - Metadata only. Unknown top-level fields are rejected, content-like
 *   metadata keys (prompt, messages, reasoning, thinking, content, ...) are
 *   dropped, secret-named metadata values are replaced, and every remaining
 *   string is passed through redactTraceString() (URL credentials, bearer /
 *   basic / token schemes, env-like secret assignments, well-known key
 *   formats). Redaction runs again on every read so tampered files cannot
 *   leak a recognized secret through query or export.
 * - Incremental JSONL segments with a total order assigned under a
 *   cross-process lock file. A partial or corrupt tail is repaired before the
 *   next append; corrupt middle lines, oversize lines and out-of-order lines
 *   are skipped and counted as diagnostics on read.
 * - Bounded rotation: at most maxSegments newest segments are kept and no
 *   written segment exceeds maxSegmentBytes. Events whose serialized record
 *   exceeds maxEventBytes are rejected before any write.
 * - Deterministic, portable replay bundles: canonical JSON, SHA-256 digest,
 *   no clock, no host name, no absolute paths, no random ids.
 *
 * Honest limits: redaction is pattern-based defense in depth for telemetry
 * strings; it cannot recognize an arbitrary high-entropy secret with no
 * recognizable shape. Callers must not put credentials, prompts, raw outputs
 * or private chain-of-thought into metadata in the first place. The lock is a
 * local filesystem advisory lock with mtime-based stale recovery, not a
 * distributed lock for network shares. One append is one JSONL line, not a
 * multi-event transaction across crashes.
 *
 * @module dsh-agent-teams/trace-store
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, stat, truncate, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve as resolvePath, basename } from 'node:path'
import { discardIncompleteLockFile, isLockContentionError, reclaimStaleLockFile, releaseOwnedLockFile, retryLockFilesystemOperation } from './file-lock.ts'

export const TRACE_RECORD_VERSION = 1 as const
export const TRACE_BUNDLE_SCHEMA = 'agent-teams-trace-bundle' as const
export const TRACE_BUNDLE_VERSION = 1 as const
export const TRACE_REDACTED = '[REDACTED]' as const
export const TRACE_TRUNCATED_SUFFIX = '[truncated]' as const

export const TRACE_EVENT_KINDS = ['model', 'tool', 'approval', 'retry', 'task', 'status'] as const
export type TraceEventKind = (typeof TRACE_EVENT_KINDS)[number]

export const TRACE_EVENT_STATUSES = ['ok', 'error', 'pending', 'cancelled', 'skipped'] as const
export type TraceEventStatus = (typeof TRACE_EVENT_STATUSES)[number]

export const TRACE_APPROVAL_DECISIONS = ['approved', 'denied', 'expired', 'pending'] as const
export type TraceApprovalDecision = (typeof TRACE_APPROVAL_DECISIONS)[number]

export const TRACE_DEFAULT_MAX_SEGMENT_BYTES = 1_048_576
export const TRACE_DEFAULT_MAX_SEGMENTS = 8
export const TRACE_DEFAULT_MAX_EVENT_BYTES = 32_768
export const TRACE_DEFAULT_MAX_QUERY_LIMIT = 1000
export const TRACE_DEFAULT_QUERY_LIMIT = 100
export const TRACE_DEFAULT_LOCK_TIMEOUT_MS = 10_000
export const TRACE_DEFAULT_LOCK_STALE_MS = 30_000
export const TRACE_MAX_METADATA_KEYS = 64
export const TRACE_MAX_METADATA_KEY_LENGTH = 64
export const TRACE_MAX_METADATA_VALUE_LENGTH = 512
export const TRACE_MAX_STRING_FIELD_LENGTH = 256
export const TRACE_MAX_IDENTIFIER_LENGTH = 160

const SEGMENT_FILE_PATTERN = /^segment-(\d+)\.jsonl$/
const LOCK_FILE_NAME = '.trace.lock'
const LOCK_RETRY_BASE_MS = 4
const LOCK_RETRY_MAX_MS = 50

export type TraceStoreErrorCode =
  | 'invalid_config'
  | 'invalid_event'
  | 'invalid_query'
  | 'event_too_large'
  | 'lock_timeout'
  | 'invalid_bundle'

/** Typed error thrown for malformed configuration, events, queries, bundles or lock timeout. */
export class TraceStoreError extends Error {
  readonly code: TraceStoreErrorCode
  /** Offending logical field (for example metadata.apiKey) when one is known. */
  readonly field?: string

  constructor(code: TraceStoreErrorCode, message: string, field?: string) {
    super(message)
    this.name = 'TraceStoreError'
    this.code = code
    if (field !== undefined) this.field = field
  }
}

/** Metadata accepts only flat scalar values. */
export type TraceMetadataValue = string | number | boolean | null
export type TraceMetadata = Readonly<Record<string, TraceMetadataValue>>

export interface TraceEventBase {
  /** Caller-supplied epoch milliseconds. Stored verbatim; ordering is by append sequence, not by at. */
  readonly at: number
  readonly status: TraceEventStatus
  readonly teamId: string
  readonly memberId?: string
  readonly taskId?: string
  readonly attemptId?: string
  readonly requestId?: string
  readonly spanId?: string
  readonly parentSpanId?: string
  /** Optional non-negative duration in milliseconds. */
  readonly durationMs?: number
  readonly metadata?: TraceMetadata
}

export interface ModelTraceEvent extends TraceEventBase {
  readonly kind: 'model'
  readonly model?: string
  readonly provider?: string
}

export interface ToolTraceEvent extends TraceEventBase {
  readonly kind: 'tool'
  readonly toolName?: string
}

export interface ApprovalTraceEvent extends TraceEventBase {
  readonly kind: 'approval'
  readonly approvalId?: string
  readonly decision?: TraceApprovalDecision
}

export interface RetryTraceEvent extends TraceEventBase {
  readonly kind: 'retry'
  readonly retryIndex?: number
  readonly errorCode?: string
}

export interface TaskTraceEvent extends TraceEventBase {
  readonly kind: 'task'
  readonly taskAction?: string
}

export interface StatusTraceEvent extends TraceEventBase {
  readonly kind: 'status'
  readonly state?: string
}

export type TraceEvent =
  | ModelTraceEvent
  | ToolTraceEvent
  | ApprovalTraceEvent
  | RetryTraceEvent
  | TaskTraceEvent
  | StatusTraceEvent

/** Input accepted by append(); same shape as a validated TraceEvent. */
export type TraceEventInput = TraceEvent

/** A persisted trace event with its store-assigned total-order sequence number (>= 1). */
export type TraceRecord = TraceEvent & { readonly seq: number }

export interface TraceStoreOptions {
  /** Directory that holds segment-*.jsonl files and the advisory lock. */
  readonly dir: string
  readonly maxSegmentBytes?: number
  readonly maxSegments?: number
  readonly maxEventBytes?: number
  readonly maxQueryLimit?: number
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
}

interface ResolvedTraceStoreOptions {
  readonly dir: string
  readonly maxSegmentBytes: number
  readonly maxSegments: number
  readonly maxEventBytes: number
  readonly maxQueryLimit: number
  readonly lockTimeoutMs: number
  readonly lockStaleMs: number
}

export interface TraceAppendResult {
  readonly seq: number
  /** Segment file name only (never an absolute path). */
  readonly segment: string
  /** Serialized line size in bytes including the trailing newline. */
  readonly bytes: number
  /** True when this event was written into a newly rotated segment. */
  readonly rotated: boolean
  /** True when this operation repaired a partial or corrupt tail before writing. */
  readonly repairedTail: boolean
  /** Number of invalid trailing bytes removed by tail repair during this operation. */
  readonly recoveredTailBytes: number
  /** Number of oldest segments deleted to respect maxSegments during this operation. */
  readonly prunedSegments: number
}

export interface TraceQueryFilter {
  readonly kinds?: readonly TraceEventKind[]
  readonly statuses?: readonly TraceEventStatus[]
  readonly teamId?: string
  readonly memberId?: string
  readonly taskId?: string
  readonly attemptId?: string
  readonly requestId?: string
  readonly spanId?: string
  readonly parentSpanId?: string
  /** Inclusive lower bound on event.at. */
  readonly from?: number
  /** Inclusive upper bound on event.at. */
  readonly to?: number
  /** Exclusive lower bound on seq. */
  readonly afterSeq?: number
  /** Opaque cursor returned by a previous page. */
  readonly cursor?: string | null
  /** Page size, 1..maxQueryLimit; defaults to min(100, maxQueryLimit). */
  readonly limit?: number
}

export type TraceExportFilter = Omit<TraceQueryFilter, 'limit' | 'cursor'>

export interface TraceStoreDiagnostics {
  readonly segmentsScanned: number
  readonly linesScanned: number
  readonly corruptLines: number
  readonly oversizeLines: number
  readonly outOfOrderLines: number
}

export interface TraceQueryPage {
  readonly records: TraceRecord[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
  readonly diagnostics: TraceStoreDiagnostics
}

export interface TraceBundleDigest {
  readonly algorithm: 'sha256'
  readonly value: string
}

export interface TraceBundle {
  readonly schema: typeof TRACE_BUNDLE_SCHEMA
  readonly version: typeof TRACE_BUNDLE_VERSION
  readonly digest: TraceBundleDigest
  readonly eventCount: number
  readonly firstSeq: number | null
  readonly lastSeq: number | null
  /** Canonical records in strictly increasing seq order; replay consumes them in this order. */
  readonly events: readonly TraceRecord[]
}

export interface TraceBundleWriteResult {
  readonly path: string
  readonly eventCount: number
  readonly firstSeq: number | null
  readonly lastSeq: number | null
  readonly digest: string
  readonly bytes: number
}

/* -------------------------------------------------------------------------- */
/* Redaction and metadata sanitization                                        */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizedKeyName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

const CONTENT_KEY_EXACT = new Set<string>([
  'input', 'inputs', 'output', 'outputs', 'text', 'body', 'raw', 'rawinput', 'rawoutput', 'rawtext',
  'response', 'responses', 'responsebody', 'requestbody', 'completion', 'completions', 'content',
  'contents', 'prompt', 'prompts', 'message', 'messages', 'reasoning', 'thinking', 'thought', 'thoughts',
  'chainofthought', 'transcript', 'transcripts', 'conversation', 'conversations', 'arguments', 'args',
  'params', 'parameters', 'payload', 'payloads', 'headers', 'header', 'choices', 'delta', 'deltas',
  'chunk', 'chunks', 'snippet', 'excerpt', 'toolarguments', 'tooloutput', 'toolinput', 'systemprompt',
  'usermessage', 'assistantmessage',
])

const CONTENT_KEY_SUFFIXES = [
  'prompt', 'prompts', 'message', 'messages', 'content', 'contents', 'reasoning', 'thinking', 'thought',
  'thoughts', 'transcript', 'completion', 'completions', 'body', 'payload', 'arguments', 'args', 'text',
  'raw', 'rawinput', 'rawoutput', 'response', 'responses', 'output', 'outputs', 'input', 'inputs',
  'snippet', 'excerpt',
]

const SECRET_KEY_SUFFIXES = [
  'password', 'passwd', 'passphrase', 'secret', 'apikey', 'accesskey', 'privatekey', 'secretkey',
  'signingkey', 'encryptionkey', 'masterkey', 'authorization', 'proxyauthorization', 'cookie', 'setcookie',
  'credentials', 'credential', 'bearertoken', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken',
  'sessiontoken', 'apitoken', 'token', 'pwd', 'key',
]

const SECRET_KEY_FRAGMENTS = [
  'password', 'passwd', 'passphrase', 'secret', 'apikey', 'authorization', 'credential', 'privatekey',
  'accesskey', 'cookie', 'bearer',
]

/**
 * True when a metadata key names raw model / prompt / message content or
 * private reasoning. Such keys are dropped before anything is stored.
 */
export function isTraceContentKey(key: string): boolean {
  const normalized = normalizedKeyName(key)
  if (CONTENT_KEY_EXACT.has(normalized)) return true
  return CONTENT_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/** True when a metadata or env-like assignment key names a credential carrier. */
export function isTraceSecretKey(key: string): boolean {
  const normalized = normalizedKeyName(key)
  if (normalized.length === 0) return false
  if (SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true
  return SECRET_KEY_FRAGMENTS.some((fragment) => normalized.includes(fragment))
}

function redactSecretAssignments(input: string): string {
  let out = ''
  let copied = 0
  let i = 0
  const length = input.length
  while (i < length) {
    const ch = input[i]!
    let quote = ''
    let quoteEscaped = false
    let keyStart = i
    if (ch === '"' || ch === "'") {
      quote = ch
      keyStart = i + 1
    } else if (ch === '\\' && (input[i + 1] === '"' || input[i + 1] === "'")) {
      // JSON-escaped quoted key inside a string value: \"password\":\"secret\"
      quote = input[i + 1]!
      quoteEscaped = true
      keyStart = i + 2
    }
    if (keyStart >= length) break
    if (!/[A-Za-z_]/.test(input[keyStart]!)) {
      i += 1
      continue
    }
    // Unquoted keys must start on a boundary so we never match inside a longer word.
    if (quote === '' && i > 0 && /[A-Za-z0-9_.-]/.test(input[i - 1]!)) {
      i += 1
      continue
    }
    let keyEnd = keyStart
    while (keyEnd < length && keyEnd - keyStart <= 64 && /[A-Za-z0-9_.-]/.test(input[keyEnd]!)) keyEnd += 1
    const keyLength = keyEnd - keyStart
    if (keyLength === 0 || keyLength > 64 || (keyEnd < length && /[A-Za-z0-9_.-]/.test(input[keyEnd]!))) {
      i += 1
      continue
    }
    let p = keyEnd
    if (quote !== '') {
      if (quoteEscaped) {
        if (input[p] !== '\\' || input[p + 1] !== quote) {
          i += 1
          continue
        }
        p += 2
      } else {
        if (input[p] !== quote) {
          i += 1
          continue
        }
        p += 1
      }
    }
    while (p < length && (input[p] === ' ' || input[p] === '\t')) p += 1
    const separator = input[p]
    if (separator !== ':' && separator !== '=') {
      i += 1
      continue
    }
    p += 1
    while (p < length && (input[p] === ' ' || input[p] === '\t')) p += 1
    if (p >= length) {
      i += 1
      continue
    }
    const key = input.slice(keyStart, keyEnd)
    if (!isTraceSecretKey(key)) {
      // Do not consume the value: a non-secret outer assignment may contain a nested secret assignment.
      i += 1
      continue
    }
    const valueStart = p
    let valueEnd = p
    let replacement = TRACE_REDACTED
    const valueFirst = input[p]!
    const valueEscaped = valueFirst === '\\' && (input[p + 1] === '"' || input[p + 1] === "'")
    if (valueFirst === '"' || valueFirst === "'" || valueEscaped) {
      const valueQuote = valueEscaped ? input[p + 1]! : valueFirst
      let q = p + (valueEscaped ? 2 : 1)
      while (q < length) {
        if (input[q] === '\\') {
          // In an escaped value the closing delimiter is backslash+quote; in a plain quoted value an
          // escaped quote is content, not the closing delimiter.
          if (valueEscaped && input[q + 1] === valueQuote) { q += 2; break }
          q += 2
          continue
        }
        if (!valueEscaped && input[q] === valueQuote) { q += 1; break }
        q += 1
      }
      valueEnd = Math.min(q, length)
      const delimiter = valueEscaped ? '\\' + valueQuote : valueQuote
      replacement = delimiter + TRACE_REDACTED + delimiter
    } else {
      const scheme = /^(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]+/i.exec(input.slice(p, p + 512))
      if (scheme !== null) {
        valueEnd = p + scheme[0].length
      } else {
        let q = p
        while (q < length && !/[\s,;&"']/.test(input[q]!)) q += 1
        valueEnd = q
      }
      if (valueEnd === valueStart) {
        i += 1
        continue
      }
      replacement = TRACE_REDACTED
    }
    out += input.slice(copied, valueStart) + replacement
    copied = valueEnd
    i = valueEnd
  }
  if (copied === 0) return input
  return out + input.slice(copied)
}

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
export function redactTraceString(value: string): string {
  let out = value
  // 1. PEM private key blocks first: assignment scanning would otherwise mangle the BEGIN marker.
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, TRACE_REDACTED)
  // 2. URL credentials: scheme://[REDACTED]@host.
  out = out.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\/\s@]+)@/g, '$1' + TRACE_REDACTED + '@')
  // 3. Env-like / header-like assignments whose key names a secret.
  out = redactSecretAssignments(out)
  // 4. Standalone bearer / basic / token credentials.
  out = out.replace(/\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{2,}/gi, (_match: string, scheme: string) => scheme + ' ' + TRACE_REDACTED)
  // 5. JWTs.
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\b/g, TRACE_REDACTED)
  // 6. Well-known provider key formats.
  out = out.replace(/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|ghr|glpat|npm|pypi)[_-][A-Za-z0-9_-]{8,}/g, TRACE_REDACTED)
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, TRACE_REDACTED)
  out = out.replace(/\bxox[a-z]?-[A-Za-z0-9-]{8,}/g, TRACE_REDACTED)
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, TRACE_REDACTED)
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, TRACE_REDACTED)
  out = out.replace(/\bhf_[A-Za-z0-9]{16,}\b/g, TRACE_REDACTED)
  return out
}

function truncateString(value: string, maxChars: number): string {
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  return chars.slice(0, maxChars).join('') + TRACE_TRUNCATED_SUFFIX
}

/**
 * Sanitize arbitrary metadata into flat, redacted, key-sorted metadata.
 * Content-like keys are dropped; secret-like keys get [REDACTED]; other
 * strings are redacted and truncated to TRACE_MAX_METADATA_VALUE_LENGTH
 * characters; non-scalar values and non-finite numbers throw invalid_event.
 */
export function sanitizeTraceMetadata(metadata: unknown, field = 'metadata'): TraceMetadata {
  if (metadata === undefined) return {}
  if (!isPlainObject(metadata)) {
    throw new TraceStoreError('invalid_event', field + ' must be a flat object of scalar values', field)
  }
  const keys = Object.keys(metadata)
  if (keys.length > TRACE_MAX_METADATA_KEYS) {
    throw new TraceStoreError('invalid_event', field + ' has more than ' + TRACE_MAX_METADATA_KEYS + ' keys', field)
  }
  const result: Record<string, TraceMetadataValue> = {}
  for (const key of keys.sort()) {
    const value = metadata[key]
    if (value === undefined) continue
    if (key.length === 0 || key.length > TRACE_MAX_METADATA_KEY_LENGTH || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      throw new TraceStoreError('invalid_event', field + ' contains an invalid key', field + '.' + key)
    }
    if (isTraceContentKey(key)) continue
    if (isTraceSecretKey(key)) {
      result[key] = TRACE_REDACTED
      continue
    }
    if (value === null || typeof value === 'boolean') {
      result[key] = value
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new TraceStoreError('invalid_event', field + '.' + key + ' must be a finite number', field + '.' + key)
      }
      result[key] = value
    } else if (typeof value === 'string') {
      result[key] = truncateString(redactTraceString(value), TRACE_MAX_METADATA_VALUE_LENGTH)
    } else {
      throw new TraceStoreError('invalid_event', field + '.' + key + ' must be a scalar value', field + '.' + key)
    }
  }
  return result
}

/* -------------------------------------------------------------------------- */
/* Event normalization                                                        */
/* -------------------------------------------------------------------------- */

const BASE_FIELDS = [
  'kind', 'at', 'status', 'teamId', 'memberId', 'taskId', 'attemptId', 'requestId', 'spanId',
  'parentSpanId', 'durationMs', 'metadata',
] as const

const KIND_FIELDS: Readonly<Record<TraceEventKind, readonly string[]>> = {
  model: ['model', 'provider'],
  tool: ['toolName'],
  approval: ['approvalId', 'decision'],
  retry: ['retryIndex', 'errorCode'],
  task: ['taskAction'],
  status: ['state'],
}

const CANONICAL_FIELD_ORDER = [
  'kind', 'at', 'status', 'teamId', 'memberId', 'taskId', 'attemptId', 'requestId', 'spanId',
  'parentSpanId', 'durationMs', 'model', 'provider', 'toolName', 'approvalId', 'decision', 'retryIndex',
  'errorCode', 'taskAction', 'state', 'metadata',
] as const

function isEventKind(value: unknown): value is TraceEventKind {
  return typeof value === 'string' && (TRACE_EVENT_KINDS as readonly string[]).includes(value)
}

function isEventStatus(value: unknown): value is TraceEventStatus {
  return typeof value === 'string' && (TRACE_EVENT_STATUSES as readonly string[]).includes(value)
}

function invalidEvent(message: string, field?: string): never {
  throw new TraceStoreError('invalid_event', message, field)
}

function normalizeIdentifier(input: Record<string, unknown>, field: string, required: boolean): string | undefined {
  const value = input[field]
  if (value === undefined) {
    if (required) invalidEvent(field + ' is required', field)
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0) invalidEvent(field + ' must be a non-empty string', field)
  if (value.length > TRACE_MAX_IDENTIFIER_LENGTH) invalidEvent(field + ' exceeds ' + TRACE_MAX_IDENTIFIER_LENGTH + ' characters', field)
  if (/[\u0000-\u001f\u007f]/.test(value)) invalidEvent(field + ' must not contain control characters', field)
  return redactTraceString(value)
}

function normalizeStringField(input: Record<string, unknown>, field: string): string | undefined {
  const value = input[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) invalidEvent(field + ' must be a non-empty string', field)
  if (value.length > TRACE_MAX_STRING_FIELD_LENGTH) invalidEvent(field + ' exceeds ' + TRACE_MAX_STRING_FIELD_LENGTH + ' characters', field)
  if (/[\u0000-\u001f\u007f]/.test(value)) invalidEvent(field + ' must not contain control characters', field)
  return redactTraceString(value)
}

/**
 * Validate and canonicalize one trace event: allow-list top-level fields,
 * redact strings, sanitize metadata and drop content-like keys. Throws
 * TraceStoreError with code invalid_event on malformed input.
 */
export function normalizeTraceEvent(input: unknown): TraceEvent {
  if (!isPlainObject(input)) invalidEvent('trace event must be an object')
  const kind = input['kind']
  if (!isEventKind(kind)) invalidEvent('kind must be one of ' + TRACE_EVENT_KINDS.join(', '), 'kind')
  const allowed = new Set<string>([...BASE_FIELDS, ...(KIND_FIELDS[kind] ?? [])])
  for (const key of Object.keys(input)) {
    if (input[key] === undefined) continue
    if (!allowed.has(key)) {
      invalidEvent('field "' + key + '" is not allowed in a ' + kind + ' trace event; only metadata-only trace fields are stored', key)
    }
  }
  const at = input['at']
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    invalidEvent('at must be a non-negative safe integer epoch milliseconds', 'at')
  }
  const status = input['status']
  if (!isEventStatus(status)) invalidEvent('status must be one of ' + TRACE_EVENT_STATUSES.join(', '), 'status')
  const teamId = normalizeIdentifier(input, 'teamId', true)
  const memberId = normalizeIdentifier(input, 'memberId', false)
  const taskId = normalizeIdentifier(input, 'taskId', false)
  const attemptId = normalizeIdentifier(input, 'attemptId', false)
  const requestId = normalizeIdentifier(input, 'requestId', false)
  const spanId = normalizeIdentifier(input, 'spanId', false)
  const parentSpanId = normalizeIdentifier(input, 'parentSpanId', false)

  const durationValue = input['durationMs']
  let durationMs: number | undefined
  if (durationValue !== undefined) {
    if (typeof durationValue !== 'number' || !Number.isFinite(durationValue) || durationValue < 0 || durationValue > Number.MAX_SAFE_INTEGER) {
      invalidEvent('durationMs must be a finite non-negative number', 'durationMs')
    }
    durationMs = durationValue
  }

  const fields: Record<string, unknown> = { kind, at, status, teamId }
  if (memberId !== undefined) fields['memberId'] = memberId
  if (taskId !== undefined) fields['taskId'] = taskId
  if (attemptId !== undefined) fields['attemptId'] = attemptId
  if (requestId !== undefined) fields['requestId'] = requestId
  if (spanId !== undefined) fields['spanId'] = spanId
  if (parentSpanId !== undefined) fields['parentSpanId'] = parentSpanId
  if (durationMs !== undefined) fields['durationMs'] = durationMs

  if (kind === 'model') {
    const model = normalizeStringField(input, 'model')
    const provider = normalizeStringField(input, 'provider')
    if (model !== undefined) fields['model'] = model
    if (provider !== undefined) fields['provider'] = provider
  } else if (kind === 'tool') {
    const toolName = normalizeStringField(input, 'toolName')
    if (toolName !== undefined) fields['toolName'] = toolName
  } else if (kind === 'approval') {
    const approvalId = normalizeIdentifier(input, 'approvalId', false)
    if (approvalId !== undefined) fields['approvalId'] = approvalId
    const decision = input['decision']
    if (decision !== undefined) {
      if (typeof decision !== 'string' || !(TRACE_APPROVAL_DECISIONS as readonly string[]).includes(decision)) {
        invalidEvent('decision must be one of ' + TRACE_APPROVAL_DECISIONS.join(', '), 'decision')
      }
      fields['decision'] = decision
    }
  } else if (kind === 'retry') {
    const retryIndex = input['retryIndex']
    if (retryIndex !== undefined) {
      if (typeof retryIndex !== 'number' || !Number.isSafeInteger(retryIndex) || retryIndex < 0) {
        invalidEvent('retryIndex must be a non-negative safe integer', 'retryIndex')
      }
      fields['retryIndex'] = retryIndex
    }
    const errorCode = normalizeStringField(input, 'errorCode')
    if (errorCode !== undefined) fields['errorCode'] = errorCode
  } else if (kind === 'task') {
    const taskAction = normalizeStringField(input, 'taskAction')
    if (taskAction !== undefined) fields['taskAction'] = taskAction
  } else if (kind === 'status') {
    const state = normalizeStringField(input, 'state')
    if (state !== undefined) fields['state'] = state
  }

  const metadata = sanitizeTraceMetadata(input['metadata'])
  if (Object.keys(metadata).length > 0) fields['metadata'] = metadata

  // Rebuild in canonical field order so stored JSON and bundle bytes are stable.
  const canonical: Record<string, unknown> = {}
  for (const key of CANONICAL_FIELD_ORDER) {
    if (fields[key] !== undefined) canonical[key] = fields[key]
  }
  return canonical as unknown as TraceEvent
}

/* -------------------------------------------------------------------------- */
/* Canonical records, storage lines and bundles                               */
/* -------------------------------------------------------------------------- */

function canonicalRecordObject(record: TraceRecord): Record<string, unknown> {
  const obj: Record<string, unknown> = { seq: record.seq }
  for (const key of CANONICAL_FIELD_ORDER) {
    const value = (record as unknown as Record<string, unknown>)[key]
    if (value !== undefined) obj[key] = value
  }
  return obj
}

function serializeEnvelope(seq: number, event: TraceEvent): string {
  return JSON.stringify({ v: TRACE_RECORD_VERSION, seq, event })
}

function tryParseStoredLine(text: string): TraceRecord | undefined {
  let source = text
  if (source.length > 0 && source.charCodeAt(0) === 0xFEFF) source = source.slice(1)
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    return undefined
  }
  if (!isPlainObject(raw)) return undefined
  const keys = Object.keys(raw)
  if (keys.length !== 3 || !('v' in raw) || !('seq' in raw) || !('event' in raw)) return undefined
  if (raw['v'] !== TRACE_RECORD_VERSION) return undefined
  const seq = raw['seq']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return undefined
  let event: TraceEvent
  try {
    event = normalizeTraceEvent(raw['event'])
  } catch {
    return undefined
  }
  return { seq, ...event } as TraceRecord
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isSafeSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function normalizeRecordForBundle(input: unknown): TraceRecord {
  if (!isPlainObject(input)) throw new TraceStoreError('invalid_bundle', 'bundle event must be an object')
  const seq = input['seq']
  if (!isSafeSeq(seq)) throw new TraceStoreError('invalid_bundle', 'bundle event seq must be a positive safe integer')
  const eventInput: Record<string, unknown> = {}
  for (const key of Object.keys(input)) {
    if (key !== 'seq') eventInput[key] = input[key]
  }
  let event: TraceEvent
  try {
    event = normalizeTraceEvent(eventInput)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new TraceStoreError('invalid_bundle', 'bundle event is invalid: ' + message)
  }
  return { seq, ...event } as TraceRecord
}

function buildBundleFromCanonical(events: readonly TraceRecord[]): TraceBundle {
  const payload = JSON.stringify(events.map(canonicalRecordObject))
  const digest = sha256Hex(payload)
  const first = events.length > 0 ? events[0]! : undefined
  const last = events.length > 0 ? events[events.length - 1]! : undefined
  return {
    schema: TRACE_BUNDLE_SCHEMA,
    version: TRACE_BUNDLE_VERSION,
    digest: { algorithm: 'sha256', value: digest },
    eventCount: events.length,
    firstSeq: first === undefined ? null : first.seq,
    lastSeq: last === undefined ? null : last.seq,
    events,
  }
}

/**
 * Create a deterministic bundle from records. Records are canonicalized,
 * sorted by seq and must have unique seq values. Pure: no I/O, no clock.
 */
export function createTraceBundle(records: readonly TraceRecord[]): TraceBundle {
  if (!Array.isArray(records)) throw new TraceStoreError('invalid_bundle', 'records must be an array')
  const normalized = records.map(normalizeRecordForBundle)
  normalized.sort((a, b) => a.seq - b.seq)
  for (let i = 1; i < normalized.length; i += 1) {
    if (normalized[i]!.seq === normalized[i - 1]!.seq) {
      throw new TraceStoreError('invalid_bundle', 'duplicate seq ' + normalized[i]!.seq + ' in bundle')
    }
  }
  return buildBundleFromCanonical(normalized)
}

/** Serialize a bundle to canonical JSON plus a single trailing newline. Pure and deterministic. */
export function serializeTraceBundle(bundle: TraceBundle): string {
  const text = JSON.stringify({
    schema: bundle.schema,
    version: bundle.version,
    digest: { algorithm: bundle.digest.algorithm, value: bundle.digest.value },
    eventCount: bundle.eventCount,
    firstSeq: bundle.firstSeq,
    lastSeq: bundle.lastSeq,
    events: bundle.events.map(canonicalRecordObject),
  })
  return text + '\n'
}

/**
 * Parse and verify a portable replay bundle. Rejects malformed JSON, unknown
 * or missing envelope fields, non-canonical event shapes, non-increasing seq,
 * count/first/last mismatches and SHA-256 digest mismatches with
 * TraceStoreError code invalid_bundle. Returned events are re-canonicalized
 * and re-redacted.
 */
export function parseTraceBundle(input: string | Uint8Array): TraceBundle {
  let text: string
  if (typeof input === 'string') text = input
  else if (input instanceof Uint8Array) text = Buffer.from(input).toString('utf8')
  else throw new TraceStoreError('invalid_bundle', 'bundle input must be a string or Uint8Array')
  if (text.length > 0 && text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new TraceStoreError('invalid_bundle', 'bundle is not valid JSON')
  }
  if (!isPlainObject(raw)) throw new TraceStoreError('invalid_bundle', 'bundle must be a JSON object')
  const expectedKeys = ['schema', 'version', 'digest', 'eventCount', 'firstSeq', 'lastSeq', 'events']
  const keys = Object.keys(raw)
  if (keys.length !== expectedKeys.length || expectedKeys.some((key) => !(key in raw))) {
    throw new TraceStoreError('invalid_bundle', 'bundle envelope has unexpected or missing fields')
  }
  if (raw['schema'] !== TRACE_BUNDLE_SCHEMA) throw new TraceStoreError('invalid_bundle', 'unsupported bundle schema')
  if (raw['version'] !== TRACE_BUNDLE_VERSION) throw new TraceStoreError('invalid_bundle', 'unsupported bundle version')
  const digestRaw = raw['digest']
  if (!isPlainObject(digestRaw)) throw new TraceStoreError('invalid_bundle', 'bundle digest must be an object')
  if (Object.keys(digestRaw).length !== 2 || digestRaw['algorithm'] !== 'sha256' || typeof digestRaw['value'] !== 'string' || !/^[0-9a-f]{64}$/.test(digestRaw['value'])) {
    throw new TraceStoreError('invalid_bundle', 'bundle digest must be sha256 with 64 lowercase hex characters')
  }
  const eventsRaw = raw['events']
  if (!Array.isArray(eventsRaw)) throw new TraceStoreError('invalid_bundle', 'bundle events must be an array')
  const eventCount = raw['eventCount']
  if (typeof eventCount !== 'number' || !Number.isSafeInteger(eventCount) || eventCount !== eventsRaw.length) {
    throw new TraceStoreError('invalid_bundle', 'bundle eventCount does not match events')
  }
  const normalized: TraceRecord[] = []
  for (const item of eventsRaw) {
    const record = normalizeRecordForBundle(item)
    const previous = normalized.length > 0 ? normalized[normalized.length - 1]! : undefined
    if (previous !== undefined && record.seq <= previous.seq) {
      throw new TraceStoreError('invalid_bundle', 'bundle events must have strictly increasing seq')
    }
    normalized.push(record)
  }
  const firstSeq = normalized.length > 0 ? normalized[0]!.seq : null
  const lastSeq = normalized.length > 0 ? normalized[normalized.length - 1]!.seq : null
  if (raw['firstSeq'] !== firstSeq || raw['lastSeq'] !== lastSeq) {
    throw new TraceStoreError('invalid_bundle', 'bundle firstSeq/lastSeq do not match events')
  }
  const bundle = buildBundleFromCanonical(normalized)
  if (bundle.digest.value !== digestRaw['value']) {
    throw new TraceStoreError('invalid_bundle', 'bundle digest mismatch')
  }
  return bundle
}

/** True when parseTraceBundle accepts the input without throwing. */
export function verifyTraceBundle(input: string | Uint8Array): boolean {
  try {
    parseTraceBundle(input)
    return true
  } catch {
    return false
  }
}

/* -------------------------------------------------------------------------- */
/* Filesystem helpers                                                         */
/* -------------------------------------------------------------------------- */

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

interface SegmentFile {
  readonly index: number
  readonly name: string
  readonly path: string
}

async function listSegments(dir: string): Promise<SegmentFile[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return []
    throw error
  }
  const segments: SegmentFile[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = SEGMENT_FILE_PATTERN.exec(entry.name)
    if (match === null) continue
    const index = Number(match[1])
    if (!Number.isSafeInteger(index)) continue
    segments.push({ index, name: entry.name, path: join(dir, entry.name) })
  }
  segments.sort((a, b) => a.index - b.index)
  return segments
}

function segmentFileName(index: number): string {
  return 'segment-' + String(index).padStart(12, '0') + '.jsonl'
}

function traceConfigError(message: string, field: string): never {
  throw new TraceStoreError('invalid_config', message, field)
}

function positiveInt(value: unknown, fallback: number, field: string, min = 1): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    traceConfigError(field + ' must be an integer >= ' + min, field)
  }
  return value
}

function resolveOptions(options: TraceStoreOptions): ResolvedTraceStoreOptions {
  if (!isPlainObject(options)) traceConfigError('options must be an object', 'options')
  const dirRaw = options.dir
  if (typeof dirRaw !== 'string' || dirRaw.trim().length === 0) traceConfigError('dir must be a non-empty string', 'dir')
  const known = new Set(['dir', 'maxSegmentBytes', 'maxSegments', 'maxEventBytes', 'maxQueryLimit', 'lockTimeoutMs', 'lockStaleMs'])
  for (const key of Object.keys(options)) {
    if (!known.has(key) && (options as unknown as Record<string, unknown>)[key] !== undefined) {
      traceConfigError('unknown option ' + key, key)
    }
  }
  const maxSegmentBytes = positiveInt(options.maxSegmentBytes, TRACE_DEFAULT_MAX_SEGMENT_BYTES, 'maxSegmentBytes', 64)
  const maxSegments = positiveInt(options.maxSegments, TRACE_DEFAULT_MAX_SEGMENTS, 'maxSegments', 1)
  const maxEventBytes = positiveInt(options.maxEventBytes, TRACE_DEFAULT_MAX_EVENT_BYTES, 'maxEventBytes', 32)
  if (maxEventBytes >= maxSegmentBytes) {
    traceConfigError('maxEventBytes must be smaller than maxSegmentBytes (one record plus newline must fit a segment)', 'maxEventBytes')
  }
  const maxQueryLimit = positiveInt(options.maxQueryLimit, TRACE_DEFAULT_MAX_QUERY_LIMIT, 'maxQueryLimit', 1)
  const lockTimeoutMs = positiveInt(options.lockTimeoutMs, TRACE_DEFAULT_LOCK_TIMEOUT_MS, 'lockTimeoutMs', 0)
  const lockStaleMs = positiveInt(options.lockStaleMs, TRACE_DEFAULT_LOCK_STALE_MS, 'lockStaleMs', 100)
  return {
    dir: resolvePath(dirRaw),
    maxSegmentBytes,
    maxSegments,
    maxEventBytes,
    maxQueryLimit,
    lockTimeoutMs,
    lockStaleMs,
  }
}

// Per-directory in-process queue: serializes operations from all TraceStore
// instances in this process before they compete for the cross-process lock.
const processQueues = new Map<string, Promise<void>>()

async function enqueueProcessWide<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = processQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => gate, () => gate)
  processQueues.set(key, tail)
  await previous.catch(() => undefined)
  try {
    return await task()
  } finally {
    release()
    if (processQueues.get(key) === tail) processQueues.delete(key)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquireFileLock(lockPath: string, timeoutMs: number, staleMs: number): Promise<() => Promise<void>> {
  const token = randomUUID()
  const started = Date.now()
  const deadline = started + timeoutMs
  let attempt = 0
  let observedLock = false
  const timeout = (): never => { throw new TraceStoreError('lock_timeout', 'timed out after ' + timeoutMs + 'ms waiting for trace store lock') }
  for (;;) {
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(lockPath, 'wx')
    } catch (error) {
      const code = errorCodeOf(error)
      if (code !== 'EEXIST' && !isLockContentionError(error)) throw error
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await retryLockFilesystemOperation(() => stat(lockPath), { deadline, maxAttempts: Number.MAX_SAFE_INTEGER, baseDelayMs: 2, maxDelayMs: 15 })
      } catch (statError) {
        if (errorCodeOf(statError) !== 'ENOENT') throw statError
        if (Date.now() >= deadline) {
          if (code === 'EEXIST' || observedLock) timeout()
          throw error
        }
        attempt += 1
        await sleep(Math.min(LOCK_RETRY_MAX_MS, LOCK_RETRY_BASE_MS + attempt * 2) + Math.floor(Math.random() * 5))
        continue
      }
      observedLock = true
      if (Date.now() - info.mtimeMs > staleMs) {
        if (await reclaimStaleLockFile(lockPath, { staleMs, deadline })) continue
      }
      if (Date.now() >= deadline) timeout()
      attempt += 1
      const delay = Math.min(LOCK_RETRY_MAX_MS, LOCK_RETRY_BASE_MS + attempt * 2) + Math.floor(Math.random() * 5)
      await sleep(delay)
      continue
    }
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8')
      await handle.sync()
    } catch (error) {
      // This exclusive file was never returned as a lock handle. Close it and
      // discard only our incomplete token file; propagate the original error.
      try { await handle.close() } catch { /* original write/sync failure wins */ }
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    try {
      await handle.close()
    } catch (error) {
      await discardIncompleteLockFile(lockPath)
      throw error
    }
    return async () => {
      // Every sharing error is retried for a bounded interval; a permanent error
      // propagates and a foreign or unreadable lock is never removed.
      await releaseOwnedLockFile(lockPath, token)
    }
  }
}

interface ScannedLine {
  readonly text: string
  readonly oversize: boolean
}

/** Stream a segment as lines without ever buffering more than maxEventBytes + 2 bytes of one line. */
async function* readSegmentLines(path: string, maxEventBytes: number): AsyncGenerator<ScannedLine> {
  let handle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return
    throw error
  }
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024)
    let parts: Buffer[] = []
    let pending = 0
    let oversize = false
    // Allow one extra byte for a trailing CR of a CRLF file; after stripping it the line must fit maxEventBytes.
    const limit = maxEventBytes + 1
    const emit = (): ScannedLine => {
      if (oversize) {
        parts = []
        pending = 0
        oversize = false
        return { text: '', oversize: true }
      }
      let buf = parts.length === 1 ? parts[0]! : Buffer.concat(parts, pending)
      parts = []
      pending = 0
      if (buf.length > 0 && buf[buf.length - 1] === 0x0D) buf = buf.subarray(0, buf.length - 1)
      if (buf.length > maxEventBytes) return { text: '', oversize: true }
      return { text: buf.toString('utf8'), oversize: false }
    }
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      let start = 0
      for (let i = 0; i < bytesRead; i += 1) {
        if (chunk[i] !== 0x0A) continue
        const piece = chunk.subarray(start, i)
        if (!oversize) {
          if (pending + piece.length > limit) {
            oversize = true
            parts = []
            pending = 0
          } else if (piece.length > 0) {
            parts.push(Buffer.from(piece))
            pending += piece.length
          }
        }
        yield emit()
        start = i + 1
      }
      if (start < bytesRead && !oversize) {
        const piece = chunk.subarray(start, bytesRead)
        if (pending + piece.length > limit) {
          oversize = true
          parts = []
          pending = 0
        } else {
          parts.push(Buffer.from(piece))
          pending += piece.length
        }
      }
    }
    if (oversize || pending > 0) yield emit()
  } finally {
    await handle.close()
  }
}

interface TailRepair {
  readonly repaired: boolean
  readonly truncatedBytes: number
  readonly appendedNewline: boolean
  /** File size after repair, including an appended newline if one was written. */
  readonly size: number
  readonly lastValidSeq: number | undefined
}

/**
 * Repair only the tail of the latest segment: a valid but unterminated final
 * line gets its newline; a partial or invalid trailing region is truncated
 * back to the end of the last valid newline-terminated line. Valid middle
 * content is never rewritten.
 */
async function repairSegmentTail(path: string, maxEventBytes: number): Promise<TailRepair> {
  const buffer = await readFile(path)
  if (buffer.length === 0) {
    return { repaired: false, truncatedBytes: 0, appendedNewline: false, size: 0, lastValidSeq: undefined }
  }
  let lastGoodEnd = 0
  let lastGoodSeq: number | undefined
  let tailKeep: { seq: number } | undefined
  let lineStart = 0
  let cursor = 0
  while (cursor < buffer.length) {
    const nl = buffer.indexOf(0x0A, cursor)
    if (nl === -1) {
      let content = buffer.subarray(lineStart)
      if (content.length > 0 && content[content.length - 1] === 0x0D) content = content.subarray(0, content.length - 1)
      if (content.length > 0 && content.length <= maxEventBytes) {
        const record = tryParseStoredLine(content.toString('utf8'))
        if (record !== undefined && (lastGoodSeq === undefined || record.seq > lastGoodSeq)) tailKeep = { seq: record.seq }
      }
      break
    }
    let content = buffer.subarray(lineStart, nl)
    if (content.length > 0 && content[content.length - 1] === 0x0D) content = content.subarray(0, content.length - 1)
    if (content.length > 0 && content.length <= maxEventBytes) {
      const record = tryParseStoredLine(content.toString('utf8'))
      if (record !== undefined && (lastGoodSeq === undefined || record.seq > lastGoodSeq)) {
        lastGoodEnd = nl + 1
        lastGoodSeq = record.seq
      }
    }
    lineStart = nl + 1
    cursor = nl + 1
  }
  if (tailKeep !== undefined) {
    const handle = await open(path, 'a')
    try {
      await handle.write(Buffer.from('\n', 'utf8'))
      await handle.sync()
    } finally {
      await handle.close()
    }
    return { repaired: true, truncatedBytes: 0, appendedNewline: true, size: buffer.length + 1, lastValidSeq: tailKeep.seq }
  }
  if (lastGoodEnd === buffer.length) {
    return { repaired: false, truncatedBytes: 0, appendedNewline: false, size: buffer.length, lastValidSeq: lastGoodSeq }
  }
  const truncatedBytes = buffer.length - lastGoodEnd
  await truncate(path, lastGoodEnd)
  return { repaired: true, truncatedBytes, appendedNewline: false, size: lastGoodEnd, lastValidSeq: lastGoodSeq }
}

async function findLastValidSeq(paths: readonly string[], maxEventBytes: number): Promise<number | undefined> {
  for (let i = paths.length - 1; i >= 0; i -= 1) {
    let last: number | undefined
    try {
      for await (const line of readSegmentLines(paths[i]!, maxEventBytes)) {
        if (line.oversize || line.text.length === 0) continue
        const record = tryParseStoredLine(line.text)
        if (record !== undefined) last = record.seq
      }
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') continue
      throw error
    }
    if (last !== undefined) return last
  }
  return undefined
}

/* -------------------------------------------------------------------------- */
/* Query filter normalization                                                 */
/* -------------------------------------------------------------------------- */

interface NormalizedQueryFilter {
  readonly kinds: ReadonlySet<TraceEventKind> | undefined
  readonly statuses: ReadonlySet<TraceEventStatus> | undefined
  readonly teamId: string | undefined
  readonly memberId: string | undefined
  readonly taskId: string | undefined
  readonly attemptId: string | undefined
  readonly requestId: string | undefined
  readonly spanId: string | undefined
  readonly parentSpanId: string | undefined
  readonly from: number | undefined
  readonly to: number | undefined
  readonly afterSeq: number
  readonly cursorAfterSeq: number
  readonly limit: number | undefined
}

const STRING_FILTER_FIELDS = ['teamId', 'memberId', 'taskId', 'attemptId', 'requestId', 'spanId', 'parentSpanId'] as const

function invalidQuery(message: string): never {
  throw new TraceStoreError('invalid_query', message)
}

function encodeCursor(afterSeq: number): string {
  return Buffer.from(JSON.stringify({ v: 1, afterSeq }), 'utf8').toString('base64url')
}

function decodeCursor(cursor: unknown): number {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    invalidQuery('cursor is not a valid trace cursor')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    invalidQuery('cursor is not a valid trace cursor')
  }
  if (!isPlainObject(parsed)) invalidQuery('cursor is not a valid trace cursor')
  const keys = Object.keys(parsed)
  if (keys.length !== 2 || parsed['v'] !== 1 || typeof parsed['afterSeq'] !== 'number' || !Number.isSafeInteger(parsed['afterSeq']) || parsed['afterSeq'] < 0) {
    invalidQuery('cursor is not a valid trace cursor')
  }
  return parsed['afterSeq'] as number
}

function normalizeQueryFilter(filter: unknown, config: ResolvedTraceStoreOptions, mode: 'query' | 'export'): NormalizedQueryFilter {
  const input: Record<string, unknown> = filter === undefined ? {} : filter as Record<string, unknown>
  if (!isPlainObject(input)) invalidQuery('filter must be an object')
  const allowed = new Set<string>([
    'kinds', 'statuses', ...STRING_FILTER_FIELDS, 'from', 'to', 'afterSeq',
    ...(mode === 'query' ? ['cursor', 'limit'] : []),
  ])
  for (const key of Object.keys(input)) {
    if (input[key] === undefined) continue
    if (!allowed.has(key)) invalidQuery('unknown or unsupported filter field "' + key + '"')
  }
  let kinds: Set<TraceEventKind> | undefined
  if (input['kinds'] !== undefined) {
    const value = input['kinds']
    if (!Array.isArray(value)) invalidQuery('kinds must be an array')
    kinds = new Set<TraceEventKind>()
    for (const item of value) {
      if (!isEventKind(item)) invalidQuery('kinds contains an unknown event kind')
      kinds.add(item)
    }
  }
  let statuses: Set<TraceEventStatus> | undefined
  if (input['statuses'] !== undefined) {
    const value = input['statuses']
    if (!Array.isArray(value)) invalidQuery('statuses must be an array')
    statuses = new Set<TraceEventStatus>()
    for (const item of value) {
      if (!isEventStatus(item)) invalidQuery('statuses contains an unknown event status')
      statuses.add(item)
    }
  }
  const strings: Record<string, string | undefined> = {}
  for (const field of STRING_FILTER_FIELDS) {
    const value = input[field]
    if (value === undefined) {
      strings[field] = undefined
      continue
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > TRACE_MAX_IDENTIFIER_LENGTH) {
      invalidQuery(field + ' must be a non-empty string of at most ' + TRACE_MAX_IDENTIFIER_LENGTH + ' characters')
    }
    strings[field] = value
  }
  let from: number | undefined
  let to: number | undefined
  for (const field of ['from', 'to'] as const) {
    const value = input[field]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) invalidQuery(field + ' must be a finite number')
    if (field === 'from') from = value
    else to = value
  }
  let afterSeq = 0
  if (input['afterSeq'] !== undefined) {
    const value = input['afterSeq']
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalidQuery('afterSeq must be a non-negative safe integer')
    afterSeq = value
  }
  let cursorAfterSeq = 0
  let limit: number | undefined
  if (mode === 'query') {
    if (input['cursor'] !== undefined && input['cursor'] !== null) cursorAfterSeq = decodeCursor(input['cursor'])
    limit = input['limit'] === undefined ? Math.min(TRACE_DEFAULT_QUERY_LIMIT, config.maxQueryLimit) : input['limit'] as number
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > config.maxQueryLimit) {
      invalidQuery('limit must be an integer between 1 and ' + config.maxQueryLimit)
    }
  }
  return {
    kinds,
    statuses,
    teamId: strings['teamId'],
    memberId: strings['memberId'],
    taskId: strings['taskId'],
    attemptId: strings['attemptId'],
    requestId: strings['requestId'],
    spanId: strings['spanId'],
    parentSpanId: strings['parentSpanId'],
    from,
    to,
    afterSeq,
    cursorAfterSeq,
    limit,
  }
}

function matchesFilter(record: TraceRecord, filter: NormalizedQueryFilter): boolean {
  if (filter.kinds !== undefined && !filter.kinds.has(record.kind)) return false
  if (filter.statuses !== undefined && !filter.statuses.has(record.status)) return false
  if (filter.teamId !== undefined && record.teamId !== filter.teamId) return false
  if (filter.memberId !== undefined && record.memberId !== filter.memberId) return false
  if (filter.taskId !== undefined && record.taskId !== filter.taskId) return false
  if (filter.attemptId !== undefined && record.attemptId !== filter.attemptId) return false
  if (filter.requestId !== undefined && record.requestId !== filter.requestId) return false
  if (filter.spanId !== undefined && record.spanId !== filter.spanId) return false
  if (filter.parentSpanId !== undefined && record.parentSpanId !== filter.parentSpanId) return false
  if (filter.from !== undefined && record.at < filter.from) return false
  if (filter.to !== undefined && record.at > filter.to) return false
  return true
}

/* -------------------------------------------------------------------------- */
/* TraceStore                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Durable bounded trace store rooted at options.dir.
 *
 * All operations are serialized per resolved directory in-process and by an
 * advisory lock file across processes. Append assigns strictly increasing
 * seq values starting at 1. Query and export always scan segments in index
 * order and return records in seq order.
 */
export class TraceStore {
  readonly dir: string
  private readonly config: ResolvedTraceStoreOptions

  constructor(options: TraceStoreOptions) {
    this.config = resolveOptions(options)
    this.dir = this.config.dir
  }

  /** Append one validated, redacted event. */
  async append(input: TraceEventInput): Promise<TraceAppendResult> {
    const results = await this.appendMany([input])
    return results[0]!
  }

  /**
   * Append a batch under one lock. Every event is validated and every
   * serialized line size is checked before the first byte is written, so an
   * invalid or oversize member rejects the whole batch. Sequence numbers are
   * consecutive within the batch. A crash mid-batch may leave a valid prefix
   * (each event is an individually durable JSONL line).
   */
  async appendMany(inputs: readonly TraceEventInput[]): Promise<TraceAppendResult[]> {
    if (!Array.isArray(inputs)) invalidEvent('appendMany expects an array of events')
    if (inputs.length === 0) return []
    const normalized = inputs.map((input) => normalizeTraceEvent(input))
    return this.withLock(async () => this.appendUnderLock(normalized))
  }

  /** Filtered, seq-ordered, cursor-paginated query over the retained segments. */
  async query(filter: TraceQueryFilter = {}): Promise<TraceQueryPage> {
    const normalized = normalizeQueryFilter(filter, this.config, 'query')
    return this.withLock(async () => {
      const { records, diagnostics } = await this.scanAllUnlocked()
      const after = Math.max(normalized.afterSeq, normalized.cursorAfterSeq)
      const limit = normalized.limit ?? Math.min(TRACE_DEFAULT_QUERY_LIMIT, this.config.maxQueryLimit)
      const matched: TraceRecord[] = []
      for (const record of records) {
        if (record.seq <= after) continue
        if (matchesFilter(record, normalized)) matched.push(record)
      }
      const hasMore = matched.length > limit
      const page = hasMore ? matched.slice(0, limit) : matched
      const last = page.length > 0 ? page[page.length - 1]! : undefined
      const nextCursor = hasMore && last !== undefined ? encodeCursor(last.seq) : null
      return { records: page, nextCursor, hasMore, diagnostics }
    })
  }

  /**
   * Deterministic portable replay bundle as canonical JSON text with a
   * trailing newline. No timestamps, host information or absolute paths are
   * embedded, so the same retained events and filter always produce the same
   * bytes and digest.
   */
  async exportBundle(filter: TraceExportFilter = {}): Promise<string> {
    const normalized = normalizeQueryFilter(filter, this.config, 'export')
    return this.withLock(async () => {
      const { records } = await this.scanAllUnlocked()
      const selected = records.filter((record) => matchesFilter(record, normalized))
      return serializeTraceBundle(createTraceBundle(selected))
    })
  }

  /** Write the deterministic export bundle to a file outside the segment directory. */
  async writeBundle(filePath: string, filter: TraceExportFilter = {}): Promise<TraceBundleWriteResult> {
    if (typeof filePath !== 'string' || filePath.trim().length === 0) {
      throw new TraceStoreError('invalid_bundle', 'filePath must be a non-empty string')
    }
    const target = resolvePath(filePath)
    if (dirname(target) === this.dir) {
      throw new TraceStoreError('invalid_bundle', 'bundle output must not be written directly inside the trace segment directory')
    }
    const text = await this.exportBundle(filter)
    const bundle = parseTraceBundle(text)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text, 'utf8')
    return {
      path: target,
      eventCount: bundle.eventCount,
      firstSeq: bundle.firstSeq,
      lastSeq: bundle.lastSeq,
      digest: bundle.digest.value,
      bytes: Buffer.byteLength(text, 'utf8'),
    }
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    return enqueueProcessWide(this.dir, async () => {
      await mkdir(this.dir, { recursive: true })
      const lockPath = join(this.dir, LOCK_FILE_NAME)
      const release = await acquireFileLock(lockPath, this.config.lockTimeoutMs, this.config.lockStaleMs)
      try {
        return await task()
      } finally {
        await release()
      }
    })
  }

  private async scanAllUnlocked(): Promise<{ records: TraceRecord[]; diagnostics: TraceStoreDiagnostics }> {
    const segments = await listSegments(this.dir)
    const records: TraceRecord[] = []
    let linesScanned = 0
    let corruptLines = 0
    let oversizeLines = 0
    let outOfOrderLines = 0
    let lastSeq = 0
    for (const segment of segments) {
      try {
        for await (const line of readSegmentLines(segment.path, this.config.maxEventBytes)) {
          if (line.oversize) {
            linesScanned += 1
            oversizeLines += 1
            continue
          }
          if (line.text.length === 0) continue
          linesScanned += 1
          const record = tryParseStoredLine(line.text)
          if (record === undefined) {
            corruptLines += 1
            continue
          }
          if (record.seq <= lastSeq) {
            outOfOrderLines += 1
            continue
          }
          lastSeq = record.seq
          records.push(record)
        }
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT') continue
        throw error
      }
    }
    return {
      records,
      diagnostics: {
        segmentsScanned: segments.length,
        linesScanned,
        corruptLines,
        oversizeLines,
        outOfOrderLines,
      },
    }
  }

  private async appendUnderLock(events: readonly TraceEvent[]): Promise<TraceAppendResult[]> {
    const config = this.config
    const segments = await listSegments(this.dir)
    let current: { index: number; path: string; size: number } | null = null
    let nextIndex = 1
    let repairedTail = false
    let recoveredTailBytes = 0
    let lastSeq: number | undefined
    if (segments.length > 0) {
      const latest = segments[segments.length - 1]!
      nextIndex = latest.index + 1
      const repair = await repairSegmentTail(latest.path, config.maxEventBytes)
      repairedTail = repair.repaired
      recoveredTailBytes = repair.truncatedBytes
      lastSeq = repair.lastValidSeq
      if (lastSeq === undefined) {
        lastSeq = await findLastValidSeq(segments.slice(0, -1).map((segment) => segment.path), config.maxEventBytes)
      }
      current = { index: latest.index, path: latest.path, size: repair.size }
    }
    const baseSeq = lastSeq ?? 0
    // Plan every seq and line first so an oversize member rejects the whole batch before any write.
    const planned = events.map((event, offset) => {
      const seq = baseSeq + offset + 1
      if (!Number.isSafeInteger(seq)) {
        throw new TraceStoreError('invalid_event', 'trace sequence space is exhausted')
      }
      const json = serializeEnvelope(seq, event)
      const jsonBytes = Buffer.byteLength(json, 'utf8')
      if (jsonBytes > config.maxEventBytes) {
        throw new TraceStoreError(
          'event_too_large',
          'serialized trace event is ' + jsonBytes + ' bytes, exceeding maxEventBytes ' + config.maxEventBytes,
        )
      }
      return { seq, buffer: Buffer.from(json + '\n', 'utf8') }
    })

    const results: Omit<TraceAppendResult, 'prunedSegments'>[] = []
    for (const item of planned) {
      let rotated = false
      if (current === null) {
        current = { index: nextIndex, path: join(this.dir, segmentFileName(nextIndex)), size: 0 }
        nextIndex += 1
      } else if (current.size > 0 && current.size + item.buffer.length > config.maxSegmentBytes) {
        current = { index: nextIndex, path: join(this.dir, segmentFileName(nextIndex)), size: 0 }
        nextIndex += 1
        rotated = true
      }
      const handle = await open(current.path, 'a')
      try {
        let offset = 0
        while (offset < item.buffer.length) {
          const { bytesWritten } = await handle.write(item.buffer, offset, item.buffer.length - offset, null)
          if (bytesWritten <= 0) throw new Error('trace segment write made no progress')
          offset += bytesWritten
        }
        await handle.sync()
      } finally {
        await handle.close()
      }
      current.size += item.buffer.length
      results.push({
        seq: item.seq,
        segment: basename(current.path),
        bytes: item.buffer.length,
        rotated,
        repairedTail,
        recoveredTailBytes,
      })
    }

    const afterWrite = await listSegments(this.dir)
    const excess = Math.max(0, afterWrite.length - config.maxSegments)
    for (const segment of afterWrite.slice(0, excess)) {
      try {
        await unlink(segment.path)
      } catch (error) {
        if (errorCodeOf(error) !== 'ENOENT') throw error
      }
    }
    return results.map((result) => ({ ...result, prunedSegments: excess }))
  }
}
