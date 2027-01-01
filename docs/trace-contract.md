# Trace ledger contract (AgentTeams v0.4)

Status: pure domain/storage module implemented in **src/trace-store.ts** with focused tests in **scripts/trace-store.test.mjs**. Generated artifacts are **lib/trace-store.js** and **lib/types/trace-store.d.ts** only. No existing runtime, shared glue, client or package export was changed by this task; backend integration (t6) consumes this module through the typed API below.

## 1. Scope and guarantees

The trace store is the durable, bounded, redacted ledger behind the v0.4 trace viewer and replay export. It imports only Node built-ins (crypto, fs/promises, path) and never reaches into team state, host services, timers or the network.

What it guarantees:

- Typed events for six kinds: `model`, `tool`, `approval`, `retry`, `task`, `status`.
- Correlation across `teamId` (required), `memberId`, `taskId`, `attemptId`, `requestId`, `spanId` and `parentSpanId`; caller timestamps `at`; optional `durationMs`; required `status`.
- Metadata-only persistence. Unknown top-level fields are rejected, content-like metadata keys are dropped, secret-named metadata values are replaced, and all remaining strings are redacted. There is no field for prompts, messages, model output, reasoning, tool arguments or headers beyond flat scalar metadata.
- One total order: `seq` starts at 1 and increases by one per accepted event under a per-directory lock. `at` is stored verbatim for display/filtering and is never used to reorder records.
- Durable incremental JSONL segments (`segment-000000000001.jsonl`, ...), one fsynced line per event, bounded rotation and tail repair.
- Filtered, seq-ordered, cursor-paginated queries with read diagnostics for corrupt, oversize and out-of-order lines.
- Deterministic portable replay bundles: canonical JSON, SHA-256 digest, no clock, no host, no absolute paths, no random ids.

What it does NOT do:

- It does not collect traces from the harness, wrap tools or wire hooks. t6 feeds events and owns lifecycle integration.
- It is not encrypted at rest and does not isolate tenants. It is a local workspace ledger with pattern-based redaction. Anyone who can write the files can append or corrupt them; the bundle digest detects tampering of an exported bundle, it is not a signature or MAC.
- Redaction cannot recognize an arbitrary secret that has no recognizable shape (for example a bare random password stored under a benign key such as `note`). Callers must keep credentials and private content out of metadata; redaction is defense in depth for the listed classes.
- The lock is a local filesystem advisory lock with mtime-based stale recovery, not a distributed lock for network shares.
- A batch is validated and size-checked before any write, but a process crash mid-batch may leave a valid prefix of individually durable lines.

## 2. Module exports

Import from backend source as **./trace-store.ts** (repository build rewrites to **lib/trace-store.js** / **lib/types/trace-store.d.ts**).

Constants:

- `TRACE_RECORD_VERSION` (1), `TRACE_BUNDLE_SCHEMA` (`agent-teams-trace-bundle`), `TRACE_BUNDLE_VERSION` (1).
- `TRACE_EVENT_KINDS`, `TRACE_EVENT_STATUSES`, `TRACE_APPROVAL_DECISIONS`.
- `TRACE_REDACTED` (`[REDACTED]`), `TRACE_TRUNCATED_SUFFIX` (`[truncated]`).
- Defaults: `TRACE_DEFAULT_MAX_SEGMENT_BYTES` 1,048,576; `TRACE_DEFAULT_MAX_SEGMENTS` 8; `TRACE_DEFAULT_MAX_EVENT_BYTES` 32,768; `TRACE_DEFAULT_MAX_QUERY_LIMIT` 1000; `TRACE_DEFAULT_QUERY_LIMIT` 100; `TRACE_DEFAULT_LOCK_TIMEOUT_MS` 10,000; `TRACE_DEFAULT_LOCK_STALE_MS` 30,000; `TRACE_MAX_METADATA_KEYS` 64; `TRACE_MAX_METADATA_KEY_LENGTH` 64; `TRACE_MAX_METADATA_VALUE_LENGTH` 512; `TRACE_MAX_STRING_FIELD_LENGTH` 256; `TRACE_MAX_IDENTIFIER_LENGTH` 160.

