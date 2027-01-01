/**
 * Side-effect journal: a durable, content-addressed pre-image safety net for
 * tracked filesystem mutations, plus explicit non-reversibility boundaries for
 * untracked shell, network and other external effects.
 *
 * Scope and honest limits:
 * - Only regular-file targets inside the configured root that were explicitly
 *   prepared BEFORE mutation are tracked. Each prepare durably stores the
 *   pre-image bytes in a content-addressed blob store (or records absence for
 *   a created file), and each state transition is a sealed, fsynced generation
 *   file chained to its predecessor by SHA-256 with an atomic head pointer.
 * - Restoring puts the recorded pre-image bytes back (or removes a tracked
 *   created file). It is refusal-first: post-image drift is refused unless
 *   the caller explicitly passes force; path traversal, symlinks/junctions,
 *   directories, sockets and devices are always refused, even with force.
 * - Shell commands, network calls and MCP tool effects are NOT tracked and are
 *   NOT reversible here. The journal never observes, cancels or compensates
 *   them. See classifySideEffect() / listSideEffectClassifications().
 * - Beyond file bytes, restore does not restore directory trees, ACLs, NTFS
 *   alternate data streams, hard-link aliases, ownership, timestamps, open
 *   handles, running processes, shell state, remote state or metadata of
 *   other hard links to the same inode. Local filesystem races are not
 *   eliminated; checks are best-effort at the syscall boundary.
 * - One live SideEffectJournal handle is expected per journal directory at a
 *   time (writes are serialized in-process). Cross-process concurrent writers
 *   are unsupported; a pending receipt owned by another session is reported
 *   as unconfirmed so recovery can classify it as unknown.
 * @module dsh-agent-teams/side-effect-journal
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export const SIDE_EFFECT_JOURNAL_SCHEMA = 'agent-teams-side-effect-journal';
export const SIDE_EFFECT_JOURNAL_HEAD_SCHEMA = 'agent-teams-side-effect-journal-head';
export const SIDE_EFFECT_JOURNAL_VERSION = 1;
export const SIDE_EFFECT_GENERATIONS_DIR = 'generations';
export const SIDE_EFFECT_BLOBS_DIR = 'blobs';
export const SIDE_EFFECT_HEAD_FILE = 'head.json';
export const DEFAULT_MAX_RETAINED_BLOBS = 256;
export const DEFAULT_MAX_BLOB_BYTES = 16 * 1024 * 1024;
export const SIDE_EFFECT_RECEIPT_STATES = ['pending', 'committed', 'unknown', 'rolled_back'];
export const SIDE_EFFECT_FILE_OPERATIONS = ['modify', 'create', 'delete'];
export const SIDE_EFFECT_RECEIPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const GENERATION_FILE_PATTERN = /^\d{20}\.json$/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const RENAME_RETRY_ATTEMPTS = 8;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);
/** Typed, non-HTTP error raised by every side-effect journal operation. */
export class SideEffectJournalError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.code = code;
        this.details = details;
        this.name = 'SideEffectJournalError';
    }
}
// ---------------------------------------------------------------------------
// Deterministic serialization and content digests
// ---------------------------------------------------------------------------
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Deterministic JSON with recursively sorted object keys and undefined fields omitted. */
export function canonicalSideEffectJson(value) {
    if (value === null || typeof value !== 'object')
        return JSON.stringify(value);
    if (Array.isArray(value))
        return '[' + value.map(item => canonicalSideEffectJson(item)).join(',') + ']';
    const object = value;
    return '{' + Object.keys(object).sort().filter(key => object[key] !== undefined).map(key => JSON.stringify(key) + ':' + canonicalSideEffectJson(object[key])).join(',') + '}';
}
/** Lowercase hex SHA-256 over the UTF-8 canonical JSON encoding. */
export function sideEffectSha256(value) {
    return createHash('sha256').update(canonicalSideEffectJson(value), 'utf8').digest('hex');
}
/** Lowercase hex SHA-256 over raw bytes (or a UTF-8 string). */
export function sideEffectContentSha256(value) {
    return createHash('sha256').update(value).digest('hex');
}
export function sideEffectJournalPaths(dir) {
    const base = resolve(dir);
    return {
        dir: base,
        generations: join(base, SIDE_EFFECT_GENERATIONS_DIR),
        blobs: join(base, SIDE_EFFECT_BLOBS_DIR),
        head: join(base, SIDE_EFFECT_HEAD_FILE),
    };
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function errorCode(error) {
    return error?.code;
}
function sanitizeNote(value, max = 500) {
    if (typeof value !== 'string')
        return undefined;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    if (cleaned === '')
        return undefined;
    return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}
function cloneReceipt(receipt) {
    return JSON.parse(JSON.stringify(receipt));
}
function generationFileName(generation) {
    return String(generation).padStart(20, '0') + '.json';
}
// ---------------------------------------------------------------------------
// Explicit classification of tracked vs non-reversible side effects
// ---------------------------------------------------------------------------
export const TRACKED_SIDE_EFFECT_SURFACES = ['filesystem'];
export const NON_REVERSIBLE_SIDE_EFFECT_SURFACES = ['shell', 'network', 'mcp'];
const SURFACE_REASONS = {
    filesystem: 'Only regular-file targets inside the journal root that were explicitly prepared BEFORE mutation can be restored, and only to the recorded pre-image bytes (or absence for a tracked created file). Untracked file writes, directories, links, ACLs and metadata are not restorable.',
    shell: 'Shell commands are untracked: spawned processes, child processes, environment changes, signals, service state and any files written outside a prepared receipt are not observed by this journal and CANNOT be restored or rolled back.',
    network: 'Network effects (HTTP requests, messages, remote writes, payments) are external state. The journal cannot observe, cancel or undo them; they are NOT reversible.',
    mcp: 'MCP tool effects run outside this journal. Any local or remote state an MCP server mutates is untracked and NOT reversible unless that server provides its own compensation, which this journal does not invoke or claim.',
};
/** Classify one effect surface. Unknown surfaces fail closed as untracked and non-reversible. */
export function classifySideEffect(surface) {
    const key = typeof surface === 'string' ? surface.trim().toLowerCase() : '';
    if (key === 'filesystem' || key === 'file') {
        return { surface: 'filesystem', tracked: true, reversible: true, rollbackAvailable: true, evidence: 'pre-image-journal', reason: SURFACE_REASONS['filesystem'] };
    }
    if (key === 'shell' || key === 'network' || key === 'mcp') {
        return { surface: key, tracked: false, reversible: false, rollbackAvailable: false, evidence: 'none', reason: SURFACE_REASONS[key] };
    }
    return {
        surface: key === '' ? 'unknown' : key,
        tracked: false,
        reversible: false,
        rollbackAvailable: false,
        evidence: 'none',
        reason: 'Unclassified effects are untracked and non-reversible: the journal holds no pre-image and offers no rollback for them.',
    };
}
/** All surfaces in a stable order: filesystem (conditionally tracked) then shell, network and MCP (never reversible). */
export function listSideEffectClassifications() {
    return ['filesystem', 'shell', 'network', 'mcp'].map(surface => classifySideEffect(surface));
}
export const SIDE_EFFECT_RECOVERY_BOUNDARY = Object.freeze({
    trackedSurfaces: TRACKED_SIDE_EFFECT_SURFACES,
    nonReversibleSurfaces: NON_REVERSIBLE_SIDE_EFFECT_SURFACES,
    statement: 'This journal restores only recorded pre-image bytes of explicitly prepared regular files. Shell commands, network calls and MCP effects are untracked and non-reversible; no rollback is available or implied for them.',
});
// ---------------------------------------------------------------------------
// Target normalization and symlink-safe inspection
// ---------------------------------------------------------------------------
/**
 * Normalize a caller target to a root-relative POSIX path and refuse anything
 * that could escape the root: absolute paths, drive/UNC forms, alternate data
 * streams (colons), NUL/control characters and '..' that climbs past the root.
 */
export function normalizeSideEffectTarget(input) {
    if (typeof input !== 'string')
        throw new SideEffectJournalError('invalid_target', 'target must be a string');
    if (input.length === 0 || input.length > 4096)
        throw new SideEffectJournalError('invalid_target', 'target must be between 1 and 4096 characters');
    if (input.trim() === '')
        throw new SideEffectJournalError('invalid_target', 'target must not be blank');
    if (/[\u0000-\u001f\u007f]/.test(input))
        throw new SideEffectJournalError('invalid_target', 'target must not contain control characters');
    if (input.includes(':'))
        throw new SideEffectJournalError('invalid_target', 'target must be a root-relative path without drive letters, colons or alternate data streams');
    const slashed = input.replace(/\\/g, '/');
    if (slashed.startsWith('/'))
        throw new SideEffectJournalError('path_traversal', 'absolute targets are refused; use a path relative to the journal root');
    const parts = [];
    for (const part of slashed.split('/')) {
        if (part === '' || part === '.')
            continue;
        if (part === '..') {
            if (parts.length === 0)
                throw new SideEffectJournalError('path_traversal', 'target escapes the journal root: ' + input);
            parts.pop();
            continue;
        }
        if (part.endsWith('.') || part.endsWith(' ') || WINDOWS_RESERVED_NAME.test(part)) {
            throw new SideEffectJournalError('invalid_target', 'target contains an ambiguous or reserved path component: ' + part);
        }
        parts.push(part);
    }
    if (parts.length === 0)
        throw new SideEffectJournalError('invalid_target', 'target must name a file inside the journal root');
    return parts.join('/');
}
function isInsideRoot(rootReal, candidateReal) {
    const rel = relative(rootReal, candidateReal);
    if (rel === '')
        return true;
    if (isAbsolute(rel))
        return false;
    return rel.split(sep)[0] !== '..';
}
/**
 * Walk every component of a normalized relative target with lstat, refusing
 * symlinks/junctions at any depth, non-directory intermediates, directories,
 * and any component whose realpath leaves the root.
 */
async function inspectTarget(rootReal, relativeTarget) {
    const parts = relativeTarget.split('/');
    if (parts.length === 0)
        throw new SideEffectJournalError('invalid_target', 'empty stored target');
    let current = rootReal;
    for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index];
        if (part === undefined || part === '' || part === '.' || part === '..')
            throw new SideEffectJournalError('invalid_target', 'stored target is not normalized: ' + relativeTarget);
        current = join(current, part);
        const last = index === parts.length - 1;
        let stats;
        try {
            stats = await lstat(current);
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT')
                return { exists: false, full: join(rootReal, ...parts) };
            throw error;
        }
        if (stats.isSymbolicLink()) {
            throw new SideEffectJournalError('symlink_rejected', 'refusing to follow a symbolic link or junction at "' + parts.slice(0, index + 1).join('/') + '" of target "' + relativeTarget + '"', { target: relativeTarget, component: parts.slice(0, index + 1).join('/') });
        }
        let real;
        try {
            real = await realpath(current);
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT')
                return { exists: false, full: join(rootReal, ...parts) };
            throw error;
        }
        if (!isInsideRoot(rootReal, real)) {
            throw new SideEffectJournalError('path_traversal', 'resolved path for "' + relativeTarget + '" leaves the journal root', { target: relativeTarget });
        }
        if (!last) {
            if (!stats.isDirectory())
                throw new SideEffectJournalError('invalid_target', 'path component "' + parts.slice(0, index + 1).join('/') + '" of "' + relativeTarget + '" is not a directory', { target: relativeTarget });
            continue;
        }
        if (stats.isDirectory())
            throw new SideEffectJournalError('target_is_directory', 'target "' + relativeTarget + '" is a directory; only regular files can be tracked', { target: relativeTarget });
        if (!stats.isFile())
            throw new SideEffectJournalError('target_not_regular_file', 'target "' + relativeTarget + '" is not a regular file', { target: relativeTarget });
        return { exists: true, full: real, stats, mode: stats.mode & 0o777 };
    }
    throw new SideEffectJournalError('invalid_target', 'target "' + relativeTarget + '" does not name a file');
}
function hashFileStream(fullPath) {
    return new Promise((resolvePromise, reject) => {
        const hash = createHash('sha256');
        let size = 0;
        const stream = createReadStream(fullPath);
        stream.on('data', (chunk) => {
            const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            size += buffer.length;
            hash.update(buffer);
        });
        stream.on('error', reject);
        stream.on('end', () => resolvePromise({ sha256: hash.digest('hex'), size }));
    });
}
async function observeTargetImage(rootReal, relativeTarget) {
    const inspection = await inspectTarget(rootReal, relativeTarget);
    if (!inspection.exists)
        return { exists: false };
    const hashed = await hashFileStream(inspection.full);
    return { exists: true, sha256: hashed.sha256, size: hashed.size };
}
function sameImage(left, right) {
    if (left === undefined || right === undefined)
        return left === right;
    if (left.exists !== right.exists)
        return false;
    if (!left.exists || !right.exists)
        return true;
    return left.sha256 === right.sha256 && left.size === right.size;
}
function preImageAsImage(preImage) {
    return preImage.exists ? { exists: true, sha256: preImage.sha256, size: preImage.size } : { exists: false };
}
// ---------------------------------------------------------------------------
// Receipt / envelope shape validation
// ---------------------------------------------------------------------------
function isImageValue(value) {
    if (!isRecord(value))
        return false;
    if (value['exists'] === false)
        return true;
    if (value['exists'] !== true)
        return false;
    return typeof value['sha256'] === 'string' && HEX64.test(value['sha256'])
        && typeof value['size'] === 'number' && Number.isSafeInteger(value['size']) && value['size'] >= 0;
}
function isPreImageValue(value) {
    if (!isImageValue(value))
        return false;
    if (value.exists && 'mode' in value) {
        const mode = value['mode'];
        if (mode !== undefined && (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 0o7777))
            return false;
    }
    return true;
}
function isOptionalFiniteNumber(value) {
    return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}