Main API:

- **TraceStore** - durable store facade.
- **TraceStoreError** - typed error with `code` and optional `field`.
- **redactTraceString(value)** - exported redactor for reusable telemetry strings.
- **isTraceContentKey(key)** / **isTraceSecretKey(key)** - key classifiers used by metadata sanitization.
- **sanitizeTraceMetadata(metadata, field?)** - flat scalar sanitization (throws `invalid_event`).
- **normalizeTraceEvent(input)** - validate, redact and canonicalize one event (throws `invalid_event`).
- **createTraceBundle(records)**, **serializeTraceBundle(bundle)**, **parseTraceBundle(textOrBytes)**, **verifyTraceBundle(textOrBytes)** - pure deterministic bundle helpers.
- Types: `TraceEvent`, the six kind interfaces, `TraceEventInput`, `TraceRecord`, `TraceMetadata` / `TraceMetadataValue`, `TraceStoreOptions`, `TraceAppendResult`, `TraceQueryFilter`, `TraceExportFilter`, `TraceQueryPage`, `TraceStoreDiagnostics`, `TraceBundle`, `TraceBundleDigest`, `TraceBundleWriteResult`, `TraceStoreErrorCode`.

Errors (`TraceStoreError.code`): `invalid_config`, `invalid_event`, `invalid_query`, `event_too_large`, `lock_timeout`, `invalid_bundle`. Native filesystem errors other than the tolerated `ENOENT` cases propagate unchanged.

## 3. TraceStore options

~~~ts
interface TraceStoreOptions {
  dir: string                  // required; holds segment-*.jsonl and .trace.lock
  maxSegmentBytes?: number     // integer >= 64, default 1,048,576; serialized bytes per segment including newlines
  maxSegments?: number         // integer >= 1, default 8; newest segments kept after each operation
  maxEventBytes?: number       // integer, default 32,768; max bytes of one record JSON excluding the newline;
                               // must be strictly smaller than maxSegmentBytes (record + newline must fit a segment)
  maxQueryLimit?: number       // integer >= 1, default 1000
  lockTimeoutMs?: number       // integer >= 0, default 10,000
  lockStaleMs?: number         // integer >= 100, default 30,000
}
const store = new TraceStore({ dir, ... })
~~~

Unknown option keys, non-integers, out-of-range values are rejected with `invalid_config`. `dir` is resolved to an absolute path for locking but is never written into events, segments or bundles. The store creates `dir` recursively on first operation.

## 4. Event schema

Common fields:

| Field | Type | Required | Rules |
|---|---|---|---|
| `kind` | `'model'|'tool'|'approval'|'retry'|'task'|'status'` | yes | one of `TRACE_EVENT_KINDS` |
| `at` | number | yes | non-negative safe integer epoch ms; stored verbatim, not trusted as ordering |
| `status` | `'ok'|'error'|'pending'|'cancelled'|'skipped'` | yes | one of `TRACE_EVENT_STATUSES` |
| `teamId` | string | yes | 1..160 chars, no control characters |
| `memberId`, `taskId`, `attemptId`, `requestId`, `spanId`, `parentSpanId` | string | no | same identifier rules; correlation filters |
| `durationMs` | number | no | finite, >= 0, <= Number.MAX_SAFE_INTEGER |
| `metadata` | flat object | no | scalar values only, see below |

Kind-specific optional fields (any other top-level field is rejected with `invalid_event`):

- `model`: `model` (string, 1..256), `provider` (string, 1..256).
- `tool`: `toolName` (string, 1..256).
- `approval`: `approvalId` (identifier), `decision` in `approved | denied | expired | pending`.
- `retry`: `retryIndex` (non-negative safe integer), `errorCode` (string, 1..256).
- `task`: `taskAction` (string, 1..256).
- `status`: `state` (string, 1..256).

All identifier and string fields pass through the redactor. The canonical field order is fixed (`kind, at, status, teamId, memberId, taskId, attemptId, requestId, spanId, parentSpanId, durationMs, model, provider, toolName, approvalId, decision, retryIndex, errorCode, taskAction, state, metadata`); `metadata` keys are sorted; empty metadata is omitted.

### 4.1 Metadata and mutation policy

- `metadata` must be a plain object with at most 64 keys. Key syntax `^[A-Za-z_][A-Za-z0-9_.-]*$`, at most 64 characters. Values must be `string | finite number | boolean | null`; nested objects/arrays/NaN/Infinity throw `invalid_event`.
- Keys classified as content-like are dropped before storage (exact key or suffix match, case/separator-insensitive). This includes prompt(s), message(s), systemPrompt, userMessage, content(s), reasoning, thinking, thought(s), chainOfThought, transcript, conversation, completion(s), toolArgs/toolArguments, params, input(s), output(s), rawInput, rawOutput, raw, text, body, response(s), payload, headers, choices, delta, chunk, snippet, excerpt. Length/count fields such as `messageCount`, `contentLength`, `reasoningEffort` and usage counters such as `inputTokens`, `outputTokens`, `promptTokens`, `maxTokens`, `tokenUsage` are not dropped.
- Keys classified as secret-named are stored as `"[REDACTED]"` regardless of value: suffix matches on password/passwd/passphrase/secret/apiKey/accessKey/privateKey/secretKey/signingKey/encryptionKey/masterKey/authorization/proxyAuthorization/cookie/setCookie/credential(s)/bearerToken/accessToken/refreshToken/idToken/authToken/sessionToken/apiToken/token/pwd/key, or containing password/passwd/passphrase/secret/apiKey/authorization/credential/privateKey/accessKey/cookie/bearer. This intentionally over-redacts a benign key that merely ends in `key` or `token` (for example `monkey` or `sessionTokenExpiry` is redacted, `inputTokens` and `tokenUsage` are not).
- Other string values are redacted with `redactTraceString` and truncated (after redaction) to 512 Unicode code points plus `[truncated]`. Numbers/booleans/null pass through.

### 4.2 Redaction classes

`redactTraceString` applies, in order:

1. PEM private key blocks (`-----BEGIN ... PRIVATE KEY----- ... -----END ... PRIVATE KEY-----`) to `[REDACTED]`.
2. URL userinfo: `scheme://user:pass@host` becomes `scheme://[REDACTED]@host` for any `scheme://`.
3. Env-like / header-like / JSON-like secret assignments whose key is secret-named: `KEY=value`, `key: value`, quoted keys and values (single, double, and JSON backslash-escaped quotes), optional spaces, and `Bearer|Basic|Token <credential>` values. The key and separator are preserved; the value becomes `[REDACTED]` or `"[REDACTED]"` preserving quoting. Non-secret assignments are never consumed wholesale, so nested secret assignments such as `query="...&token=abc"` are still found.
4. Standalone `Bearer|Basic|Token <credential>` sequences.
5. JWTs (`eyJ...` header.payload.signature).
6. Well-known provider key shapes: `sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|ghu_|ghr_|glpat-|npm_|pypi_` followed by at least 8 key characters; `github_pat_...`; `xox[baprs]-...`; `AKIA` + 16 uppercase alphanumerics; `AIza` + 20+ key characters; `hf_` + 16+ alphanumerics.

Redaction runs on write and again when reading stored lines and parsing bundles, so a secret planted directly into a segment file or bundle cannot leak through `query`, `exportBundle` or the parsed events. The raw planted bytes remain on disk (the store never rewrites valid middle content); the store's own writes contain only the value that was sanitized before serialization.

Known limits: arbitrary high-entropy values without a recognized key/shape are not detected; unquoted assignment values stop at whitespace/comma/semicolon/ampersand/quote, so an unquoted secret containing spaces is only partially redacted (use quoted values in metadata); benign prose beginning with `Basic` / `Token` followed by a word can be redacted (safe over-redaction). Content-key dropping is name-based and best effort, not a semantic classifier.

## 5. Durable storage, rotation, locking and recovery

Layout inside `dir`:

- `segment-NNNNNNNNNNNN.jsonl` (12-digit zero-padded segment index), one canonical record per line:
  `{"v":1,"seq":<n>,"event":{...canonical event...}}` + `\n`.
- `.trace.lock` - transient advisory lock file `{ pid, token, at }`; removed on release. It is not a segment and is never included in queries or bundles.

Append path (`append` / `appendMany`):

1. Validate and canonicalize every event before acquiring the lock.
2. Serialize per directory: an in-process promise queue shared by all `TraceStore` instances with the same resolved `dir`, then a cross-process lock file created with exclusive flag `wx`, holding a random release token. Contending processes retry with bounded backoff up to `lockTimeoutMs`, then throw `lock_timeout`. A lock file whose mtime is older than `lockStaleMs` is treated as stale and removed (crash recovery); release removes the file only if its token still matches.
3. Under the lock, list segments in numeric order. Repair only the newest segment's tail:
   - valid newline-terminated lines are kept;
   - a valid complete record at EOF without a newline is kept and one `\n` is appended before new writes;
   - a partial or invalid trailing region (partial line, garbage line(s), oversize/invalid record at EOF) is truncated back to the end of the last valid newline-terminated line;
   - corrupt lines in the middle are never rewritten; valid records after them are preserved.
   Tail repair returns `repairedTail = true` and `recoveredTailBytes` = bytes truncated (0 when only a newline was appended).
4. Determine the base sequence from the last valid record of the newest segment, falling back to the newest older segment with a valid record. Plan every seq and serialized line in the batch and reject the whole batch with `event_too_large` if any record exceeds `maxEventBytes` (excluding the newline) or `invalid_event` if sequence space is exhausted - before writing any byte.
5. For each planned line: reuse the current segment while it is empty; roll to a new segment (index + 1) when the current segment is non-empty and adding the line would exceed `maxSegmentBytes`; open with append, write the complete line (looping on short writes), `fsync` the file handle, close.
6. After the batch, list segments and unlink the oldest ones until at most `maxSegments` remain. `prunedSegments` is reported on every result of the operation.

Bound at rest (after each completed operation): at most `maxSegments` segment files; each written segment at most `maxSegmentBytes` bytes, because a single record is at most `maxEventBytes < maxSegmentBytes` bytes plus one newline. Corrupt/oversize files planted externally are not rewritten in the middle; the newest one is tail-repaired and rotated when it fills.

Per-append durability: one JSONL line is written and fsynced before the lock is released. No temp-file/rename protocol is used; the directory entry itself is not fsynced. A crash during a write can leave a partial final line, which the next append repairs and readers skip/count until then.

`TraceAppendResult`: `{ seq, segment, bytes, rotated, repairedTail, recoveredTailBytes, prunedSegments }`. `segment` is the file name only. `bytes` includes the trailing newline. `rotated` is true only when capacity rolled the event into a new segment (initial segment creation is false). `appendMany` returns results in input order with consecutive seq; an empty array returns `[]` without touching the lock or directory.

## 6. Queries and pagination

~~~ts
interface TraceQueryFilter {
  kinds?: TraceEventKind[]
  statuses?: TraceEventStatus[]
  teamId?: string; memberId?: string; taskId?: string; attemptId?: string
  requestId?: string; spanId?: string; parentSpanId?: string
  from?: number        // inclusive lower bound on event.at
  to?: number          // inclusive upper bound on event.at
  afterSeq?: number    // exclusive lower bound on seq
  cursor?: string | null
  limit?: number       // 1..maxQueryLimit; default min(100, maxQueryLimit)
}
const page = await store.query(filter)
// { records: TraceRecord[], nextCursor: string | null, hasMore: boolean, diagnostics }
~~~