function isOptionalBoundedString(value, max) {
    return value === undefined || (typeof value === 'string' && value.length <= max);
}
/** Returns null when valid, otherwise a human-readable reason. */
function validateStoredReceipt(value) {
    if (!isRecord(value))
        return 'receipt is not an object';
    const id = value['id'];
    if (typeof id !== 'string' || !SIDE_EFFECT_RECEIPT_ID_PATTERN.test(id))
        return 'invalid receipt id';
    if (!SIDE_EFFECT_FILE_OPERATIONS.includes(value['operation']))
        return 'receipt ' + id + ' has invalid operation';
    const target = value['target'];
    if (typeof target !== 'string' || target.length === 0 || target.length > 4096)
        return 'receipt ' + id + ' has invalid target';
    try {
        if (normalizeSideEffectTarget(target) !== target)
            return 'receipt ' + id + ' target is not normalized';
    }
    catch {
        return 'receipt ' + id + ' target is not a safe normalized path';
    }
    const status = value['status'];
    if (!SIDE_EFFECT_RECEIPT_STATES.includes(status))
        return 'receipt ' + id + ' has invalid status';
    if (!isPreImageValue(value['preImage']))
        return 'receipt ' + id + ' has invalid preImage';
    if (value['expectedPostImage'] !== undefined && !isImageValue(value['expectedPostImage']))
        return 'receipt ' + id + ' has invalid expectedPostImage';
    if (value['postImage'] !== undefined && !isImageValue(value['postImage']))
        return 'receipt ' + id + ' has invalid postImage';
    if (typeof value['intentDigest'] !== 'string' || !HEX64.test(value['intentDigest']))
        return 'receipt ' + id + ' has invalid intentDigest';
    if (!isOptionalBoundedString(value['clientIntent'], 512))
        return 'receipt ' + id + ' has invalid clientIntent';
    if (!isOptionalBoundedString(value['note'], 1000))
        return 'receipt ' + id + ' has invalid note';
    if (typeof value['ownerSession'] !== 'string' || value['ownerSession'].length < 8 || value['ownerSession'].length > 128)
        return 'receipt ' + id + ' has invalid ownerSession';
    if (typeof value['ownerPid'] !== 'number' || !Number.isSafeInteger(value['ownerPid']) || value['ownerPid'] < 0)
        return 'receipt ' + id + ' has invalid ownerPid';
    if (typeof value['preparedAt'] !== 'number' || !Number.isFinite(value['preparedAt']))
        return 'receipt ' + id + ' has invalid preparedAt';
    if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt']))
        return 'receipt ' + id + ' has invalid updatedAt';
    if (!isOptionalFiniteNumber(value['committedAt']) || !isOptionalFiniteNumber(value['unknownAt']) || !isOptionalFiniteNumber(value['rolledBackAt']))
        return 'receipt ' + id + ' has invalid transition timestamp';
    if (!isOptionalBoundedString(value['unknownReason'], 1000))
        return 'receipt ' + id + ' has invalid unknownReason';
    if (typeof value['restoreCount'] !== 'number' || !Number.isSafeInteger(value['restoreCount']) || value['restoreCount'] < 0)
        return 'receipt ' + id + ' has invalid restoreCount';
    if (status === 'pending' && (value['committedAt'] !== undefined || value['unknownAt'] !== undefined || value['rolledBackAt'] !== undefined))
        return 'receipt ' + id + ' pending state carries a terminal timestamp';
    if (status === 'committed' && (typeof value['committedAt'] !== 'number' || value['postImage'] === undefined))
        return 'receipt ' + id + ' committed state lacks commit evidence';
    if (status === 'unknown' && typeof value['unknownAt'] !== 'number')
        return 'receipt ' + id + ' unknown state lacks unknownAt';
    if (status === 'rolled_back' && typeof value['rolledBackAt'] !== 'number')
        return 'receipt ' + id + ' rolled_back state lacks rolledBackAt';
    return null;
}
function parseGenerationBytes(bytes, expectedGeneration, expectedPreviousDigest) {
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    }
    catch {
        return { ok: false, reason: 'invalid JSON' };
    }
    if (!isRecord(parsed))
        return { ok: false, reason: 'generation envelope is not an object' };
    if (parsed['schema'] !== SIDE_EFFECT_JOURNAL_SCHEMA)
        return { ok: false, reason: 'unexpected schema ' + String(parsed['schema']) };
    if (parsed['version'] !== SIDE_EFFECT_JOURNAL_VERSION)
        return { ok: false, reason: 'unsupported envelope version ' + String(parsed['version']) };
    if (parsed['generation'] !== expectedGeneration)
        return { ok: false, reason: 'generation number mismatch' };
    if (expectedPreviousDigest === null) {
        if (parsed['previousDigest'] !== null)
            return { ok: false, reason: 'first generation must not reference a predecessor' };
    }
    else if (parsed['previousDigest'] !== expectedPreviousDigest) {
        return { ok: false, reason: 'generation chain digest mismatch' };
    }
    if (typeof parsed['createdAt'] !== 'number' || !Number.isFinite(parsed['createdAt']))
        return { ok: false, reason: 'invalid createdAt' };
    if (typeof parsed['checksum'] !== 'string' || !HEX64.test(parsed['checksum']))
        return { ok: false, reason: 'invalid checksum field' };
    const journal = parsed['journal'];
    if (!isRecord(journal) || !Array.isArray(journal['receipts']))
        return { ok: false, reason: 'invalid journal body' };
    const body = {
        schema: parsed['schema'],
        version: parsed['version'],
        generation: parsed['generation'],
        previousDigest: parsed['previousDigest'],
        createdAt: parsed['createdAt'],
        journal,
    };
    if (sideEffectSha256(body) !== parsed['checksum'])
        return { ok: false, reason: 'generation checksum mismatch' };
    const receipts = [];
    const seen = new Set();
    for (const entry of journal['receipts']) {
        const problem = validateStoredReceipt(entry);
        if (problem !== null)
            return { ok: false, reason: problem };
        const receipt = entry;
        if (seen.has(receipt.id))
            return { ok: false, reason: 'duplicate receipt id ' + receipt.id };
        seen.add(receipt.id);
        receipts.push(cloneReceipt(receipt));
    }
    return { ok: true, receipts };
}
async function readHeadFile(base) {
    let raw;
    try {
        raw = await readFile(join(base, SIDE_EFFECT_HEAD_FILE), 'utf8');
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return { status: 'missing' };
        return { status: 'invalid', reason: 'cannot read journal head: ' + errorMessage(error) };
    }
    let parsed;
    try {
        parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    }
    catch {
        return { status: 'invalid', reason: 'journal head is not valid JSON' };
    }
    if (!isRecord(parsed) || parsed['schema'] !== SIDE_EFFECT_JOURNAL_HEAD_SCHEMA || parsed['version'] !== SIDE_EFFECT_JOURNAL_VERSION) {
        return { status: 'invalid', reason: 'journal head has invalid schema or version' };
    }
    const generation = parsed['generation'];
    const digest = parsed['digest'];
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1)
        return { status: 'invalid', reason: 'journal head has invalid generation' };
    if (typeof digest !== 'string' || !HEX64.test(digest))
        return { status: 'invalid', reason: 'journal head has invalid digest' };
    return { status: 'valid', generation, digest };
}
function corruptJournal(reason, corruptGeneration) {
    return corruptGeneration === undefined ? { status: 'corrupt', reason } : { status: 'corrupt', reason, corruptGeneration };
}
/**
 * Read-only verification of the whole generation chain:
 * - generation files are contiguous 000...001.json .. N and each links to the
 *   raw SHA-256 of its predecessor;
 * - every generation checksum and schema is verified;
 * - head.json, when present, must point at an existing generation with a
 *   matching digest. A head one step behind (crash between generation rename
 *   and head replace) is tolerated: the newer chained generation is adopted.
 * Any violation makes the whole journal corrupt; no older generation is
 * silently trusted and nothing is repaired or overwritten here.
 */