- Records are returned in strictly increasing `seq` order (the durable file order), never sorted by `at`. A record is the flattened event plus `seq`: `{ seq, kind, at, status, teamId, ..., metadata? }`.
- Filter fields are AND-combined; `kinds` / `statuses` are OR within their array; an empty array matches nothing. Unknown filter fields, wrong types, unknown kind/status, non-finite time bounds, negative/unsafe `afterSeq`, invalid `limit`, and malformed `cursor` throw `invalid_query`.
- Cursor is opaque base64url JSON `{ v: 1, afterSeq }` encoding the last returned seq. `hasMore` is true when more matches exist; `nextCursor` is non-null only then. Effective lower bound is `max(afterSeq, cursor.afterSeq)`. Cursors remain valid when new events are appended between pages (new matching events with higher seq appear in later pages; already-returned events are never repeated) and when older segments are pruned.
- `exportBundle(filter)` accepts the same filter fields except `limit` / `cursor` (`TraceExportFilter`) and exports every match; passing pagination fields throws `invalid_query`.
- `diagnostics` on each page: `{ segmentsScanned, linesScanned, corruptLines, oversizeLines, outOfOrderLines }`. Blank lines are ignored and not counted. Lines above `maxEventBytes` are skipped as oversize without JSON parsing; unparseable lines, wrong envelope version/keys, invalid event shape and trailing partial lines count as corrupt; valid records whose `seq` is not greater than the last accepted seq count as out-of-order and are skipped. Queries never modify files.
- Reading streams each segment in 64 KiB chunks with at most `maxEventBytes + 2` buffered bytes per line, so a planted multi-megabyte line is skipped without being loaded as JSON. Query, export and append all take the same per-directory lock to observe a consistent snapshot.

## 7. Replay / export bundle

`await store.exportBundle(filter?)` returns canonical JSON text plus one trailing `\n`:

~~~json
{"schema":"agent-teams-trace-bundle","version":1,"digest":{"algorithm":"sha256","value":"<64 lowercase hex>"},"eventCount":2,"firstSeq":1,"lastSeq":2,"events":[{"seq":1,"kind":"tool",...},{"seq":2,...}]}
~~~

- `events` are canonical flattened records (`seq` first, then canonical event field order, metadata keys sorted) in strictly increasing `seq`. `firstSeq` / `lastSeq` are the first and last exported seq, or `null` for an empty bundle; `eventCount` is `events.length`.
- `digest.value` is SHA-256 hex of UTF-8 `JSON.stringify(events)` (the canonical events array).
- Determinism: no export timestamp, no host/user name, no absolute directory, no random value, no trailing whitespace other than the final newline. Appending the same events in the same order to two different stores/directories yields byte-identical bundles. Re-exporting an unchanged store/filter yields identical bytes. Appending a new event changes the bundle.
- `createTraceBundle(records)` is pure: canonicalizes and re-redacts records, sorts by `seq`, rejects duplicate seq / invalid records / raw-content top-level fields with `invalid_bundle`; content-like metadata keys are dropped before hashing so they cannot affect the digest. `serializeTraceBundle(bundle)` emits canonical text.
- `parseTraceBundle(text | Uint8Array)` validates strict envelope keys (`schema, version, digest, eventCount, firstSeq, lastSeq, events`), schema/version, digest shape, count/first/last consistency, strictly increasing seq, event shape; re-canonicalizes/re-redacts events; recomputes the digest and throws `invalid_bundle` on any mismatch or malformed input. `verifyTraceBundle(input)` returns boolean.
- `await store.writeBundle(filePath, filter?)` writes exactly the export text (creating parent directories) and returns `{ path, eventCount, firstSeq, lastSeq, digest, bytes }`. `filePath` must be non-empty and must not be directly inside the store's segment directory (throws `invalid_bundle`).
- Replay: the bundle is self-contained; consumers iterate `parseTraceBundle(text).events` in order (or re-feed each record without `seq` into another TraceStore for re-indexing; seqs are reassigned by the receiving store). No store directory or live runtime is needed to read or verify a bundle.

## 8. Integration notes (t6 / t8 / t11)