async function loadJournalFromDisk(base) {
    const genDir = join(base, SIDE_EFFECT_GENERATIONS_DIR);
    const head = await readHeadFile(base);
    let entries;
    try {
        entries = await readdir(genDir);
    }
    catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT') {
            if (head.status === 'valid')
                return corruptJournal('journal head points to generation ' + head.generation + ' but the generations directory is missing', head.generation);
            if (head.status === 'invalid')
                return corruptJournal(head.reason);
            return { status: 'empty', generation: 0, headDigest: null, receipts: [] };
        }
        if (code === 'ENOTDIR')
            return corruptJournal('journal generations path is not a directory');
        return corruptJournal('cannot read journal generations: ' + errorMessage(error));
    }
    const names = entries.filter(name => GENERATION_FILE_PATTERN.test(name)).sort();
    if (names.length === 0) {
        if (head.status === 'valid')
            return corruptJournal('journal head points to generation ' + head.generation + ' but no generation file exists', head.generation);
        if (head.status === 'invalid')
            return corruptJournal(head.reason);
        return { status: 'empty', generation: 0, headDigest: null, receipts: [] };
    }
    let previousRawDigest = null;
    const rawDigests = [];
    let receipts = [];
    for (let index = 0; index < names.length; index += 1) {
        const name = names[index];
        const generation = Number(name.slice(0, 20));
        const expected = index + 1;
        if (generation !== expected)
            return corruptJournal('journal generation chain gap: expected generation ' + expected + ' but found ' + name, generation);
        let bytes;
        try {
            bytes = await readFile(join(genDir, name));
        }
        catch (error) {
            return corruptJournal('cannot read generation ' + expected + ': ' + errorMessage(error), expected);
        }
        const parsed = parseGenerationBytes(bytes, expected, previousRawDigest);
        if (!parsed.ok)
            return corruptJournal('generation ' + expected + ': ' + parsed.reason, expected);
        const rawDigest = sideEffectContentSha256(bytes);
        rawDigests.push(rawDigest);
        previousRawDigest = rawDigest;
        receipts = parsed.receipts;
    }
    const highest = names.length;
    if (head.status === 'invalid')
        return corruptJournal(head.reason);
    if (head.status === 'valid') {
        if (head.generation > highest)
            return corruptJournal('journal head points to missing generation ' + head.generation + ' (highest file is ' + highest + ')', head.generation);
        if (rawDigests[head.generation - 1] !== head.digest)
            return corruptJournal('journal head digest does not match generation ' + head.generation, head.generation);
    }
    return { status: 'valid', generation: highest, headDigest: previousRawDigest, receipts };
}
/** Read-only journal inspection. Never creates, repairs, quarantines or trusts corrupt state. */
export async function inspectSideEffectJournal(dir) {
    if (typeof dir !== 'string' || dir.trim() === '')
        throw new SideEffectJournalError('invalid_options', 'journal dir must be a non-empty string');
    const base = resolve(dir);
    const loaded = await loadJournalFromDisk(base);
    if (loaded.status === 'empty') {
        return { status: 'empty', dir: base, generation: 0, revisionDigest: null, receiptCount: 0, pendingReceiptIds: [] };
    }
    if (loaded.status === 'corrupt') {
        const inspection = {
            status: 'corrupt', dir: base, generation: 0, revisionDigest: null, receiptCount: 0, pendingReceiptIds: [], reason: loaded.reason,
            ...(loaded.corruptGeneration === undefined ? {} : { corruptGeneration: loaded.corruptGeneration }),
        };
        return inspection;
    }
    return {
        status: 'valid', dir: base, generation: loaded.generation, revisionDigest: loaded.headDigest, receiptCount: loaded.receipts.length,
        pendingReceiptIds: loaded.receipts.filter(receipt => receipt.status === 'pending').map(receipt => receipt.id),
        receipts: loaded.receipts.map(cloneReceipt),
    };
}
// ---------------------------------------------------------------------------
// Durable file primitives
// ---------------------------------------------------------------------------
async function fsyncDirectory(directory) {
    let handle;
    try {
        handle = await open(directory, 'r');
        await handle.sync();
    }
    catch (error) {
        const code = errorCode(error);
        // Windows cannot open or fsync a directory handle; directory-entry durability
        // then depends on the filesystem and is documented as best effort there.
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EISDIR' || code === 'EBADF' || code === 'EINVAL' || code === 'ENOTSUP'))
            return;
        if (code === 'EISDIR' || code === 'EBADF' || code === 'EINVAL' || code === 'ENOTSUP')
            return;
        throw error;
    }
    finally {
        if (handle !== undefined)
            await handle.close().catch(() => undefined);
    }
}
async function renameWithRetry(from, to) {
    for (let attempt = 0;; attempt += 1) {
        try {
            await rename(from, to);
            return;
        }
        catch (error) {
            const code = errorCode(error);
            if (attempt < RENAME_RETRY_ATTEMPTS && code !== undefined && RENAME_RETRY_CODES.has(code)) {
                await delay(10 * (attempt + 1));
                continue;
            }
            throw error;
        }
    }
}
/** Write text to a same-directory temp file, fsync it, rename atomically and fsync the directory. */
async function writeAtomicDurable(file, text) {
    const temporary = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
    let handle;
    try {
        handle = await open(temporary, 'wx');
        await handle.writeFile(text, 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        await renameWithRetry(temporary, file);
    }
    catch (error) {
        if (handle !== undefined)
            await handle.close().catch(() => undefined);
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
    }
    await fsyncDirectory(dirname(file));
}
async function ensureBlob(base, sha256, content) {
    const blobsDir = join(base, SIDE_EFFECT_BLOBS_DIR);
    await mkdir(blobsDir, { recursive: true });
    const target = join(blobsDir, sha256);
    let exists = false;
    try {
        const existing = await readFile(target);
        if (existing.length === content.length && sideEffectContentSha256(existing) === sha256)
            return;
        throw new SideEffectJournalError('blob_corrupt', 'existing pre-image blob ' + sha256 + ' does not match its content digest');
    }
    catch (error) {
        if (error instanceof SideEffectJournalError)
            throw error;
        if (errorCode(error) !== 'ENOENT')
            throw error;
        exists = false;
    }
    if (exists)
        return;
    const temporary = join(blobsDir, '.blob-' + sha256 + '.' + process.pid + '.' + randomUUID() + '.tmp');
    let handle;
    try {
        handle = await open(temporary, 'wx');
        await handle.writeFile(content);
        await handle.sync();
        await handle.close();
        handle = undefined;
        await renameWithRetry(temporary, target);
    }
    catch (error) {
        if (handle !== undefined)
            await handle.close().catch(() => undefined);
        await rm(temporary, { force: true }).catch(() => undefined);
        if (errorCode(error) === 'EEXIST' || errorCode(error) === 'EPERM') {
            try {
                const existing = await readFile(target);
                if (existing.length === content.length && sideEffectContentSha256(existing) === sha256)
                    return;
            }
            catch { /* fall through to the original error */ }
        }
        throw error;
    }
    await fsyncDirectory(blobsDir);
}
async function readVerifiedBlob(base, sha256, expectedSize) {
    if (!HEX64.test(sha256))
        throw new SideEffectJournalError('blob_corrupt', 'invalid pre-image blob digest');
    const target = join(base, SIDE_EFFECT_BLOBS_DIR, sha256);
    let content;
    try {
        content = await readFile(target);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            throw new SideEffectJournalError('blob_corrupt', 'pre-image blob ' + sha256 + ' is missing', { sha256 });
        throw error;
    }
    if (expectedSize !== undefined && content.length !== expectedSize) {
        throw new SideEffectJournalError('blob_corrupt', 'pre-image blob ' + sha256 + ' has an unexpected size', { sha256, expectedSize, actualSize: content.length });
    }
    if (sideEffectContentSha256(content) !== sha256) {
        throw new SideEffectJournalError('blob_corrupt', 'pre-image blob ' + sha256 + ' failed its content digest check', { sha256 });
    }
    return content;
}
// ---------------------------------------------------------------------------
// Journal handle
// ---------------------------------------------------------------------------
export class SideEffectJournal {
    dir;
    /** Canonical absolute root that targets are resolved under. */
    root;
    /** Random owner id of this open handle; bound into every receipt it prepares. */
    sessionId;
    maxRetainedBlobs;
    maxBlobBytes;
    state;
    generation;
    headDigest;
    queue = Promise.resolve();
    closed = false;
    constructor(dir, root, sessionId, maxRetainedBlobs, maxBlobBytes, receipts, generation, headDigest) {
        this.dir = dir;
        this.root = root;
        this.sessionId = sessionId;
        this.maxRetainedBlobs = maxRetainedBlobs;
        this.maxBlobBytes = maxBlobBytes;
        this.state = new Map(receipts.map(receipt => [receipt.id, receipt]));
        this.generation = generation;
        this.headDigest = headDigest;
    }
    /**
     * Open (or create) a journal directory. Throws SideEffectJournalError with
     * code 'journal_corrupt' when any generation, chain link or head is invalid;
     * corrupt state is never repaired or trusted automatically.
     */
    static async open(options) {
        if (!isRecord(options))
            throw new SideEffectJournalError('invalid_options', 'options must be an object');
        const dir = options.dir;
        const root = options.root;
        if (typeof dir !== 'string' || dir.trim() === '')
            throw new SideEffectJournalError('invalid_options', 'dir must be a non-empty string');
        if (typeof root !== 'string' || root.trim() === '')
            throw new SideEffectJournalError('invalid_options', 'root must be a non-empty string');
        const maxRetainedBlobs = options.maxRetainedBlobs ?? DEFAULT_MAX_RETAINED_BLOBS;
        const maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
        if (typeof maxRetainedBlobs !== 'number' || !Number.isSafeInteger(maxRetainedBlobs) || maxRetainedBlobs < 1)
            throw new SideEffectJournalError('invalid_options', 'maxRetainedBlobs must be a positive integer');
        if (typeof maxBlobBytes !== 'number' || !Number.isSafeInteger(maxBlobBytes) || maxBlobBytes < 0)
            throw new SideEffectJournalError('invalid_options', 'maxBlobBytes must be a non-negative integer');
        const base = resolve(dir);
        const loaded = await loadJournalFromDisk(base);
        if (loaded.status === 'corrupt') {
            throw new SideEffectJournalError('journal_corrupt', 'side-effect journal is corrupt: ' + loaded.reason, { dir: base, ...(loaded.corruptGeneration === undefined ? {} : { generation: loaded.corruptGeneration }) });
        }
        await mkdir(join(base, SIDE_EFFECT_GENERATIONS_DIR), { recursive: true });
        await mkdir(join(base, SIDE_EFFECT_BLOBS_DIR), { recursive: true });
        const rootAbs = resolve(root);
        await mkdir(rootAbs, { recursive: true });
        const rootReal = await realpath(rootAbs);
        const rootStats = await stat(rootReal);
        if (!rootStats.isDirectory())
            throw new SideEffectJournalError('invalid_options', 'root must resolve to a directory');
        if (loaded.status === 'valid') {
            return new SideEffectJournal(base, rootReal, randomUUID(), maxRetainedBlobs, maxBlobBytes, loaded.receipts, loaded.generation, loaded.headDigest);
        }
        return new SideEffectJournal(base, rootReal, randomUUID(), maxRetainedBlobs, maxBlobBytes, [], 0, null);
    }
    /** Number of the highest durable generation. */
    get generationNumber() { return this.generation; }
    /** Raw SHA-256 of the highest durable generation file. */
    get revisionDigest() { return this.headDigest; }
    /** Snapshot copies of receipts, optionally filtered by status. */
    listReceipts(status) {
        const receipts = [...this.state.values()].filter(receipt => status === undefined || receipt.status === status).map(cloneReceipt);
        return receipts.sort((a, b) => a.preparedAt - b.preparedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    getReceipt(id) {
        const receipt = this.state.get(id);
        return receipt === undefined ? undefined : cloneReceipt(receipt);
    }
    /**
     * Pending receipts prepared by a different owner session than this handle.
     * After a crash (or any reopen) these are the unconfirmed receipts: the
     * effect may or may not have landed. Read-only.
     */
    unconfirmedReceipts() {
        const result = [...this.state.values()].filter(receipt => receipt.status === 'pending' && receipt.ownerSession !== this.sessionId).map(cloneReceipt);
        return result.sort((a, b) => a.preparedAt - b.preparedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    // ---- public operations -------------------------------------------------
    /**
     * Durably snapshot the pre-image and create a pending receipt BEFORE the
     * caller mutates the target. Idempotent by id: replaying the same id for the
     * same operation/target returns the existing receipt without re-snapshotting
     * or writing a generation. Reusing the id for a different operation,
     * target or client intent raises 'idempotency_conflict'.
     */
    prepareFileEffect(input) {
        return this.runExclusive(async () => {
            if (!isRecord(input))
                throw new SideEffectJournalError('invalid_options', 'prepare input must be an object');
            const operation = input.operation;
            if (!SIDE_EFFECT_FILE_OPERATIONS.includes(operation))
                throw new SideEffectJournalError('invalid_options', 'operation must be one of modify, create, delete');
            if (typeof input.target !== 'string')
                throw new SideEffectJournalError('invalid_target', 'target must be a string');
            const relativeTarget = normalizeSideEffectTarget(input.target);
            let clientIntent;
            if (input.intent !== undefined) {
                if (typeof input.intent !== 'string' || input.intent.length === 0 || input.intent.length > 512 || /[\u0000-\u001f\u007f]/.test(input.intent))
                    throw new SideEffectJournalError('invalid_options', 'intent must be a non-empty string of at most 512 characters without control characters');
                clientIntent = input.intent;
            }
            if (input.expectedPostImage !== undefined && !isImageValue(input.expectedPostImage))
                throw new SideEffectJournalError('invalid_options', 'expectedPostImage must be { exists: false } or { exists: true, sha256, size }');
            if (input.id !== undefined && (typeof input.id !== 'string' || !SIDE_EFFECT_RECEIPT_ID_PATTERN.test(input.id)))
                throw new SideEffectJournalError('invalid_receipt_id', 'receipt id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}');
            const note = sanitizeNote(input.note);
            // A stale handle must not snapshot a blob or replay ids against state
            // that a successor handle has already advanced.
            await this.assertFresh();
            if (input.id !== undefined) {
                const existing = this.state.get(input.id);
                if (existing !== undefined) {
                    if (existing.operation !== operation || existing.target !== relativeTarget) {
                        throw new SideEffectJournalError('idempotency_conflict', 'receipt id "' + input.id + '" was already prepared for a different operation or target', { receiptId: input.id, existingOperation: existing.operation, existingTarget: existing.target });
                    }
                    if (clientIntent !== undefined && existing.clientIntent !== undefined && existing.clientIntent !== clientIntent) {
                        throw new SideEffectJournalError('idempotency_conflict', 'receipt id "' + input.id + '" was already prepared with a different client intent', { receiptId: input.id });
                    }
                    return cloneReceipt(existing);
                }
            }
            const id = input.id ?? 'se-' + randomUUID();
            const inspection = await inspectTarget(this.root, relativeTarget);
            let preImage;
            let content;
            if (!inspection.exists) {
                preImage = { exists: false };
            }
            else {
                if (inspection.stats.size > this.maxBlobBytes) {
                    throw new SideEffectJournalError('pre_image_too_large', 'pre-image of "' + relativeTarget + '" is ' + inspection.stats.size + ' bytes, above the limit of ' + this.maxBlobBytes, { target: relativeTarget, size: inspection.stats.size, maxBlobBytes: this.maxBlobBytes });
                }
                content = await readFile(inspection.full);
                if (content.length > this.maxBlobBytes) {
                    throw new SideEffectJournalError('pre_image_too_large', 'pre-image of "' + relativeTarget + '" grew above the limit of ' + this.maxBlobBytes + ' bytes while reading', { target: relativeTarget, maxBlobBytes: this.maxBlobBytes });
                }
                preImage = { exists: true, sha256: sideEffectContentSha256(content), size: content.length, mode: inspection.mode };
            }
            if (operation === 'create' && preImage.exists)
                throw new SideEffectJournalError('pre_image_state_mismatch', 'create requires a target that does not exist; "' + relativeTarget + '" already exists', { target: relativeTarget, operation });
            if (operation !== 'create' && !preImage.exists)
                throw new SideEffectJournalError('pre_image_state_mismatch', operation + ' requires an existing regular file; "' + relativeTarget + '" does not exist', { target: relativeTarget, operation });
            const referenced = this.referencedDigests();
            if (preImage.exists)
                referenced.add(preImage.sha256);
            if (referenced.size > this.maxRetainedBlobs) {
                throw new SideEffectJournalError('blob_retention_limit', 'preparing "' + relativeTarget + '" would retain ' + referenced.size + ' blobs, above the limit of ' + this.maxRetainedBlobs, { referencedBlobs: referenced.size, maxRetainedBlobs: this.maxRetainedBlobs });
            }
            if (preImage.exists && content !== undefined) {
                try {
                    await ensureBlob(this.dir, preImage.sha256, content);
                }
                catch (error) {
                    if (error instanceof SideEffectJournalError)
                        throw error;
                    throw new SideEffectJournalError('journal_write_failed', 'failed to store pre-image blob: ' + errorMessage(error), { target: relativeTarget });
                }
            }
            const now = Date.now();
            const intentDigest = sideEffectSha256({ operation, target: relativeTarget, preImage, expectedPostImage: input.expectedPostImage ?? null, clientIntent: clientIntent ?? null });
            const receipt = {
                id, operation, target: relativeTarget, status: 'pending', preImage,
                ...(input.expectedPostImage === undefined ? {} : { expectedPostImage: input.expectedPostImage }),
                intentDigest,
                ...(clientIntent === undefined ? {} : { clientIntent }),
                ...(note === undefined ? {} : { note }),
                ownerSession: this.sessionId, ownerPid: process.pid, preparedAt: now, updatedAt: now, restoreCount: 0,
            };
            const next = new Map(this.state);
            next.set(id, receipt);
            await this.persist(next, this.dir);
            await this.pruneUnreferenced().catch(() => undefined);
            return cloneReceipt(receipt);
        });
    }
    /**
     * Confirm that the effect completed. Records the actual observed post-image
     * at commit time, so later drift can be detected. Idempotent on committed
     * receipts. If the receipt declared expectedPostImage and the target does
     * not match it, commit is refused with 'commit_mismatch' and nothing changes.
     */
    commitSideEffect(id) {
        return this.runExclusive(async () => {
            assertReceiptId(id);
            const receipt = this.requireReceipt(id);
            if (receipt.status === 'rolled_back')
                throw new SideEffectJournalError('receipt_terminal', 'receipt "' + id + '" is rolled_back and cannot be committed', { receiptId: id, status: receipt.status });
            if (receipt.status === 'committed')
                return cloneReceipt(receipt);
            const observed = await observeTargetImage(this.root, receipt.target);
            if (receipt.expectedPostImage !== undefined && !sameImage(observed, receipt.expectedPostImage)) {
                throw new SideEffectJournalError('commit_mismatch', 'observed post-image of "' + receipt.target + '" does not match the expectedPostImage declared at prepare', { receiptId: id, expected: receipt.expectedPostImage, observed });
            }
            const now = Date.now();
            const updated = { ...receipt, status: 'committed', postImage: observed, committedAt: now, updatedAt: now };
            const next = new Map(this.state);
            next.set(id, updated);
            await this.persist(next, this.dir);
            return cloneReceipt(updated);
        });
    }
    /**
     * Mark a pending receipt as unknown: the effect may or may not have landed
     * (for example a timed-out tool call). Idempotent on unknown receipts.
     */
    markSideEffectUnknown(id, reason) {
        return this.runExclusive(async () => {
            assertReceiptId(id);
            const receipt = this.requireReceipt(id);
            if (receipt.status === 'unknown')
                return cloneReceipt(receipt);
            if (receipt.status !== 'pending')
                throw new SideEffectJournalError('invalid_transition', 'receipt "' + id + '" is ' + receipt.status + ' and cannot become unknown', { receiptId: id, status: receipt.status });
            const now = Date.now();
            const unknownReason = sanitizeNote(reason, 900) ?? 'effect outcome could not be confirmed';
            const updated = { ...receipt, status: 'unknown', unknownAt: now, unknownReason, updatedAt: now };
            const next = new Map(this.state);
            next.set(id, updated);
            await this.persist(next, this.dir);
            return cloneReceipt(updated);
        });
    }
    /**
     * Mark every pending receipt owned by another (inactive) session as unknown.
     * Call once at recovery startup after opening the journal. Returns the
     * receipts transitioned to unknown; a single generation is written when any
     * receipt changes and nothing is written otherwise.
     */
    recoverUnconfirmedReceipts(options = {}) {
        return this.runExclusive(async () => {
            const now = Date.now();
            const customReason = sanitizeNote(options.reason, 700);
            const next = new Map(this.state);
            const changed = [];
            for (const receipt of this.state.values()) {
                if (receipt.status !== 'pending' || receipt.ownerSession === this.sessionId)
                    continue;
                const unknownReason = customReason ?? 'unconfirmed pending receipt from inactive owner session ' + receipt.ownerSession + ' (pid ' + receipt.ownerPid + ')';
                const updated = { ...receipt, status: 'unknown', unknownAt: now, unknownReason, updatedAt: now };
                next.set(receipt.id, updated);
                changed.push(updated);
            }
            if (changed.length === 0)
                return [];
            await this.persist(next, this.dir);
            return changed.map(cloneReceipt);
        });
    }
    /**
     * Cancel a receipt that has not been committed (pending or unknown).
     * Idempotent on rolled_back receipts. A committed receipt must be restored
     * explicitly with restoreSideEffect() instead; aborting it raises
     * 'receipt_committed'. When the target already equals the pre-image the
     * receipt is marked rolled_back without writing any file.
     */
    abortSideEffect(id, options = {}) {
        return this.runExclusive(async () => {
            assertReceiptId(id);
            const receipt = this.requireReceipt(id);
            if (receipt.status === 'rolled_back')
                return { receipt: cloneReceipt(receipt), outcome: 'already_rolled_back', changed: false };
            if (receipt.status === 'committed')
                throw new SideEffectJournalError('receipt_committed', 'receipt "' + id + '" is already committed; use restoreSideEffect() for an explicit controlled rollback', { receiptId: id });
            return this.performRestore(receipt, options);
        });
    }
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
    restoreSideEffect(id, options = {}) {
        return this.runExclusive(async () => {
            assertReceiptId(id);
            const receipt = this.requireReceipt(id);
            if (receipt.status === 'rolled_back')
                return { receipt: cloneReceipt(receipt), outcome: 'already_rolled_back', changed: false };
            return this.performRestore(receipt, options);
        });
    }
    /** Delete every blob not referenced by a pending, committed or unknown receipt. */
    pruneBlobs() {
        return this.runExclusive(async () => await this.pruneUnreferenced());
    }
    /** Read and verify one pre-image blob by its content digest. */
    async readBlob(sha256) {
        return await readVerifiedBlob(this.dir, sha256);
    }
    /** Stop accepting mutations. Already durable state remains readable. */
    close() {
        return this.runExclusive(async () => { this.closed = true; });
    }
    // ---- internals --------------------------------------------------------
    runExclusive(operation) {
        const run = this.queue.then(async () => {
            if (this.closed)
                throw new SideEffectJournalError('journal_closed', 'side-effect journal handle is closed');
            return await operation();
        });
        this.queue = run.then(() => undefined, () => undefined);
        return run;
    }
    requireReceipt(id) {
        const receipt = this.state.get(id);
        if (receipt === undefined)
            throw new SideEffectJournalError('receipt_not_found', 'no side-effect receipt with id "' + id + '"', { receiptId: id });
        return receipt;
    }
    referencedDigests(source = this.state) {
        const referenced = new Set();
        for (const receipt of source.values()) {
            if (receipt.status !== 'rolled_back' && receipt.preImage.exists)
                referenced.add(receipt.preImage.sha256);
        }
        return referenced;
    }
    async pruneUnreferenced() {
        const referenced = this.referencedDigests();
        const blobsDir = join(this.dir, SIDE_EFFECT_BLOBS_DIR);
        let names;
        try {
            names = await readdir(blobsDir);
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT')
                return [];
            throw error;
        }
        const removed = [];
        for (const name of names) {
            if (!HEX64.test(name) || referenced.has(name))
                continue;
            try {
                await rm(join(blobsDir, name), { force: true });
                removed.push(name);
            }
            catch { /* retention cleanup is best effort; a later prune retries */ }
        }
        return removed;
    }
    /**
     * Refuse to write through a handle whose in-memory generation is no longer
     * the durable tip (another handle advanced the journal). This prevents a
     * stale handle from overwriting a successor generation or mutating a target
     * under state it has not observed; reopen the journal to continue.
     */
    async assertFresh() {
        const nextFile = join(sideEffectJournalPaths(this.dir).generations, generationFileName(this.generation + 1));
        let present = false;
        try {
            await lstat(nextFile);
            present = true;
        }
        catch (error) {
            if (errorCode(error) !== 'ENOENT')
                throw new SideEffectJournalError('journal_write_failed', 'failed to inspect journal generation ' + (this.generation + 1) + ': ' + errorMessage(error), { generation: this.generation + 1 });
        }
        if (present) {
            throw new SideEffectJournalError('journal_stale', 'journal handle is stale: generation ' + (this.generation + 1) + ' already exists on disk; reopen the journal before mutating it', { generation: this.generation + 1 });
        }
    }
    async persist(next, dir) {
        const generation = this.generation + 1;
        await this.assertFresh();
        const receipts = [...next.values()].sort((a, b) => a.preparedAt - b.preparedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const body = {
            schema: SIDE_EFFECT_JOURNAL_SCHEMA,
            version: SIDE_EFFECT_JOURNAL_VERSION,
            generation,
            previousDigest: this.headDigest,
            createdAt: Date.now(),
            journal: { receipts },
        };
        const checksum = sideEffectSha256(body);
        const raw = canonicalSideEffectJson({ ...body, checksum }) + '\n';
        const paths = sideEffectJournalPaths(dir);
        await mkdir(paths.generations, { recursive: true });
        const generationFile = join(paths.generations, generationFileName(generation));
        try {
            await writeAtomicDurable(generationFile, raw);
        }
        catch (error) {
            throw new SideEffectJournalError('journal_write_failed', 'failed to persist journal generation ' + generation + ': ' + errorMessage(error), { generation });
        }
        const rawDigest = sideEffectContentSha256(raw);
        const headText = canonicalSideEffectJson({ schema: SIDE_EFFECT_JOURNAL_HEAD_SCHEMA, version: SIDE_EFFECT_JOURNAL_VERSION, generation, digest: rawDigest }) + '\n';
        try {
            await writeAtomicDurable(paths.head, headText);
            await fsyncDirectory(dir);
        }
        catch (error) {
            // The generation rename already succeeded, so the new state is durable
            // and recoverable (the loader adopts a generation ahead of head.json).
            // Adopt it in memory too, so an idempotent retry observes the change.
            this.state = next;
            this.generation = generation;
            this.headDigest = rawDigest;
            throw new SideEffectJournalError('journal_write_failed', 'journal generation ' + generation + ' is durable but updating head.json failed: ' + errorMessage(error), { generation });
        }
        this.state = next;
        this.generation = generation;
        this.headDigest = rawDigest;
    }
    async performRestore(receipt, options) {
        if (options !== undefined && options !== null && typeof options !== 'object')
            throw new SideEffectJournalError('invalid_options', 'restore options must be an object');
        const force = options?.force === true;
        if (options?.expectedPostImage !== undefined && !isImageValue(options.expectedPostImage))
            throw new SideEffectJournalError('invalid_options', 'expectedPostImage must be { exists: false } or { exists: true, sha256, size }');
        const id = receipt.id;
        // Refuse BEFORE touching the target when a successor generation exists:
        // the in-memory receipt state is stale and cannot be trusted for a write.
        await this.assertFresh();
        const observed = await observeTargetImage(this.root, receipt.target);
        const preImageImage = preImageAsImage(receipt.preImage);
        if (sameImage(observed, preImageImage)) {
            const marked = await this.markRolledBack(receipt);
            return { receipt: marked, outcome: 'already_at_pre_image', changed: false };
        }
        const livePending = receipt.status === 'pending' && receipt.ownerSession === this.sessionId;
        if (!livePending) {
            const baseline = receipt.postImage ?? receipt.expectedPostImage ?? options?.expectedPostImage;
            if (baseline === undefined) {
                if (!force) {
                    throw new SideEffectJournalError('post_image_unverified', 'refusing to restore "' + receipt.target + '": no recorded post-image baseline proves the current target belongs to this effect (pass expectedPostImage or force: true to accept)', { receiptId: id, target: receipt.target, observed });
                }
            }
            else if (!sameImage(observed, baseline)) {
                if (!force) {
                    throw new SideEffectJournalError('post_image_drift', 'refusing to restore "' + receipt.target + '": post-image drift detected; current target no longer matches the recorded baseline (pass force: true to overwrite it)', { receiptId: id, target: receipt.target, expected: baseline, observed });
                }
            }
        }
        try {
            if (receipt.preImage.exists) {
                const content = await readVerifiedBlob(this.dir, receipt.preImage.sha256, receipt.preImage.size);
                await this.writePreImage(receipt, content);
            }
            else {
                await this.removeCreatedTarget(receipt);
            }
        }
        catch (error) {
            if (error instanceof SideEffectJournalError)
                throw error;
            throw new SideEffectJournalError('restore_failed', 'failed to restore "' + receipt.target + '": ' + errorMessage(error), { receiptId: id, target: receipt.target });
        }
        const after = await observeTargetImage(this.root, receipt.target);
        if (!sameImage(after, preImageImage)) {
            throw new SideEffectJournalError('restore_verification_failed', 'restored target "' + receipt.target + '" does not match the recorded pre-image; receipt left ' + receipt.status, { receiptId: id, target: receipt.target, expected: preImageImage, observed: after });
        }
        const marked = await this.markRolledBack(receipt);
        await this.pruneUnreferenced().catch(() => undefined);
        return { receipt: marked, outcome: 'restored', changed: true };
    }
    async markRolledBack(receipt) {
        const now = Date.now();
        const updated = { ...receipt, status: 'rolled_back', rolledBackAt: now, updatedAt: now, restoreCount: receipt.restoreCount + 1 };
        const next = new Map(this.state);
        next.set(receipt.id, updated);
        await this.persist(next, this.dir);
        await this.pruneUnreferenced().catch(() => undefined);
        return cloneReceipt(updated);
    }
    async writePreImage(receipt, content) {
        const target = receipt.target;
        // Re-validate every component before touching the filesystem.
        await inspectTarget(this.root, target);
        const full = join(this.root, ...target.split('/'));
        const parent = dirname(full);
        // Only create a missing parent tail after the existing ancestors were
        // validated as real directories inside the root by inspectTarget above.
        await mkdir(parent, { recursive: true });
        const validated = await inspectTarget(this.root, target);
        if (validated.exists && validated.full !== full && validated.full.toLowerCase() !== full.toLowerCase()) {
            throw new SideEffectJournalError('path_traversal', 'target "' + target + '" resolved to an unexpected location', { target });
        }
        const destination = validated.exists ? validated.full : full;
        const temporary = join(dirname(destination), '.agent-teams-restore-' + process.pid + '-' + randomUUID() + '.tmp');
        let handle;
        try {
            handle = await open(temporary, 'wx');
            await handle.writeFile(content);
            await handle.sync();
            await handle.close();
            handle = undefined;
            if (receipt.preImage.exists && receipt.preImage.mode !== undefined) {
                try {
                    await chmod(temporary, receipt.preImage.mode);
                }
                catch { /* mode restore is best effort across platforms/filesystems */ }
            }
            // Final lstat on the destination right before the atomic replace.
            try {
                const current = await lstat(destination);
                if (current.isSymbolicLink())
                    throw new SideEffectJournalError('symlink_rejected', 'refusing to replace a symbolic link or junction at "' + target + '"', { target });
                if (current.isDirectory())
                    throw new SideEffectJournalError('target_is_directory', 'refusing to replace directory "' + target + '"', { target });
                if (!current.isFile())
                    throw new SideEffectJournalError('target_not_regular_file', 'refusing to replace non-regular file "' + target + '"', { target });
            }
            catch (error) {
                if (error instanceof SideEffectJournalError)
                    throw error;
                if (errorCode(error) !== 'ENOENT')
                    throw error;
            }
            await renameWithRetry(temporary, destination);
        }
        catch (error) {
            if (handle !== undefined)
                await handle.close().catch(() => undefined);
            await rm(temporary, { force: true }).catch(() => undefined);
            throw error;
        }
        await fsyncDirectory(dirname(destination));
    }
    async removeCreatedTarget(receipt) {
        const target = receipt.target;
        const validated = await inspectTarget(this.root, target);
        if (!validated.exists)
            return;
        await unlink(validated.full);
        await fsyncDirectory(dirname(validated.full));
    }
}
function assertReceiptId(id) {
    if (typeof id !== 'string' || !SIDE_EFFECT_RECEIPT_ID_PATTERN.test(id))
        throw new SideEffectJournalError('invalid_receipt_id', 'receipt id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}');
}