- Suggested store location: a dedicated traces directory under the team/workspace state root, separate from `team.json` and inbox files. The store never touches those paths.
- t6 chooses event kinds/fields from actual lifecycle observations: `model` (model/provider, input/output token counts as metadata), `tool` (toolName, exit code/error code metadata), `approval` (approvalId, decision, wait duration), `retry` (retryIndex, errorCode), `task` (taskAction), `status` (state). Always fill `teamId` and as many correlation ids (`memberId`, `taskId`, `attemptId`, `requestId`, `spanId`, `parentSpanId`) as the runtime actually knows; never synthesize a `parentSpanId` without a real parent.
- Record `at` from the host observation clock in epoch ms and `durationMs` from measured start/end timestamps; do not measure duration from wall-clock time of log emission when a start timestamp is available.
- Treat append failures per the integration's policy: `event_too_large` means metadata was too large (trim it); `invalid_event` is a caller bug; `lock_timeout` is transient contention. Tracing should not crash the host workflow.
- Query/export are safe for GUI polling; pages default to 100 records and are bounded by `maxQueryLimit`. Cursors can be handed to the client verbatim.
- For the trace viewer (t11): filter by team/task/attempt/request/span via query fields; render `at`, `durationMs`, `status`, `kind`, typed kind fields and redacted metadata. Never expect raw prompt/output; they are not stored.

## 9. Verification evidence

Commands run on Windows, Node v24.24.0, repository `E:\Projeccctt\dsh-agent-teams`:

- Targeted typecheck: `npx tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --noUncheckedIndexedAccess --skipLibCheck --allowImportingTsExtensions --rewriteRelativeImportExtensions --types node --esModuleInterop --forceConsistentCasingInFileNames src/trace-store.ts` -> exit 0.
- Emit: `npx tsc src/trace-store.ts --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --noUncheckedIndexedAccess --declaration --declarationDir lib/types --outDir lib --rootDir src --skipLibCheck --esModuleInterop --forceConsistentCasingInFileNames --allowImportingTsExtensions --rewriteRelativeImportExtensions --types node` -> exit 0; produced `lib/trace-store.js` and `lib/types/trace-store.d.ts`.
- Source tests: `node --test scripts/trace-store.test.mjs` -> 18 tests, 18 pass, 0 fail (~1.23 s).
- Generated lib tests: `TRACE_TEST_TARGET=lib node --test scripts/trace-store.test.mjs` (PowerShell: set `$env:TRACE_TEST_TARGET='lib'` for the run, then remove it) -> the same 18 tests including child-process workers run against `lib/trace-store.js`, 18 pass, 0 fail (~1.13 s).

Test coverage map:

- Ordering/correlation/typing: all six kinds round-trip, out-of-order `at` preserved in seq order, every correlation filter, kind/status/time-range/afterSeq filters, invalid events/options.
- Pagination: multi-page cursor walk with kind+member filter, new matching append between pages, empty store, invalid queries/cursors.
- Rotation: 30 events with `maxSegmentBytes: 420, maxEventBytes: 380, maxSegments: 3` -> at most 3 segments each <= 420 bytes, old payloads pruned, seq contiguous to 30; single-segment bound with `maxSegments: 1`.
- Redaction: direct `redactTraceString` cases (bearer/basic/token, URL credentials, env-like assignments, JSON-style and escaped-quote assignments, provider keys, JWT, PEM, usage counters untouched); raw segment file and export contain none of the planted secrets/content; content keys absent; secret-named keys redacted; long values truncated after redaction; secrets planted in a segment are redacted at read/export time.
- Deterministic export: two stores in different directories produce identical bytes/digest; repeated exports identical; independent SHA-256 check; filtered/empty exports; tamper cases rejected; `createTraceBundle` sorting/duplicates/content-drop; `writeBundle` outside segment dir and rejection inside.
- Corrupt/oversize: partial tail, garbage newline-terminated tail, valid unterminated tail, wholly corrupt latest segment falling back to older seq, corrupt middle preserved, out-of-order lines, non-record JSON lines, oversize event rejection (single and atomic batch), planted oversize line skipped and preserved, streaming line scan.
- Concurrency: 48 concurrent appends across two TraceStore instances in one process -> gapless unique seq 1..48; three separate Node child processes x 14 concurrent appends -> gapless unique seq 1..42 with per-worker order intact; lock timeout with a fresh foreign lock, stale lock recovery, lock removed after operations.
