/**
 * AgentTeams v0.5.0 shared workspace, artifact registry, handoff and replay core.
 *
 * Storage layout lives INSIDE each team directory so lifecycle moves are
 * atomic and purge removes it with the team:
 *   <teamDir>/workspace/workspace.json   notes + decisions (versioned JSON)
 *   <teamDir>/workspace/artifacts.json   artifact registry (metadata only)
 *   <teamDir>/workspace/blobs/<sha256>   content-addressed artifact bytes
 *
 * Shared rules:
 * - Every operation resolves the team through team-lifecycle (live, archived,
 *   trashed). Reads work for all three states and report readOnly=true;
 *   mutations are refused unless the team is live.
 * - Paths are resolved with lstat/realpath containment checks; symbolic links
 *   and junctions inside the workspace are never followed.
 * - Notes, decisions and text artifacts are passed through pattern redaction
 *   on write AND on read. Redaction is defense in depth, not a guarantee:
 *   it cannot recognize an arbitrary high-entropy secret with no recognizable
 *   shape. Callers must not put credentials into shared content in the first
 *   place.
 * - Writes are serialized process-wide by withTeamLock (same key shape as the
 *   team runtime and lifecycle) and installed with atomic temp+rename. Edits
 *   require the caller's expectedRevision; a stale revision is a 409 conflict.
 *   This is NOT a cross-process transaction: two OS processes mutating the
 *   same team concurrently are last-writer-wins, like the rest of the state.
 * - Storage is bounded: per-field character limits, per-team item counts,
 *   workspace.json byte cap, per-artifact byte cap and a total workspace byte
 *   cap. Exceeding a bound fails closed with a typed error.
 *
 * No host, HTTP or client code lives here.
 *
 * @module dsh-agent-teams/shared-workspace
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteText, withTeamLock } from "./state.js";
import { assertValidTeamId, getTeamLifecycle, LifecycleError, locateLifecycleTeam, readLifecycleAudit, } from "./team-lifecycle.js";
import { redactTraceString, TraceStore } from "./trace-store.js";
// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------
export const SHARED_WORKSPACE_SCHEMA_VERSION = 1;
export const SHARED_WORKSPACE_DIR = 'workspace';
export const SHARED_WORKSPACE_FILE = 'workspace.json';
export const SHARED_ARTIFACTS_FILE = 'artifacts.json';
export const SHARED_BLOB_DIR = 'blobs';
export const SHARED_NOTE_ID_PATTERN = /^n_[a-f0-9]{12}$/;
export const SHARED_DECISION_ID_PATTERN = /^d_[a-f0-9]{12}$/;
export const SHARED_ARTIFACT_ID_PATTERN = /^a_[a-f0-9]{12}$/;
export const SHARED_SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const SHARED_DECISION_STATUSES = ['proposed', 'accepted', 'rejected', 'superseded'];
export const SHARED_ARTIFACT_KINDS = ['doc', 'diff', 'report', 'image', 'commit'];
/** Media types accepted per artifact kind. SVG/HTML and other active content are intentionally absent. */
export const SHARED_ARTIFACT_MEDIA_TYPES = Object.freeze({
    doc: Object.freeze(['text/plain', 'text/markdown', 'application/json', 'text/csv', 'application/pdf']),
    diff: Object.freeze(['text/x-diff', 'text/plain']),
    report: Object.freeze(['text/markdown', 'text/plain', 'application/json', 'text/csv']),
    image: Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    commit: Object.freeze(['application/vnd.agent-teams.commit+json', 'application/json', 'text/plain']),
});
export const SHARED_REPLAY_EVENT_KINDS = ['task', 'attempt', 'decision', 'lifecycle', 'message', 'trace'];
export const SHARED_REPLAY_EXPORT_FORMATS = ['json', 'jsonl', 'markdown'];
export const SHARED_LIMITS = Object.freeze({
    maxNoteTitleChars: 200,
    maxNoteBodyChars: 16_000,
    maxNoteTags: 16,
    maxTagChars: 40,
    maxAuthorChars: 64,
    maxNotesPerTeam: 200,
    maxDecisionsPerTeam: 200,
    maxNoteHistory: 5,
    maxDecisionTitleChars: 200,
    maxDecisionBodyChars: 8_000,
    maxArtifactsPerTeam: 200,
    maxArtifactTitleChars: 200,
    maxArtifactDescriptionChars: 1_000,
    maxArtifactFileNameChars: 120,
    maxArtifactTextBytes: 512 * 1024,
    maxArtifactBinaryBytes: 1024 * 1024,
    maxArtifactPreviewChars: 2_000,
    maxImagePreviewBytes: 96 * 1024,
    maxWorkspaceJsonBytes: 4 * 1024 * 1024,
    maxArtifactsJsonBytes: 1 * 1024 * 1024,
    maxWorkspaceTotalBytes: 16 * 1024 * 1024,
    maxSearchQueryChars: 200,
    maxSearchTokens: 12,
    maxSnippetChars: 200,
    maxHandoffExcerptChars: 400,
    maxReplayQueryChars: 200,
    maxReplayPageLimit: 500,
    defaultReplayPageLimit: 100,
    maxReplayTraceEvents: 3_000,
    maxReplayMessages: 2_000,
    maxReplayInboxFiles: 200,
    maxReplayInboxFileBytes: 4 * 1024 * 1024,
    maxReplayExportEvents: 5_000,
    maxReplayMessageExcerptChars: 240,
    maxReplayOutputExcerptChars: 300,
});
const ERROR_STATUS = Object.freeze({
    invalid_request: 400,
    invalid_content: 400,
    unsupported_media_type: 415,
    unsafe_path: 400,
    team_not_found: 404,
    team_purged: 404,
    team_purging: 409,
    team_read_only: 409,
    not_found: 404,
    revision_conflict: 409,
    limit_exceeded: 400,
    storage_limit: 413,
    corrupt_store: 500,
    io_error: 500,
});
/** Typed error for every shared-workspace failure. status is always derived from code. */
export class SharedWorkspaceError extends Error {
    code;
    status;
    details;
    constructor(code, message, details) {
        super(message);
        this.name = 'SharedWorkspaceError';
        this.code = code;
        this.status = ERROR_STATUS[code];
        if (details !== undefined)
            this.details = details;
    }
}
function fail(code, message, details) {
    throw new SharedWorkspaceError(code, message, details);
}
function isErrno(error, ...codes) {
    if (typeof error !== 'object' || error === null)
        return false;
    const code = error.code;
    return typeof code === 'string' && codes.includes(code);
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function sha256Hex(value) {
    return createHash('sha256').update(value).digest('hex');
}
function samePath(a, b) {
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function isContained(root, candidate) {
    const rel = relative(root, candidate);
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
function isContainedOrEqual(root, candidate) {
    return samePath(root, candidate) || isContained(root, candidate);
}
function isPlainRecord(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
function isFiniteNonNegative(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function isPositiveInteger(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}
function isNonNegativeInteger(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
function codePointLength(value) {
    return Array.from(value).length;
}
function truncateChars(value, maxChars) {
    const chars = Array.from(value);
    if (chars.length <= maxChars)
        return { text: value, truncated: false };
    return { text: chars.slice(0, maxChars).join(''), truncated: true };
}
function cloneTags(tags) {
    return [...tags];
}
function nowOf(options) {
    const value = options?.now;
    if (typeof value === 'function') {
        const at = value();
        if (!isFiniteNonNegative(at))
            fail('invalid_request', 'now() must return a finite non-negative epoch millisecond number');
        return at;
    }
    if (typeof value === 'number') {
        if (!isFiniteNonNegative(value))
            fail('invalid_request', 'now must be a finite non-negative epoch millisecond number');
        return value;
    }
    return Date.now();
}
// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------
const REDACTED = '[REDACTED]';
const EXTRA_SECRET_ASSIGNMENT = /\b(password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|session[_-]?token)\b(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;
function countRedacted(value) {
    let count = 0;
    let index = value.indexOf(REDACTED);
    while (index !== -1) {
        count += 1;
        index = value.indexOf(REDACTED, index + REDACTED.length);
    }
    return count;
}
/**
 * Pattern-based redaction for shared-workspace text. Runs the trace-store
 * redactor (PEM keys, URL credentials, secret assignments, bearer/basic/token,
 * JWTs, well-known provider keys) and then a small extra named-secret pass.
 */
export function redactWorkspaceText(value) {
    const first = redactTraceString(value);
    const second = first.replace(EXTRA_SECRET_ASSIGNMENT, (_match, key, separator) => key + separator + REDACTED);
    const delta = countRedacted(second) - countRedacted(value);
    return { text: second, redacted: second !== value, redactions: delta > 0 ? delta : second !== value ? 1 : 0 };
}
function redactTo(value) {
    return redactWorkspaceText(value).text;
}
// ---------------------------------------------------------------------------
// Field validation
// ---------------------------------------------------------------------------
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MULTILINE_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
function expectString(value, field, maxChars, options = {}) {
    if (typeof value !== 'string')
        fail('invalid_request', field + ' must be a string', { field });
    const trim = options.trim !== false;
    const text = trim ? value.trim() : value;
    if (options.allowEmpty !== true && text === '')
        fail('invalid_request', field + ' must not be empty', { field });
    if (options.singleLine !== false && CONTROL_CHARS.test(text))
        fail('invalid_request', field + ' must not contain control characters', { field });
    if (options.singleLine === false && MULTILINE_CONTROL_CHARS.test(text))
        fail('invalid_request', field + ' must not contain control characters other than tab/newline', { field });
    if (codePointLength(text) > maxChars)
        fail('limit_exceeded', field + ' exceeds the ' + maxChars + ' character limit', { field, maxChars });
    return text;
}
function expectOptionalString(value, field, maxChars, options = {}) {
    if (value === undefined || value === null)
        return undefined;
    return expectString(value, field, maxChars, options);
}
function validateAuthorLabel(value, options, field) {
    const raw = value === undefined ? (options?.actor ?? 'owner') : value;
    if (typeof raw !== 'string')
        fail('invalid_request', field + ' must be a string', { field });
    const trimmed = raw.trim();
    if (trimmed === '')
        fail('invalid_request', field + ' must not be empty', { field });
    if (CONTROL_CHARS.test(trimmed))
        fail('invalid_request', field + ' must not contain control characters', { field });
    if (codePointLength(trimmed) > SHARED_LIMITS.maxAuthorChars)
        fail('limit_exceeded', field + ' exceeds the ' + SHARED_LIMITS.maxAuthorChars + ' character limit', { field });
    const safe = redactTo(trimmed).trim();
    if (safe === '')
        fail('invalid_request', field + ' must not be empty after redaction', { field });
    return safe;
}
const TAG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._:-]*$/u;
function validateTags(value) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value))
        fail('invalid_request', 'tags must be an array of strings', { field: 'tags' });
    if (value.length > SHARED_LIMITS.maxNoteTags)
        fail('limit_exceeded', 'tags must contain at most ' + SHARED_LIMITS.maxNoteTags + ' entries', { field: 'tags' });
    const seen = new Set();
    const tags = [];
    for (const item of value) {
        if (typeof item !== 'string')
            fail('invalid_request', 'tags must be an array of strings', { field: 'tags' });
        const tag = item.trim().toLowerCase();
        if (tag === '' || codePointLength(tag) > SHARED_LIMITS.maxTagChars)
            fail('invalid_request', 'each tag must be 1..' + SHARED_LIMITS.maxTagChars + ' characters', { field: 'tags' });
        if (!TAG_PATTERN.test(tag))
            fail('invalid_request', 'tag "' + tag + '" contains unsupported characters', { field: 'tags' });
        if (!seen.has(tag)) {
            seen.add(tag);
            tags.push(tag);
        }
    }
    return tags;
}
function validateTaskLink(value, team, field = 'taskId') {
    if (typeof value !== 'string')
        fail('invalid_request', field + ' must be a string', { field });
    const taskId = value.trim();
    if (taskId === '' || codePointLength(taskId) > 64 || CONTROL_CHARS.test(taskId))
        fail('invalid_request', field + ' must be a non-empty task id of at most 64 characters', { field });
    if (!team.tasks.some((task) => task.id === taskId))
        fail('invalid_request', 'task "' + taskId + '" does not exist in team "' + team.id + '"', { field, taskId });
    return taskId;
}
function validateOptionalTaskLink(value, team, field = 'taskId') {
    if (value === undefined || value === null)
        return undefined;
    return validateTaskLink(value, team, field);
}
function validateMemberLink(value, team, field = 'member') {
    if (typeof value !== 'string')
        fail('invalid_request', field + ' must be a string', { field });
    const member = value.trim();
    if (member === '' || codePointLength(member) > 64 || CONTROL_CHARS.test(member))
        fail('invalid_request', field + ' must be a non-empty member name or id of at most 64 characters', { field });
    const known = member === 'captain' || team.members.some((item) => item.name === member || item.id === member);
    if (!known)
        fail('invalid_request', 'member "' + member + '" does not exist in team "' + team.id + '"', { field });
    return member;
}
function validateOptionalMemberLink(value, team, field = 'member') {
    if (value === undefined || value === null)
        return undefined;
    return validateMemberLink(value, team, field);
}
function lifecycleFail(error) {
    if (error instanceof SharedWorkspaceError)
        throw error;
    if (error instanceof LifecycleError) {
        if (error.code === 'invalid_team_id')
            fail('invalid_request', 'team id is not valid', { field: 'teamId' });
        if (error.code === 'team_not_found')
            fail('team_not_found', error.message);
        fail('io_error', 'team lifecycle lookup failed: ' + error.message);
    }
    fail('io_error', 'team lifecycle lookup failed: ' + errorMessage(error));
}
async function canonicalStateRootForWorkspace(stateRoot) {
    if (typeof stateRoot !== 'string' || stateRoot.trim() === '')
        fail('invalid_request', 'stateRoot must be a non-empty string', { field: 'stateRoot' });
    const abs = resolve(stateRoot);
    let real = '';
    try {
        real = await realpath(abs);
        const st = await lstat(real);
        if (!st.isDirectory())
            fail('invalid_request', 'state root must be a directory', { field: 'stateRoot' });
    }
    catch (error) {
        if (error instanceof SharedWorkspaceError)
            throw error;
        if (isErrno(error, 'ENOENT', 'ENOTDIR'))
            fail('team_not_found', 'state root does not exist');
        fail('io_error', 'cannot resolve state root: ' + errorMessage(error));
    }
    return real;
}
/** Verify <teamDir>/workspace without following links. Returns the canonical workspace dir when it exists. */
async function inspectWorkspaceDir(teamDir) {
    const candidate = join(teamDir, SHARED_WORKSPACE_DIR);
    let st;
    try {
        st = await lstat(candidate);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT', 'ENOTDIR'))
            return { exists: false, dir: candidate };
        fail('io_error', 'cannot inspect shared workspace directory: ' + errorMessage(error));
    }
    if (st.isSymbolicLink())
        fail('unsafe_path', 'shared workspace directory must not be a symbolic link');
    if (!st.isDirectory())
        fail('corrupt_store', 'shared workspace path is not a directory');
    let real = '';
    try {
        real = await realpath(candidate);
    }
    catch (error) {
        fail('io_error', 'cannot resolve shared workspace directory: ' + errorMessage(error));
    }
    if (!isContainedOrEqual(teamDir, real) || !samePath(real, candidate))
        fail('unsafe_path', 'shared workspace directory escapes the team directory');
    return { exists: true, dir: real };
}
async function resolveWorkspaceContext(stateRoot, teamId, mode) {
    if (typeof teamId !== 'string')
        fail('invalid_request', 'teamId must be a string', { field: 'teamId' });
    try {
        assertValidTeamId(teamId);
    }
    catch (error) {
        lifecycleFail(error);
    }
    const canonicalRoot = await canonicalStateRootForWorkspace(stateRoot);
    let location;
    try {
        location = await locateLifecycleTeam(canonicalRoot, teamId);
    }
    catch (error) {
        lifecycleFail(error);
    }
    if (location === undefined) {
        let code = 'team_not_found';
        let message = 'team "' + teamId + '" does not exist';
        try {
            const view = await getTeamLifecycle(canonicalRoot, teamId);
            if (view.state === 'purging') {
                code = 'team_purging';
                message = 'team "' + teamId + '" is being purged; its shared workspace is unavailable';
            }
        }
        catch (error) {
            if (error instanceof LifecycleError && error.code === 'team_not_found') {
                let audit = [];
                try {
                    audit = await readLifecycleAudit(canonicalRoot);
                }
                catch {
                    audit = [];
                }
                if (audit.some((event) => event.teamId === teamId && /purge/i.test(event.action))) {
                    code = 'team_purged';
                    message = 'team "' + teamId + '" was purged; its shared workspace is no longer available';
                }
            }
            else if (error instanceof LifecycleError) {
                lifecycleFail(error);
            }
            else {
                fail('io_error', 'team lifecycle lookup failed: ' + errorMessage(error));
            }
        }
        fail(code, message, { teamId });
    }
    if (location.team.id !== teamId)
        fail('corrupt_store', 'team state id does not match its directory', { teamId });
    const info = await inspectWorkspaceDir(location.dir);
    if (mode === 'write' && location.state !== 'live') {
        fail('team_read_only', 'team "' + teamId + '" is ' + location.state + '; its shared workspace is read-only', { teamId, lifecycleState: location.state });
    }
    return {
        canonicalRoot,
        teamId,
        team: location.team,
        lifecycleState: location.state,
        readOnly: location.state !== 'live',
        teamDir: location.dir,
        workspaceDir: info.dir,
        workspaceExists: info.exists,
        blobsDir: join(info.dir, SHARED_BLOB_DIR),
    };
}
/** Run fn under the team lock with a freshly resolved context (re-checks that the team is still live for writes). */
async function withWorkspaceLock(stateRoot, teamId, mode, fn) {
    if (typeof teamId !== 'string')
        fail('invalid_request', 'teamId must be a string', { field: 'teamId' });
    const key = 'team:' + resolve(stateRoot) + ':' + teamId;
    return withTeamLock(key, async () => {
        const ctx = await resolveWorkspaceContext(stateRoot, teamId, mode);
        return fn(ctx);
    });
}
/** Create <teamDir>/workspace for a live team. Never resurrects a moved team directory. */
async function ensureWorkspaceDir(ctx) {
    let teamStat;
    try {
        teamStat = await lstat(ctx.teamDir);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT', 'ENOTDIR'))
            fail('team_not_found', 'team "' + ctx.teamId + '" does not exist');
        fail('io_error', 'cannot inspect team directory: ' + errorMessage(error));
    }
    if (teamStat.isSymbolicLink() || !teamStat.isDirectory())
        fail('unsafe_path', 'team directory is not a real directory');
    let location;
    try {
        location = await locateLifecycleTeam(ctx.canonicalRoot, ctx.teamId);
    }
    catch (error) {
        lifecycleFail(error);
    }
    if (location === undefined || location.state !== 'live' || !samePath(location.dir, ctx.teamDir)) {
        fail('team_read_only', 'team "' + ctx.teamId + '" is no longer live; its shared workspace cannot be modified', { teamId: ctx.teamId });
    }
    try {
        await mkdir(ctx.workspaceDir);
    }
    catch (error) {
        if (!isErrno(error, 'EEXIST')) {
            if (isErrno(error, 'ENOENT', 'ENOTDIR'))
                fail('team_not_found', 'team "' + ctx.teamId + '" does not exist');
            fail('io_error', 'cannot create shared workspace directory: ' + errorMessage(error));
        }
    }
    const info = await inspectWorkspaceDir(ctx.teamDir);
    if (!info.exists)
        fail('io_error', 'shared workspace directory is unavailable');
    ctx.workspaceExists = true;
    ctx.workspaceDir = info.dir;
    ctx.blobsDir = join(info.dir, SHARED_BLOB_DIR);
}
async function inspectRegularFile(workspaceDir, fileName) {
    const target = join(workspaceDir, fileName);
    let st;
    try {
        st = await lstat(target);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT', 'ENOTDIR'))
            return undefined;
        fail('io_error', 'cannot stat ' + fileName + ': ' + errorMessage(error));
    }
    if (st.isSymbolicLink())
        fail('unsafe_path', fileName + ' must not be a symbolic link');
    if (!st.isFile())
        fail('corrupt_store', fileName + ' is not a regular file');
    let real = '';
    try {
        real = await realpath(target);
    }
    catch (error) {
        fail('io_error', 'cannot resolve ' + fileName + ': ' + errorMessage(error));
    }
    if (!isContainedOrEqual(workspaceDir, real))
        fail('unsafe_path', fileName + ' escapes the shared workspace directory');
    return { path: target, size: st.size };
}
async function readBoundedText(ctx, fileName, maxBytes) {
    if (!ctx.workspaceExists)
        return undefined;
    const info = await inspectRegularFile(ctx.workspaceDir, fileName);
    if (info === undefined)
        return undefined;
    if (info.size > maxBytes)
        fail('corrupt_store', fileName + ' exceeds the ' + maxBytes + ' byte limit');
    let raw = '';
    try {
        raw = await readFile(info.path, 'utf8');
    }
    catch (error) {
        fail('io_error', 'cannot read ' + fileName + ': ' + errorMessage(error));
    }
    if (Buffer.byteLength(raw, 'utf8') > maxBytes)
        fail('corrupt_store', fileName + ' exceeds the ' + maxBytes + ' byte limit');
    return raw;
}
function emptyWorkspaceData() {
    return { version: SHARED_WORKSPACE_SCHEMA_VERSION, revision: 0, updatedAt: 0, notes: [], decisions: [] };
}
function emptyArtifactsData() {
    return { version: SHARED_WORKSPACE_SCHEMA_VERSION, revision: 0, updatedAt: 0, artifacts: [] };
}
function storedOptionalString(obj, key, maxChars) {
    const value = obj[key];
    if (value === undefined)
        return undefined;
    if (typeof value !== 'string' || codePointLength(value) > maxChars)
        fail('corrupt_store', 'stored field "' + key + '" is invalid');
    return value;
}
function storedRequiredString(obj, key, maxChars) {
    const value = storedOptionalString(obj, key, maxChars);
    if (value === undefined)
        fail('corrupt_store', 'stored field "' + key + '" is missing');
    return value;
}
function storedStringArray(obj, key, maxItems, maxChars) {
    const value = obj[key];
    if (!Array.isArray(value) || value.length > maxItems)
        fail('corrupt_store', 'stored field "' + key + '" is invalid');
    const out = [];
    for (const item of value) {
        if (typeof item !== 'string' || codePointLength(item) > maxChars)
            fail('corrupt_store', 'stored field "' + key + '" is invalid');
        out.push(item);
    }
    return out;
}
function storedBoolean(obj, key) {
    const value = obj[key];
    if (typeof value !== 'boolean')
        fail('corrupt_store', 'stored field "' + key + '" is invalid');
    return value;
}
function storedCount(obj, key, minimum) {
    const value = obj[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum)
        fail('corrupt_store', 'stored field "' + key + '" is invalid');
    return value;
}
function storedTimestamp(obj, key) {
    const value = obj[key];
    if (!isFiniteNonNegative(value))
        fail('corrupt_store', 'stored field "' + key + '" is invalid');
    return value;
}
const STORED_TEXT_SLACK = 4096;
function parseStoredNote(raw) {
    if (!isPlainRecord(raw))
        fail('corrupt_store', 'stored note is not an object');
    const id = storedRequiredString(raw, 'id', 32);
    if (!SHARED_NOTE_ID_PATTERN.test(id))
        fail('corrupt_store', 'stored note id is invalid');
    const title = storedRequiredString(raw, 'title', SHARED_LIMITS.maxNoteTitleChars + STORED_TEXT_SLACK);
    const body = storedRequiredString(raw, 'body', SHARED_LIMITS.maxNoteBodyChars + STORED_TEXT_SLACK);
    const tags = storedStringArray(raw, 'tags', SHARED_LIMITS.maxNoteTags + 8, SHARED_LIMITS.maxTagChars + 16);
    const author = storedRequiredString(raw, 'author', SHARED_LIMITS.maxAuthorChars + 32);
    const createdAt = storedTimestamp(raw, 'createdAt');
    const updatedAt = storedTimestamp(raw, 'updatedAt');
    const revision = storedCount(raw, 'revision', 1);
    const redacted = storedBoolean(raw, 'redacted');
    const redactions = storedCount(raw, 'redactions', 0);
    const historyRaw = raw.history;
    if (!Array.isArray(historyRaw) || historyRaw.length > SHARED_LIMITS.maxNoteHistory + 2)
        fail('corrupt_store', 'stored note history is invalid');
    const history = [];
    for (const entryRaw of historyRaw) {
        if (!isPlainRecord(entryRaw))
            fail('corrupt_store', 'stored note history entry is invalid');
        const entry = {
            revision: storedCount(entryRaw, 'revision', 1),
            title: storedRequiredString(entryRaw, 'title', SHARED_LIMITS.maxNoteTitleChars + STORED_TEXT_SLACK),
            body: storedRequiredString(entryRaw, 'body', SHARED_LIMITS.maxNoteBodyChars + STORED_TEXT_SLACK),
            tags: storedStringArray(entryRaw, 'tags', SHARED_LIMITS.maxNoteTags + 8, SHARED_LIMITS.maxTagChars + 16),
            editedAt: storedTimestamp(entryRaw, 'editedAt'),
            editedBy: storedRequiredString(entryRaw, 'editedBy', SHARED_LIMITS.maxAuthorChars + 32),
        };
        history.push(entry);
    }
    const note = { id, title, body, tags, author, createdAt, updatedAt, revision, history, redacted, redactions };
    const taskId = storedOptionalString(raw, 'taskId', 64);
    if (taskId !== undefined)
        note.taskId = taskId;
    const lastEditedBy = storedOptionalString(raw, 'lastEditedBy', SHARED_LIMITS.maxAuthorChars + 32);
    if (lastEditedBy !== undefined)
        note.lastEditedBy = lastEditedBy;
    return note;
}
function isDecisionStatus(value) {
    return typeof value === 'string' && SHARED_DECISION_STATUSES.includes(value);
}
function parseStoredDecision(raw) {
    if (!isPlainRecord(raw))
        fail('corrupt_store', 'stored decision is not an object');
    const id = storedRequiredString(raw, 'id', 32);
    if (!SHARED_DECISION_ID_PATTERN.test(id))
        fail('corrupt_store', 'stored decision id is invalid');
    const title = storedRequiredString(raw, 'title', SHARED_LIMITS.maxDecisionTitleChars + STORED_TEXT_SLACK);
    const body = storedRequiredString(raw, 'body', SHARED_LIMITS.maxDecisionBodyChars + STORED_TEXT_SLACK);
    const status = raw.status;
    if (!isDecisionStatus(status))
        fail('corrupt_store', 'stored decision status is invalid');
    const author = storedRequiredString(raw, 'author', SHARED_LIMITS.maxAuthorChars + 32);
    const createdAt = storedTimestamp(raw, 'createdAt');
    const updatedAt = storedTimestamp(raw, 'updatedAt');
    const revision = storedCount(raw, 'revision', 1);
    const redacted = storedBoolean(raw, 'redacted');
    const redactions = storedCount(raw, 'redactions', 0);
    const decision = { id, title, body, status, author, createdAt, updatedAt, revision, redacted, redactions };
    const taskId = storedOptionalString(raw, 'taskId', 64);
    if (taskId !== undefined)
        decision.taskId = taskId;
    const decidedBy = storedOptionalString(raw, 'decidedBy', SHARED_LIMITS.maxAuthorChars + 32);
    if (decidedBy !== undefined)
        decision.decidedBy = decidedBy;
    const lastEditedBy = storedOptionalString(raw, 'lastEditedBy', SHARED_LIMITS.maxAuthorChars + 32);
    if (lastEditedBy !== undefined)
        decision.lastEditedBy = lastEditedBy;
    const supersedes = storedOptionalString(raw, 'supersedes', 32);
    if (supersedes !== undefined) {
        if (!SHARED_DECISION_ID_PATTERN.test(supersedes))
            fail('corrupt_store', 'stored decision supersedes link is invalid');
        decision.supersedes = supersedes;
    }
    const supersededBy = storedOptionalString(raw, 'supersededBy', 32);
    if (supersededBy !== undefined) {
        if (!SHARED_DECISION_ID_PATTERN.test(supersededBy))
            fail('corrupt_store', 'stored decision supersededBy link is invalid');
        decision.supersededBy = supersededBy;
    }
    return decision;
}
function parseWorkspaceData(text) {
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        fail('corrupt_store', 'shared workspace store is not valid JSON');
    }
    if (!isPlainRecord(raw))
        fail('corrupt_store', 'shared workspace store root must be an object');
    if (raw.version !== SHARED_WORKSPACE_SCHEMA_VERSION)
        fail('corrupt_store', 'shared workspace store has an unsupported schema version');
    if (!isNonNegativeInteger(raw.revision) || !isFiniteNonNegative(raw.updatedAt))
        fail('corrupt_store', 'shared workspace store header is invalid');
    if (!Array.isArray(raw.notes) || !Array.isArray(raw.decisions))
        fail('corrupt_store', 'shared workspace store lists are invalid');
    if (raw.notes.length > SHARED_LIMITS.maxNotesPerTeam || raw.decisions.length > SHARED_LIMITS.maxDecisionsPerTeam)
        fail('corrupt_store', 'shared workspace store exceeds item limits');
    const notes = raw.notes.map((item) => parseStoredNote(item));
    const decisions = raw.decisions.map((item) => parseStoredDecision(item));
    const noteIds = new Set();
    for (const note of notes) {
        if (noteIds.has(note.id))
            fail('corrupt_store', 'shared workspace store contains a duplicate note id');
        noteIds.add(note.id);
    }
    const decisionIds = new Set();
    for (const decision of decisions) {
        if (decisionIds.has(decision.id))
            fail('corrupt_store', 'shared workspace store contains a duplicate decision id');
        decisionIds.add(decision.id);
    }
    return { version: SHARED_WORKSPACE_SCHEMA_VERSION, revision: raw.revision, updatedAt: raw.updatedAt, notes, decisions };
}
function isArtifactKind(value) {
    return typeof value === 'string' && SHARED_ARTIFACT_KINDS.includes(value);
}
function isAllowedMediaType(kind, mediaType) {
    return SHARED_ARTIFACT_MEDIA_TYPES[kind].includes(mediaType);
}
function isValidFileName(value) {
    return value !== '.' && value !== '..' && !/[\/\\\u0000-\u001f\u007f]/.test(value);
}
function parseStoredArtifact(raw) {
    if (!isPlainRecord(raw))
        fail('corrupt_store', 'stored artifact is not an object');
    const id = storedRequiredString(raw, 'id', 32);
    if (!SHARED_ARTIFACT_ID_PATTERN.test(id))
        fail('corrupt_store', 'stored artifact id is invalid');
    if (!isArtifactKind(raw.kind))
        fail('corrupt_store', 'stored artifact kind is invalid');
    const kind = raw.kind;
    const title = storedRequiredString(raw, 'title', SHARED_LIMITS.maxArtifactTitleChars + STORED_TEXT_SLACK);
    const mediaType = storedRequiredString(raw, 'mediaType', 128);
    if (!isAllowedMediaType(kind, mediaType))
        fail('corrupt_store', 'stored artifact media type is not allowed for its kind');
    const size = storedCount(raw, 'size', 0);
    if (size > SHARED_LIMITS.maxArtifactBinaryBytes)
        fail('corrupt_store', 'stored artifact size exceeds limits');
    const sha256 = storedRequiredString(raw, 'sha256', 64);
    if (!SHARED_SHA256_PATTERN.test(sha256))
        fail('corrupt_store', 'stored artifact digest is invalid');
    const fileName = storedRequiredString(raw, 'fileName', SHARED_LIMITS.maxArtifactFileNameChars + 16);
    if (fileName === '' || !isValidFileName(fileName))
        fail('corrupt_store', 'stored artifact file name is invalid');
    const author = storedRequiredString(raw, 'author', SHARED_LIMITS.maxAuthorChars + 32);
    const createdAt = storedTimestamp(raw, 'createdAt');
    const redacted = storedBoolean(raw, 'redacted');
    const redactions = storedCount(raw, 'redactions', 0);
    const hasBlob = storedBoolean(raw, 'hasBlob');
    if (kind === 'commit' && hasBlob)
        fail('corrupt_store', 'stored commit artifact must not reference a blob');
    if (kind !== 'commit' && !hasBlob)
        fail('corrupt_store', 'stored artifact must reference a blob');
    const record = { id, kind, title, mediaType, size, sha256, fileName, author, createdAt, redacted, redactions, hasBlob };
    const description = storedOptionalString(raw, 'description', SHARED_LIMITS.maxArtifactDescriptionChars + STORED_TEXT_SLACK);
    if (description !== undefined)
        record.description = description;
    const taskId = storedOptionalString(raw, 'taskId', 64);
    if (taskId !== undefined)
        record.taskId = taskId;
    const member = storedOptionalString(raw, 'member', 64);
    if (member !== undefined)
        record.member = member;
    if (raw.commit !== undefined) {
        const commitRaw = raw.commit;
        if (!isPlainRecord(commitRaw))
            fail('corrupt_store', 'stored artifact commit is invalid');
        const sha = storedRequiredString(commitRaw, 'sha', 64);
        if (!/^[a-f0-9]{7,64}$/.test(sha))
            fail('corrupt_store', 'stored artifact commit sha is invalid');
        const commit = { sha };
        const repo = storedOptionalString(commitRaw, 'repo', 512);
        if (repo !== undefined)
            commit.repo = repo;
        const message = storedOptionalString(commitRaw, 'message', 2048 + STORED_TEXT_SLACK);
        if (message !== undefined)
            commit.message = message;
        record.commit = commit;
    }
    if (kind === 'commit' && record.commit === undefined)
        fail('corrupt_store', 'stored commit artifact is missing commit metadata');
    return record;
}
function parseArtifactsData(text) {
    let raw;
    try {
        raw = JSON.parse(text);
    }
    catch {
        fail('corrupt_store', 'artifact registry is not valid JSON');
    }
    if (!isPlainRecord(raw))
        fail('corrupt_store', 'artifact registry root must be an object');
    if (raw.version !== SHARED_WORKSPACE_SCHEMA_VERSION)
        fail('corrupt_store', 'artifact registry has an unsupported schema version');
    if (!isNonNegativeInteger(raw.revision) || !isFiniteNonNegative(raw.updatedAt))
        fail('corrupt_store', 'artifact registry header is invalid');
    if (!Array.isArray(raw.artifacts))
        fail('corrupt_store', 'artifact registry list is invalid');
    if (raw.artifacts.length > SHARED_LIMITS.maxArtifactsPerTeam)
        fail('corrupt_store', 'artifact registry exceeds item limits');
    const artifacts = raw.artifacts.map((item) => parseStoredArtifact(item));
    const ids = new Set();
    for (const artifact of artifacts) {
        if (ids.has(artifact.id))
            fail('corrupt_store', 'artifact registry contains a duplicate artifact id');
        ids.add(artifact.id);
    }
    return { version: SHARED_WORKSPACE_SCHEMA_VERSION, revision: raw.revision, updatedAt: raw.updatedAt, artifacts };
}
async function loadWorkspaceData(ctx) {
    if (!ctx.workspaceExists)
        return emptyWorkspaceData();
    const text = await readBoundedText(ctx, SHARED_WORKSPACE_FILE, SHARED_LIMITS.maxWorkspaceJsonBytes);
    if (text === undefined)
        return emptyWorkspaceData();
    return parseWorkspaceData(text);
}
async function loadArtifactsData(ctx) {
    if (!ctx.workspaceExists)
        return emptyArtifactsData();
    const text = await readBoundedText(ctx, SHARED_ARTIFACTS_FILE, SHARED_LIMITS.maxArtifactsJsonBytes);
    if (text === undefined)
        return emptyArtifactsData();
    return parseArtifactsData(text);
}
async function writeWorkspaceData(ctx, data) {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text, 'utf8') > SHARED_LIMITS.maxWorkspaceJsonBytes) {
        fail('storage_limit', 'shared workspace index exceeds the ' + SHARED_LIMITS.maxWorkspaceJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxWorkspaceJsonBytes });
    }
    try {
        await atomicWriteText(join(ctx.workspaceDir, SHARED_WORKSPACE_FILE), text);
    }
    catch (error) {
        fail('io_error', 'cannot write shared workspace store: ' + errorMessage(error));
    }
}
async function writeArtifactsData(ctx, data) {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text, 'utf8') > SHARED_LIMITS.maxArtifactsJsonBytes) {
        fail('storage_limit', 'artifact registry exceeds the ' + SHARED_LIMITS.maxArtifactsJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxArtifactsJsonBytes });
    }
    try {
        await atomicWriteText(join(ctx.workspaceDir, SHARED_ARTIFACTS_FILE), text);
    }
    catch (error) {
        fail('io_error', 'cannot write artifact registry: ' + errorMessage(error));
    }
}
const TEMP_BLOB_PATTERN = /^[a-f0-9]{64}\.\d+\.[0-9a-f]+\.tmp$/;
async function measureUsage(ctx) {
    const usage = { workspaceJsonBytes: 0, artifactsJsonBytes: 0, blobBytes: 0, totalBytes: 0, blobs: new Map() };
    if (!ctx.workspaceExists)
        return usage;
    const wsFile = await inspectRegularFile(ctx.workspaceDir, SHARED_WORKSPACE_FILE);
    if (wsFile !== undefined)
        usage.workspaceJsonBytes = wsFile.size;
    const arFile = await inspectRegularFile(ctx.workspaceDir, SHARED_ARTIFACTS_FILE);
    if (arFile !== undefined)
        usage.artifactsJsonBytes = arFile.size;
    let blobDirStat;
    try {
        blobDirStat = await lstat(ctx.blobsDir);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT', 'ENOTDIR')) {
            usage.totalBytes = usage.workspaceJsonBytes + usage.artifactsJsonBytes;
            return usage;
        }
        fail('io_error', 'cannot inspect blob store: ' + errorMessage(error));
    }
    if (blobDirStat.isSymbolicLink())
        fail('unsafe_path', 'artifact blob directory must not be a symbolic link');
    if (!blobDirStat.isDirectory())
        fail('corrupt_store', 'artifact blob path is not a directory');
    let blobDirReal = '';
    try {
        blobDirReal = await realpath(ctx.blobsDir);
    }
    catch (error) {
        fail('io_error', 'cannot resolve blob store: ' + errorMessage(error));
    }
    if (!isContainedOrEqual(ctx.workspaceDir, blobDirReal))
        fail('unsafe_path', 'artifact blob directory escapes the shared workspace');
    let entries;
    try {
        entries = await readdir(ctx.blobsDir, { withFileTypes: true });
    }
    catch (error) {
        fail('io_error', 'cannot list blob store: ' + errorMessage(error));
    }
    for (const entry of entries) {
        const name = entry.name;
        if (entry.isSymbolicLink())
            fail('unsafe_path', 'blob store contains a symbolic link');
        if (TEMP_BLOB_PATTERN.test(name)) {
            if (!entry.isFile())
                fail('corrupt_store', 'blob store contains an unexpected entry');
            try {
                const st = await lstat(join(ctx.blobsDir, name));
                usage.blobBytes += st.size;
            }
            catch (error) {
                fail('io_error', 'cannot inspect blob store entry');
            }
            continue;
        }
        if (!SHARED_SHA256_PATTERN.test(name) || !entry.isFile())
            fail('corrupt_store', 'blob store contains an unexpected entry');
        let st;
        try {
            st = await lstat(join(ctx.blobsDir, name));
        }
        catch (error) {
            fail('io_error', 'cannot inspect blob store entry');
        }
        if (!st.isFile() || st.isSymbolicLink())
            fail('corrupt_store', 'blob store entry is not a regular file');
        usage.blobs.set(name, st.size);
        usage.blobBytes += st.size;
    }
    usage.totalBytes = usage.workspaceJsonBytes + usage.artifactsJsonBytes + usage.blobBytes;
    return usage;
}
async function assertStorageBudget(ctx, projected) {
    const usage = await measureUsage(ctx);
    const workspaceBytes = projected.workspaceJsonBytes ?? usage.workspaceJsonBytes;
    const artifactsBytes = projected.artifactsJsonBytes ?? usage.artifactsJsonBytes;
    let blobTotal = usage.blobBytes;
    if (projected.blobDigest !== undefined && projected.blobBytes !== undefined && !usage.blobs.has(projected.blobDigest)) {
        blobTotal += projected.blobBytes;
    }
    const total = workspaceBytes + artifactsBytes + blobTotal;
    if (total > SHARED_LIMITS.maxWorkspaceTotalBytes) {
        fail('storage_limit', 'shared workspace storage limit of ' + SHARED_LIMITS.maxWorkspaceTotalBytes + ' bytes would be exceeded', {
            limitBytes: SHARED_LIMITS.maxWorkspaceTotalBytes,
            projectedBytes: total,
        });
    }
}
async function ensureBlobDir(ctx) {
    try {
        await mkdir(ctx.blobsDir);
    }
    catch (error) {
        if (!isErrno(error, 'EEXIST')) {
            if (isErrno(error, 'ENOENT', 'ENOTDIR'))
                fail('io_error', 'shared workspace directory disappeared');
            fail('io_error', 'cannot create blob directory: ' + errorMessage(error));
        }
    }
    let st;
    try {
        st = await lstat(ctx.blobsDir);
    }
    catch (error) {
        fail('io_error', 'cannot inspect blob directory');
    }
    if (st.isSymbolicLink())
        fail('unsafe_path', 'artifact blob directory must not be a symbolic link');
    if (!st.isDirectory())
        fail('corrupt_store', 'artifact blob path is not a directory');
    let real = '';
    try {
        real = await realpath(ctx.blobsDir);
    }
    catch (error) {
        fail('io_error', 'cannot resolve blob directory');
    }
    if (!isContainedOrEqual(ctx.workspaceDir, real))
        fail('unsafe_path', 'artifact blob directory escapes the shared workspace');
}
async function verifyExistingBlob(blobPath, sha256, expectedBytes) {
    let st;
    try {
        st = await lstat(blobPath);
    }
    catch (error) {
        return false;
    }
    if (st.isSymbolicLink())
        fail('unsafe_path', 'artifact blob must not be a symbolic link');
    if (!st.isFile())
        fail('corrupt_store', 'artifact blob is not a regular file');
    if (st.size !== expectedBytes)
        fail('corrupt_store', 'stored artifact content does not match its recorded size');
    let bytes;
    try {
        bytes = await readFile(blobPath);
    }
    catch (error) {
        fail('io_error', 'cannot read stored artifact content: ' + errorMessage(error));
    }
    if (sha256Hex(bytes) !== sha256)
        fail('corrupt_store', 'stored artifact content does not match its recorded digest');
    return true;
}
async function storeBlob(ctx, sha256, bytes) {
    await ensureBlobDir(ctx);
    const blobPath = join(ctx.blobsDir, sha256);
    const existing = await verifyExistingBlob(blobPath, sha256, bytes.length);
    if (existing)
        return;
    const tempPath = join(ctx.blobsDir, sha256 + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp');
    let wrote = false;
    try {
        await writeFile(tempPath, bytes, { flag: 'wx', mode: 0o600 });
        wrote = true;
        const handle = await open(tempPath, 'r+');
        try {
            await handle.sync();
        }
        finally {
            await handle.close();
        }
        try {
            await rename(tempPath, blobPath);
        }
        catch (error) {
            // Another process may have installed the same content-addressed blob first.
            const verified = await verifyExistingBlob(blobPath, sha256, bytes.length);
            if (!verified)
                throw error;
            try {
                await unlink(tempPath);
            }
            catch {
                // Ignore cleanup failure after a successful verified install.
            }
        }
    }
    catch (error) {
        if (error instanceof SharedWorkspaceError)
            throw error;
        if (wrote) {
            try {
                await unlink(tempPath);
            }
            catch {
                // Best-effort cleanup of the temp file.
            }
        }
        fail('io_error', 'cannot store artifact content: ' + errorMessage(error));
    }
}
async function readBlob(ctx, sha256, expectedSize) {
    if (!SHARED_SHA256_PATTERN.test(sha256))
        fail('corrupt_store', 'artifact record carries an invalid digest');
    if (!ctx.workspaceExists)
        fail('corrupt_store', 'artifact content is missing');
    const blobPath = join(ctx.blobsDir, sha256);
    let st;
    try {
        st = await lstat(blobPath);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT', 'ENOTDIR'))
            fail('corrupt_store', 'artifact content is missing from the blob store');
        fail('io_error', 'cannot inspect artifact content: ' + errorMessage(error));
    }
    if (st.isSymbolicLink())
        fail('unsafe_path', 'artifact blob must not be a symbolic link');
    if (!st.isFile())
        fail('corrupt_store', 'artifact blob is not a regular file');
    let real = '';
    try {
        real = await realpath(blobPath);
    }
    catch (error) {
        fail('io_error', 'cannot resolve artifact content');
    }
    if (!isContainedOrEqual(ctx.workspaceDir, real))
        fail('unsafe_path', 'artifact blob escapes the shared workspace');
    if (st.size !== expectedSize)
        fail('corrupt_store', 'stored artifact content does not match its recorded size');
    let bytes;
    try {
        bytes = await readFile(blobPath);
    }
    catch (error) {
        fail('io_error', 'cannot read artifact content: ' + errorMessage(error));
    }
    if (bytes.length !== expectedSize || sha256Hex(bytes) !== sha256)
        fail('corrupt_store', 'stored artifact content does not match its recorded digest');
    return bytes;
}
function expectPatternId(value, pattern, field, label) {
    if (typeof value !== 'string' || !pattern.test(value))
        fail('invalid_request', field + ' must be a valid ' + label + ' id', { field });
    return value;
}
function expectExpectedRevision(value) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > Number.MAX_SAFE_INTEGER) {
        fail('invalid_request', 'expectedRevision must be a positive integer', { field: 'expectedRevision' });
    }
    return value;
}
function newHexId(prefix, existing) {
    for (let i = 0; i < 32; i += 1) {
        const id = prefix + randomBytes(6).toString('hex');
        if (!existing.has(id))
            return id;
    }
    fail('io_error', 'could not allocate a unique id');
}
function presentNote(note) {
    const titleR = redactWorkspaceText(note.title);
    const bodyR = redactWorkspaceText(note.body);
    const history = note.history.map((entry) => ({
        revision: entry.revision,
        title: redactTo(entry.title),
        body: redactTo(entry.body),
        tags: cloneTags(entry.tags),
        editedAt: entry.editedAt,
        editedBy: redactTo(entry.editedBy),
    }));
    const view = {
        id: note.id,
        title: titleR.text,
        body: bodyR.text,
        tags: cloneTags(note.tags),
        author: redactTo(note.author),
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
        revision: note.revision,
        history,
        redacted: note.redacted || titleR.redacted || bodyR.redacted,
        redactions: note.redactions + titleR.redactions + bodyR.redactions,
    };
    if (note.taskId !== undefined)
        view.taskId = note.taskId;
    if (note.lastEditedBy !== undefined)
        view.lastEditedBy = redactTo(note.lastEditedBy);
    return view;
}
function presentDecision(decision) {
    const titleR = redactWorkspaceText(decision.title);
    const bodyR = redactWorkspaceText(decision.body);
    const view = {
        id: decision.id,
        title: titleR.text,
        body: bodyR.text,
        status: decision.status,
        author: redactTo(decision.author),
        createdAt: decision.createdAt,
        updatedAt: decision.updatedAt,
        revision: decision.revision,
        redacted: decision.redacted || titleR.redacted || bodyR.redacted,
        redactions: decision.redactions + titleR.redactions + bodyR.redactions,
    };
    if (decision.taskId !== undefined)
        view.taskId = decision.taskId;
    if (decision.decidedBy !== undefined)
        view.decidedBy = redactTo(decision.decidedBy);
    if (decision.lastEditedBy !== undefined)
        view.lastEditedBy = redactTo(decision.lastEditedBy);
    if (decision.supersedes !== undefined)
        view.supersedes = decision.supersedes;
    if (decision.supersededBy !== undefined)
        view.supersededBy = decision.supersededBy;
    return view;
}
export async function addNote(stateRoot, teamId, input, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'write', async (ctx) => {
        if (!isPlainRecord(input))
            fail('invalid_request', 'note input must be an object');
        const author = validateAuthorLabel(input.author, options, 'author');
        const titleRaw = expectString(input.title, 'title', SHARED_LIMITS.maxNoteTitleChars, { singleLine: true });
        const bodyRaw = expectString(input.body, 'body', SHARED_LIMITS.maxNoteBodyChars, { singleLine: false });
        const tags = validateTags(input.tags);
        const taskId = validateOptionalTaskLink(input.taskId, ctx.team, 'taskId');
        const titleR = redactWorkspaceText(titleRaw);
        const bodyR = redactWorkspaceText(bodyRaw);
        if (codePointLength(titleR.text) > SHARED_LIMITS.maxNoteTitleChars)
            fail('limit_exceeded', 'title exceeds the ' + SHARED_LIMITS.maxNoteTitleChars + ' character limit after redaction', { field: 'title' });
        if (codePointLength(bodyR.text) > SHARED_LIMITS.maxNoteBodyChars)
            fail('limit_exceeded', 'body exceeds the ' + SHARED_LIMITS.maxNoteBodyChars + ' character limit after redaction', { field: 'body' });
        const at = nowOf(options);
        const data = await loadWorkspaceData(ctx);
        if (data.notes.length >= SHARED_LIMITS.maxNotesPerTeam) {
            fail('limit_exceeded', 'team already holds the maximum of ' + SHARED_LIMITS.maxNotesPerTeam + ' notes', { field: 'notes', limit: SHARED_LIMITS.maxNotesPerTeam });
        }
        const id = newHexId('n_', new Set(data.notes.map((item) => item.id)));
        const note = {
            id,
            title: titleR.text,
            body: bodyR.text,
            tags,
            author,
            createdAt: at,
            updatedAt: at,
            revision: 1,
            history: [],
            redacted: titleR.redacted || bodyR.redacted,
            redactions: titleR.redactions + bodyR.redactions,
        };
        if (taskId !== undefined)
            note.taskId = taskId;
        data.notes.push(note);
        data.revision += 1;
        data.updatedAt = at;
        const projectedBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
        if (projectedBytes > SHARED_LIMITS.maxWorkspaceJsonBytes) {
            fail('storage_limit', 'shared workspace index would exceed the ' + SHARED_LIMITS.maxWorkspaceJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxWorkspaceJsonBytes });
        }
        await ensureWorkspaceDir(ctx);
        await assertStorageBudget(ctx, { workspaceJsonBytes: projectedBytes });
        await writeWorkspaceData(ctx, data);
        return { teamId: ctx.teamId, lifecycleState: 'live', readOnly: false, workspaceRevision: data.revision, note: presentNote(note) };
    });
}
export async function editNote(stateRoot, teamId, noteId, input, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'write', async (ctx) => {
        if (!isPlainRecord(input))
            fail('invalid_request', 'note edit input must be an object');
        const id = expectPatternId(noteId, SHARED_NOTE_ID_PATTERN, 'noteId', 'note');
        const expectedRevision = expectExpectedRevision(input.expectedRevision);
        if (input.title === undefined && input.body === undefined && input.tags === undefined && input.taskId === undefined) {
            fail('invalid_request', 'at least one editable field (title, body, tags, taskId) is required', { field: 'changes' });
        }
        const editor = validateAuthorLabel(input.author, options, 'author');
        const data = await loadWorkspaceData(ctx);
        const note = data.notes.find((item) => item.id === id);
        if (note === undefined)
            fail('not_found', 'note ' + id + ' does not exist in team ' + ctx.teamId, { noteId: id });
        if (note.revision !== expectedRevision) {
            fail('revision_conflict', 'note ' + id + ' is at revision ' + note.revision + ', not ' + expectedRevision, { noteId: id, expectedRevision, currentRevision: note.revision });
        }
        let title = note.title;
        let body = note.body;
        let tags = cloneTags(note.tags);
        let taskId = note.taskId;
        let anyRedaction = false;
        let addedRedactions = 0;
        if (input.title !== undefined) {
            const raw = expectString(input.title, 'title', SHARED_LIMITS.maxNoteTitleChars, { singleLine: true });
            const r = redactWorkspaceText(raw);
            if (codePointLength(r.text) > SHARED_LIMITS.maxNoteTitleChars)
                fail('limit_exceeded', 'title exceeds the ' + SHARED_LIMITS.maxNoteTitleChars + ' character limit after redaction', { field: 'title' });
            title = r.text;
            if (r.redacted)
                anyRedaction = true;
            addedRedactions += r.redactions;
        }
        if (input.body !== undefined) {
            const raw = expectString(input.body, 'body', SHARED_LIMITS.maxNoteBodyChars, { singleLine: false });
            const r = redactWorkspaceText(raw);
            if (codePointLength(r.text) > SHARED_LIMITS.maxNoteBodyChars)
                fail('limit_exceeded', 'body exceeds the ' + SHARED_LIMITS.maxNoteBodyChars + ' character limit after redaction', { field: 'body' });
            body = r.text;
            if (r.redacted)
                anyRedaction = true;
            addedRedactions += r.redactions;
        }
        if (input.tags !== undefined)
            tags = validateTags(input.tags);
        if (input.taskId !== undefined) {
            if (input.taskId === null)
                taskId = undefined;
            else
                taskId = validateTaskLink(input.taskId, ctx.team, 'taskId');
        }
        const at = nowOf(options);
        note.history.push({
            revision: note.revision,
            title: note.title,
            body: note.body,
            tags: cloneTags(note.tags),
            editedAt: note.updatedAt,
            editedBy: note.lastEditedBy ?? note.author,
        });
        if (note.history.length > SHARED_LIMITS.maxNoteHistory)
            note.history.splice(0, note.history.length - SHARED_LIMITS.maxNoteHistory);
        note.title = title;
        note.body = body;
        note.tags = tags;
        if (taskId !== undefined)
            note.taskId = taskId;
        else
            delete note.taskId;
        note.revision += 1;
        note.updatedAt = at;
        note.lastEditedBy = editor;
        note.redacted = note.redacted || anyRedaction;
        note.redactions += addedRedactions;
        data.revision += 1;
        data.updatedAt = at;
        const projectedBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
        if (projectedBytes > SHARED_LIMITS.maxWorkspaceJsonBytes) {
            fail('storage_limit', 'shared workspace index would exceed the ' + SHARED_LIMITS.maxWorkspaceJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxWorkspaceJsonBytes });
        }
        await ensureWorkspaceDir(ctx);
        await assertStorageBudget(ctx, { workspaceJsonBytes: projectedBytes });
        await writeWorkspaceData(ctx, data);
        return { teamId: ctx.teamId, lifecycleState: 'live', readOnly: false, workspaceRevision: data.revision, note: presentNote(note) };
    });
}
function expectDecisionStatus(value, field = 'status') {
    if (!isDecisionStatus(value))
        fail('invalid_request', field + ' must be one of ' + SHARED_DECISION_STATUSES.join(', '), { field });
    return value;
}
function decidedByFor(status, actor) {
    return status === 'accepted' || status === 'rejected' ? actor : undefined;
}
export async function addDecision(stateRoot, teamId, input, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'write', async (ctx) => {
        if (!isPlainRecord(input))
            fail('invalid_request', 'decision input must be an object');
        const author = validateAuthorLabel(input.author, options, 'author');
        const titleRaw = expectString(input.title, 'title', SHARED_LIMITS.maxDecisionTitleChars, { singleLine: true });
        const bodyRaw = expectString(input.body, 'body', SHARED_LIMITS.maxDecisionBodyChars, { singleLine: false });
        const status = input.status === undefined ? 'proposed' : expectDecisionStatus(input.status);
        const taskId = validateOptionalTaskLink(input.taskId, ctx.team, 'taskId');
        let supersedes;
        if (input.supersedes !== undefined)
            supersedes = expectPatternId(input.supersedes, SHARED_DECISION_ID_PATTERN, 'supersedes', 'decision');
        const titleR = redactWorkspaceText(titleRaw);
        const bodyR = redactWorkspaceText(bodyRaw);
        if (codePointLength(titleR.text) > SHARED_LIMITS.maxDecisionTitleChars)
            fail('limit_exceeded', 'title exceeds the ' + SHARED_LIMITS.maxDecisionTitleChars + ' character limit after redaction', { field: 'title' });
        if (codePointLength(bodyR.text) > SHARED_LIMITS.maxDecisionBodyChars)
            fail('limit_exceeded', 'body exceeds the ' + SHARED_LIMITS.maxDecisionBodyChars + ' character limit after redaction', { field: 'body' });
        const at = nowOf(options);
        const data = await loadWorkspaceData(ctx);
        if (data.decisions.length >= SHARED_LIMITS.maxDecisionsPerTeam) {
            fail('limit_exceeded', 'team already holds the maximum of ' + SHARED_LIMITS.maxDecisionsPerTeam + ' decisions', { field: 'decisions', limit: SHARED_LIMITS.maxDecisionsPerTeam });
        }
        let target;
        if (supersedes !== undefined) {
            target = data.decisions.find((item) => item.id === supersedes);
            if (target === undefined)
                fail('invalid_request', 'supersedes references unknown decision ' + supersedes, { field: 'supersedes' });
            if (target.supersededBy !== undefined)
                fail('invalid_request', 'decision ' + supersedes + ' is already superseded by ' + target.supersededBy, { field: 'supersedes' });
        }
        const id = newHexId('d_', new Set(data.decisions.map((item) => item.id)));
        const decision = {
            id,
            title: titleR.text,
            body: bodyR.text,
            status,
            author,
            createdAt: at,
            updatedAt: at,
            revision: 1,
            redacted: titleR.redacted || bodyR.redacted,
            redactions: titleR.redactions + bodyR.redactions,
        };
        if (taskId !== undefined)
            decision.taskId = taskId;
        if (supersedes !== undefined)
            decision.supersedes = supersedes;
        const decidedBy = decidedByFor(status, author);
        if (decidedBy !== undefined)
            decision.decidedBy = decidedBy;
        data.decisions.push(decision);
        if (status === 'accepted' && target !== undefined) {
            target.status = 'superseded';
            target.supersededBy = id;
            target.revision += 1;
            target.updatedAt = at;
        }
        data.revision += 1;
        data.updatedAt = at;
        const projectedBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
        if (projectedBytes > SHARED_LIMITS.maxWorkspaceJsonBytes) {
            fail('storage_limit', 'shared workspace index would exceed the ' + SHARED_LIMITS.maxWorkspaceJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxWorkspaceJsonBytes });
        }
        await ensureWorkspaceDir(ctx);
        await assertStorageBudget(ctx, { workspaceJsonBytes: projectedBytes });
        await writeWorkspaceData(ctx, data);
        return { teamId: ctx.teamId, lifecycleState: 'live', readOnly: false, workspaceRevision: data.revision, decision: presentDecision(decision) };
    });
}
export async function editDecision(stateRoot, teamId, decisionId, input, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'write', async (ctx) => {
        if (!isPlainRecord(input))
            fail('invalid_request', 'decision edit input must be an object');
        const id = expectPatternId(decisionId, SHARED_DECISION_ID_PATTERN, 'decisionId', 'decision');
        const expectedRevision = expectExpectedRevision(input.expectedRevision);
        if (input.title === undefined && input.body === undefined && input.status === undefined && input.taskId === undefined) {
            fail('invalid_request', 'at least one editable field (title, body, status, taskId) is required', { field: 'changes' });
        }
        const editor = validateAuthorLabel(input.author, options, 'author');
        const data = await loadWorkspaceData(ctx);
        const decision = data.decisions.find((item) => item.id === id);
        if (decision === undefined)
            fail('not_found', 'decision ' + id + ' does not exist in team ' + ctx.teamId, { decisionId: id });
        if (decision.status === 'superseded')
            fail('invalid_request', 'decision ' + id + ' is superseded and cannot be edited', { decisionId: id });
        if (decision.revision !== expectedRevision) {
            fail('revision_conflict', 'decision ' + id + ' is at revision ' + decision.revision + ', not ' + expectedRevision, { decisionId: id, expectedRevision, currentRevision: decision.revision });
        }
        let title = decision.title;
        let body = decision.body;
        let status = decision.status;
        let taskId = decision.taskId;
        let anyRedaction = false;
        let addedRedactions = 0;
        if (input.title !== undefined) {
            const raw = expectString(input.title, 'title', SHARED_LIMITS.maxDecisionTitleChars, { singleLine: true });
            const r = redactWorkspaceText(raw);
            if (codePointLength(r.text) > SHARED_LIMITS.maxDecisionTitleChars)
                fail('limit_exceeded', 'title exceeds the ' + SHARED_LIMITS.maxDecisionTitleChars + ' character limit after redaction', { field: 'title' });
            title = r.text;
            if (r.redacted)
                anyRedaction = true;
            addedRedactions += r.redactions;
        }
        if (input.body !== undefined) {
            const raw = expectString(input.body, 'body', SHARED_LIMITS.maxDecisionBodyChars, { singleLine: false });
            const r = redactWorkspaceText(raw);
            if (codePointLength(r.text) > SHARED_LIMITS.maxDecisionBodyChars)
                fail('limit_exceeded', 'body exceeds the ' + SHARED_LIMITS.maxDecisionBodyChars + ' character limit after redaction', { field: 'body' });
            body = r.text;
            if (r.redacted)
                anyRedaction = true;
            addedRedactions += r.redactions;
        }
        if (input.status !== undefined) {
            const nextStatus = expectDecisionStatus(input.status);
            if (nextStatus === 'superseded')
                fail('invalid_request', 'status "superseded" is set only when an accepted decision supersedes another decision', { field: 'status' });
            status = nextStatus;
        }
        if (input.taskId !== undefined) {
            if (input.taskId === null)
                taskId = undefined;
            else
                taskId = validateTaskLink(input.taskId, ctx.team, 'taskId');
        }
        const at = nowOf(options);
        decision.title = title;
        decision.body = body;
        decision.status = status;
        if (taskId !== undefined)
            decision.taskId = taskId;
        else
            delete decision.taskId;
        const decidedBy = decidedByFor(status, editor);
        if (decidedBy !== undefined)
            decision.decidedBy = decidedBy;
        else
            delete decision.decidedBy;
        decision.revision += 1;
        decision.updatedAt = at;
        decision.lastEditedBy = editor;
        decision.redacted = decision.redacted || anyRedaction;
        decision.redactions += addedRedactions;
        data.revision += 1;
        data.updatedAt = at;
        const projectedBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
        if (projectedBytes > SHARED_LIMITS.maxWorkspaceJsonBytes) {
            fail('storage_limit', 'shared workspace index would exceed the ' + SHARED_LIMITS.maxWorkspaceJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxWorkspaceJsonBytes });
        }
        await ensureWorkspaceDir(ctx);
        await assertStorageBudget(ctx, { workspaceJsonBytes: projectedBytes });
        await writeWorkspaceData(ctx, data);
        return { teamId: ctx.teamId, lifecycleState: 'live', readOnly: false, workspaceRevision: data.revision, decision: presentDecision(decision) };
    });
}
const SEARCH_TAG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._:-]*$/u;
function normalizeSearchLimit(value, fallback, max, field) {
    if (value === undefined)
        return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max)
        fail('invalid_request', field + ' must be an integer between 1 and ' + max, { field });
    return value;
}
function normalizeSearchOffset(value) {
    if (value === undefined)
        return 0;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100_000)
        fail('invalid_request', 'offset must be an integer between 0 and 100000', { field: 'offset' });
    return value;
}
function countOccurrences(haystack, needle) {
    if (needle === '')
        return 0;
    let count = 0;
    let index = haystack.indexOf(needle);
    while (index !== -1) {
        count += 1;
        index = haystack.indexOf(needle, index + needle.length);
    }
    return count;
}
function makeSnippet(body, tokens) {
    const chars = Array.from(body);
    if (chars.length === 0)
        return '';
    const max = SHARED_LIMITS.maxSnippetChars;
    if (chars.length <= max)
        return body;
    const lower = body.toLowerCase();
    let index = -1;
    for (const token of tokens) {
        const found = lower.indexOf(token);
        if (found !== -1) {
            index = found;
            break;
        }
    }
    const total = chars.length;
    if (index === -1)
        return chars.slice(0, max).join('') + '…';
    const charIndex = Array.from(body.slice(0, index)).length;
    let start = Math.max(0, charIndex - 40);
    let end = Math.min(total, start + max);
    if (end === total)
        start = Math.max(0, end - max);
    return (start > 0 ? '…' : '') + chars.slice(start, end).join('') + (end < total ? '…' : '');
}
export async function searchWorkspace(stateRoot, teamId, query = {}, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        if (!isPlainRecord(query))
            fail('invalid_request', 'search query must be an object');
        let type = 'all';
        if (query.type !== undefined) {
            if (query.type !== 'all' && query.type !== 'note' && query.type !== 'decision')
                fail('invalid_request', 'type must be one of all, note, decision', { field: 'type' });
            type = query.type;
        }
        let q;
        let tokens = [];
        if (query.q !== undefined) {
            const raw = expectString(query.q, 'q', SHARED_LIMITS.maxSearchQueryChars, { singleLine: true });
            tokens = raw.toLowerCase().split(/\s+/u).filter((token) => token.length > 0);
            if (tokens.length > SHARED_LIMITS.maxSearchTokens)
                fail('limit_exceeded', 'q must contain at most ' + SHARED_LIMITS.maxSearchTokens + ' search terms', { field: 'q', maxTokens: SHARED_LIMITS.maxSearchTokens });
            if (tokens.length > 0)
                q = raw;
        }
        let tag;
        if (query.tag !== undefined) {
            const raw = typeof query.tag === 'string' ? query.tag.trim().toLowerCase() : '';
            if (raw === '' || codePointLength(raw) > SHARED_LIMITS.maxTagChars || !SEARCH_TAG_PATTERN.test(raw))
                fail('invalid_request', 'tag filter is not a valid tag', { field: 'tag' });
            tag = raw;
        }
        let taskId;
        if (query.taskId !== undefined) {
            taskId = expectString(query.taskId, 'taskId', 64, { singleLine: true });
        }
        let author;
        if (query.author !== undefined) {
            author = expectString(query.author, 'author', SHARED_LIMITS.maxAuthorChars, { singleLine: true }).toLowerCase();
        }
        let status;
        if (query.status !== undefined)
            status = expectDecisionStatus(query.status);
        const limit = normalizeSearchLimit(query.limit, 20, 100, 'limit');
        const offset = normalizeSearchOffset(query.offset);
        const data = await loadWorkspaceData(ctx);
        const scored = [];
        let noteCount = 0;
        let decisionCount = 0;
        const includeNotes = type === 'all' || type === 'note';
        const includeDecisions = type === 'all' || type === 'decision';
        if (includeNotes && status === undefined) {
            for (const note of data.notes) {
                if (tag !== undefined && !note.tags.includes(tag))
                    continue;
                if (taskId !== undefined && note.taskId !== taskId)
                    continue;
                if (author !== undefined && note.author.toLowerCase() !== author)
                    continue;
                const view = presentNote(note);
                const lowerTitle = view.title.toLowerCase();
                const lowerBody = view.body.toLowerCase();
                const lowerTags = view.tags.map((item) => item.toLowerCase());
                let score = 0;
                let matchedAll = true;
                for (const token of tokens) {
                    const titleHits = countOccurrences(lowerTitle, token);
                    let tagHits = 0;
                    for (const item of lowerTags)
                        tagHits += countOccurrences(item, token);
                    const bodyHits = countOccurrences(lowerBody, token);
                    if (titleHits + tagHits + bodyHits === 0) {
                        matchedAll = false;
                        break;
                    }
                    score += titleHits * 3 + tagHits * 2 + bodyHits;
                }
                if (!matchedAll)
                    continue;
                noteCount += 1;
                const item = {
                    type: 'note',
                    id: view.id,
                    title: view.title,
                    body: view.body,
                    snippet: makeSnippet(view.body, tokens),
                    revision: view.revision,
                    author: view.author,
                    tags: view.tags,
                    createdAt: view.createdAt,
                    updatedAt: view.updatedAt,
                    redacted: view.redacted,
                };
                if (view.taskId !== undefined)
                    item.taskId = view.taskId;
                scored.push({ score, item });
            }
        }
        if (includeDecisions) {
            for (const decision of data.decisions) {
                if (tag !== undefined)
                    continue;
                if (status !== undefined && decision.status !== status)
                    continue;
                if (taskId !== undefined && decision.taskId !== taskId)
                    continue;
                if (author !== undefined && decision.author.toLowerCase() !== author)
                    continue;
                const view = presentDecision(decision);
                const lowerTitle = view.title.toLowerCase();
                const lowerBody = view.body.toLowerCase();
                let score = 0;
                let matchedAll = true;
                for (const token of tokens) {
                    const titleHits = countOccurrences(lowerTitle, token);
                    const bodyHits = countOccurrences(lowerBody, token);
                    if (titleHits + bodyHits === 0) {
                        matchedAll = false;
                        break;
                    }
                    score += titleHits * 3 + bodyHits;
                }
                if (!matchedAll)
                    continue;
                decisionCount += 1;
                const item = {
                    type: 'decision',
                    id: view.id,
                    title: view.title,
                    body: view.body,
                    snippet: makeSnippet(view.body, tokens),
                    revision: view.revision,
                    author: view.author,
                    status: view.status,
                    createdAt: view.createdAt,
                    updatedAt: view.updatedAt,
                    redacted: view.redacted,
                };
                if (view.taskId !== undefined)
                    item.taskId = view.taskId;
                if (view.decidedBy !== undefined)
                    item.decidedBy = view.decidedBy;
                if (view.supersedes !== undefined)
                    item.supersedes = view.supersedes;
                if (view.supersededBy !== undefined)
                    item.supersededBy = view.supersededBy;
                scored.push({ score, item });
            }
        }
        scored.sort((a, b) => {
            if (b.score !== a.score)
                return b.score - a.score;
            if (b.item.updatedAt !== a.item.updatedAt)
                return b.item.updatedAt - a.item.updatedAt;
            if (b.item.createdAt !== a.item.createdAt)
                return b.item.createdAt - a.item.createdAt;
            return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
        });
        const total = scored.length;
        const items = scored.slice(offset, offset + limit).map((entry) => entry.item);
        const normalized = { type };
        if (q !== undefined)
            normalized.q = q;
        if (tag !== undefined)
            normalized.tag = tag;
        if (taskId !== undefined)
            normalized.taskId = taskId;
        if (author !== undefined)
            normalized.author = author;
        if (status !== undefined)
            normalized.status = status;
        return {
            schema: 'agent-teams-workspace-search',
            version: 1,
            teamId: ctx.teamId,
            lifecycleState: ctx.lifecycleState,
            readOnly: ctx.readOnly,
            query: normalized,
            total,
            limit,
            offset,
            counts: { notes: noteCount, decisions: decisionCount },
            items,
        };
    });
}
export async function getSharedWorkspaceStats(stateRoot, teamId, options = {}) {
    void options;
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const workspace = await loadWorkspaceData(ctx);
        const artifacts = await loadArtifactsData(ctx);
        const usage = await measureUsage(ctx);
        return {
            schema: 'agent-teams-workspace-stats',
            version: 1,
            teamId: ctx.teamId,
            lifecycleState: ctx.lifecycleState,
            readOnly: ctx.readOnly,
            workspaceAvailable: ctx.workspaceExists,
            workspaceRevision: workspace.revision,
            artifactsRevision: artifacts.revision,
            counts: { notes: workspace.notes.length, decisions: workspace.decisions.length, artifacts: artifacts.artifacts.length },
            bytes: {
                workspaceJson: usage.workspaceJsonBytes,
                artifactsJson: usage.artifactsJsonBytes,
                blobs: usage.blobBytes,
                total: usage.totalBytes,
            },
            limits: {
                maxNotesPerTeam: SHARED_LIMITS.maxNotesPerTeam,
                maxDecisionsPerTeam: SHARED_LIMITS.maxDecisionsPerTeam,
                maxArtifactsPerTeam: SHARED_LIMITS.maxArtifactsPerTeam,
                maxWorkspaceJsonBytes: SHARED_LIMITS.maxWorkspaceJsonBytes,
                maxArtifactsJsonBytes: SHARED_LIMITS.maxArtifactsJsonBytes,
                maxWorkspaceTotalBytes: SHARED_LIMITS.maxWorkspaceTotalBytes,
                maxArtifactTextBytes: SHARED_LIMITS.maxArtifactTextBytes,
                maxArtifactBinaryBytes: SHARED_LIMITS.maxArtifactBinaryBytes,
            },
        };
    });
}
const ARTIFACT_DOWNLOAD_CSP = "default-src 'none'; sandbox";
function downloadMetaOf(record) {
    return {
        fileName: record.fileName,
        mediaType: record.mediaType,
        size: record.size,
        sha256: record.sha256,
        disposition: 'attachment',
        nosniff: true,
        contentSecurityPolicy: ARTIFACT_DOWNLOAD_CSP,
    };
}
function summaryOf(record) {
    const titleR = redactWorkspaceText(record.title);
    const descR = record.description !== undefined ? redactWorkspaceText(record.description) : undefined;
    const summary = {
        id: record.id,
        kind: record.kind,
        title: titleR.text,
        mediaType: record.mediaType,
        size: record.size,
        sha256: record.sha256,
        fileName: record.fileName,
        author: redactTo(record.author),
        createdAt: record.createdAt,
        redacted: record.redacted || titleR.redacted || (descR !== undefined && descR.redacted),
        redactions: record.redactions + titleR.redactions + (descR !== undefined ? descR.redactions : 0),
        hasBlob: record.hasBlob,
        download: downloadMetaOf(record),
    };
    if (descR !== undefined)
        summary.description = descR.text;
    if (record.taskId !== undefined)
        summary.taskId = record.taskId;
    if (record.member !== undefined)
        summary.member = record.member;
    if (record.commit !== undefined)
        summary.commit = { ...record.commit };
    return summary;
}
function commitDescriptor(commit) {
    const lines = ['commit ' + commit.sha];
    if (commit.repo !== undefined && commit.repo !== '')
        lines.push('repo: ' + commit.repo);
    lines.push('');
    lines.push(commit.message ?? '');
    return Buffer.from(lines.join('\n') + '\n', 'utf8');
}
function defaultMediaTypeFor(kind) {
    if (kind === 'doc' || kind === 'report')
        return 'text/markdown';
    if (kind === 'diff')
        return 'text/x-diff';
    if (kind === 'commit')
        return 'application/vnd.agent-teams.commit+json';
    return '';
}
function defaultExtensionFor(mediaType, kind) {
    const map = {
        'text/plain': 'txt',
        'text/markdown': 'md',
        'text/x-diff': 'diff',
        'application/json': 'json',
        'text/csv': 'csv',
        'application/pdf': 'pdf',
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'application/vnd.agent-teams.commit+json': 'json',
    };
    const ext = map[mediaType];
    if (ext !== undefined)
        return ext;
    return kind === 'image' ? 'bin' : 'txt';
}
function defaultFileNameFor(kind, sha256, mediaType) {
    return kind + '-' + sha256.slice(0, 12) + '.' + defaultExtensionFor(mediaType, kind);
}
function decodeBase64(value, maxBytes, field) {
    if (typeof value !== 'string' || value === '')
        fail('invalid_request', field + ' must be a non-empty base64 string', { field });
    const maxChars = Math.ceil(maxBytes / 3) * 4;
    if (value.length > maxChars)
        fail('storage_limit', field + ' exceeds the ' + maxBytes + ' byte decoded limit', { limitBytes: maxBytes, field });
    if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
        fail('invalid_content', field + ' must be standard base64 without whitespace', { field });
    }
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > maxBytes)
        fail('storage_limit', field + ' exceeds the ' + maxBytes + ' byte decoded limit', { limitBytes: maxBytes, field });
    return bytes;
}
function detectImageMediaType(bytes) {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a)
        return 'image/png';
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
        return 'image/jpeg';
    if (bytes.length >= 6) {
        const sig = bytes.subarray(0, 6).toString('latin1');
        if (sig === 'GIF87a' || sig === 'GIF89a')
            return 'image/gif';
    }
    if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP')
        return 'image/webp';
    return undefined;
}
function textPreview(text, mediaType) {
    const chars = Array.from(text);
    const totalChars = chars.length;
    if (totalChars <= SHARED_LIMITS.maxArtifactPreviewChars) {
        return { type: 'text', mediaType, text, truncated: false, totalChars };
    }
    return { type: 'text', mediaType, text: chars.slice(0, SHARED_LIMITS.maxArtifactPreviewChars).join(''), truncated: true, totalChars };
}
async function buildArtifactPreview(ctx, record) {
    if (record.kind === 'commit') {
        if (record.commit === undefined)
            fail('corrupt_store', 'commit artifact ' + record.id + ' is missing commit metadata');
        const descriptor = commitDescriptor(record.commit);
        if (descriptor.length !== record.size || sha256Hex(descriptor) !== record.sha256)
            fail('corrupt_store', 'stored commit artifact metadata does not match its recorded digest');
        const text = redactTo(descriptor.toString('utf8'));
        return textPreview(text, record.mediaType);
    }
    const bytes = await readBlob(ctx, record.sha256, record.size);
    if (record.kind === 'image') {
        if (bytes.length <= SHARED_LIMITS.maxImagePreviewBytes) {
            return { type: 'image', mediaType: record.mediaType, dataUrl: 'data:' + record.mediaType + ';base64,' + bytes.toString('base64'), truncated: false, bytes: bytes.length };
        }
        return { type: 'image', mediaType: record.mediaType, omitted: true, reason: 'image exceeds the inline preview limit of ' + SHARED_LIMITS.maxImagePreviewBytes + ' bytes', bytes: bytes.length };
    }
    if (record.mediaType === 'application/pdf') {
        return { type: 'none', mediaType: record.mediaType, reason: 'inline preview is not available for application/pdf; download the artifact instead', bytes: bytes.length };
    }
    const decoded = bytes.toString('utf8');
    const safe = redactWorkspaceText(decoded).text;
    return textPreview(safe, record.mediaType);
}
export async function addArtifact(stateRoot, teamId, input, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'write', async (ctx) => {
        if (!isPlainRecord(input))
            fail('invalid_request', 'artifact input must be an object');
        if (!isArtifactKind(input.kind))
            fail('invalid_request', 'kind must be one of ' + SHARED_ARTIFACT_KINDS.join(', '), { field: 'kind' });
        const kind = input.kind;
        const author = validateAuthorLabel(input.author, options, 'author');
        const titleR = redactWorkspaceText(expectString(input.title, 'title', SHARED_LIMITS.maxArtifactTitleChars, { singleLine: true }));
        if (codePointLength(titleR.text) > SHARED_LIMITS.maxArtifactTitleChars)
            fail('limit_exceeded', 'title exceeds the ' + SHARED_LIMITS.maxArtifactTitleChars + ' character limit after redaction', { field: 'title' });
        let anyRedaction = titleR.redacted;
        let redactions = titleR.redactions;
        let description;
        if (input.description !== undefined) {
            const raw = expectString(input.description, 'description', SHARED_LIMITS.maxArtifactDescriptionChars, { singleLine: true });
            const r = redactWorkspaceText(raw);
            if (codePointLength(r.text) > SHARED_LIMITS.maxArtifactDescriptionChars)
                fail('limit_exceeded', 'description exceeds the ' + SHARED_LIMITS.maxArtifactDescriptionChars + ' character limit after redaction', { field: 'description' });
            description = r.text;
            if (r.redacted)
                anyRedaction = true;
            redactions += r.redactions;
        }
        const taskId = validateOptionalTaskLink(input.taskId, ctx.team, 'taskId');
        const member = validateOptionalMemberLink(input.member, ctx.team, 'member');
        let fileName;
        if (input.fileName !== undefined) {
            const raw = typeof input.fileName === 'string' ? input.fileName.trim() : '';
            if (raw === '' || codePointLength(raw) > SHARED_LIMITS.maxArtifactFileNameChars || !isValidFileName(raw)) {
                fail('invalid_request', 'fileName must be 1..' + SHARED_LIMITS.maxArtifactFileNameChars + ' characters without path separators or control characters', { field: 'fileName' });
            }
            fileName = raw;
        }
        const allowed = SHARED_ARTIFACT_MEDIA_TYPES[kind];
        let explicitMedia;
        if (input.mediaType !== undefined) {
            if (typeof input.mediaType !== 'string')
                fail('invalid_request', 'mediaType must be a string', { field: 'mediaType' });
            const normalized = input.mediaType.trim().toLowerCase();
            if (normalized === '' || !allowed.includes(normalized)) {
                fail('unsupported_media_type', 'mediaType "' + normalized + '" is not supported for artifact kind "' + kind + '"', { field: 'mediaType', kind, allowed: [...allowed] });
            }
            explicitMedia = normalized;
        }
        const hasContent = input.content !== undefined;
        const hasBase64 = input.contentBase64 !== undefined;
        if (hasContent && hasBase64)
            fail('invalid_request', 'provide either content or contentBase64, not both', { field: 'content' });
        let bytes;
        let mediaType = '';
        let commit;
        if (kind === 'commit') {
            if (hasContent || hasBase64)
                fail('invalid_request', 'commit artifacts store commit metadata only; provide commit and omit content/contentBase64', { field: 'content' });
            const commitRaw = input.commit;
            if (!isPlainRecord(commitRaw))
                fail('invalid_request', 'commit artifacts require a commit object with sha', { field: 'commit' });
            const shaRaw = commitRaw.sha;
            if (typeof shaRaw !== 'string' || !/^[a-f0-9]{7,64}$/.test(shaRaw))
                fail('invalid_request', 'commit.sha must be 7..64 lowercase hex characters', { field: 'commit.sha' });
            commit = { sha: shaRaw };
            if (commitRaw.repo !== undefined) {
                const repoRaw = expectString(commitRaw.repo, 'commit.repo', 512, { singleLine: true });
                const repoR = redactWorkspaceText(repoRaw);
                if (codePointLength(repoR.text) > 512)
                    fail('limit_exceeded', 'commit.repo exceeds the 512 character limit after redaction', { field: 'commit.repo' });
                commit.repo = repoR.text;
                if (repoR.redacted)
                    anyRedaction = true;
                redactions += repoR.redactions;
            }
            if (commitRaw.message !== undefined) {
                const msgRaw = expectString(commitRaw.message, 'commit.message', 2000, { singleLine: false, allowEmpty: true });
                const msgR = redactWorkspaceText(msgRaw);
                if (codePointLength(msgR.text) > 2000)
                    fail('limit_exceeded', 'commit.message exceeds the 2000 character limit after redaction', { field: 'commit.message' });
                commit.message = msgR.text;
                if (msgR.redacted)
                    anyRedaction = true;
                redactions += msgR.redactions;
            }
            mediaType = explicitMedia ?? defaultMediaTypeFor('commit');
            bytes = commitDescriptor(commit);
        }
        else if (kind === 'image') {
            if (!hasBase64)
                fail('invalid_request', 'image artifacts require contentBase64 (base64 of PNG, JPEG, WebP or GIF bytes)', { field: 'contentBase64' });
            bytes = decodeBase64(input.contentBase64, SHARED_LIMITS.maxArtifactBinaryBytes, 'contentBase64');
            if (bytes.length === 0)
                fail('invalid_content', 'image content is empty');
            const detected = detectImageMediaType(bytes);
            if (detected === undefined)
                fail('invalid_content', 'image bytes are not a supported PNG, JPEG, WebP or GIF');
            if (explicitMedia !== undefined && explicitMedia !== detected)
                fail('invalid_content', 'image bytes are ' + detected + ', not ' + explicitMedia, { field: 'mediaType' });
            mediaType = detected;
        }
        else if ((explicitMedia ?? defaultMediaTypeFor(kind)) === 'application/pdf') {
            if (!hasBase64)
                fail('invalid_request', 'application/pdf artifacts require contentBase64', { field: 'contentBase64' });
            bytes = decodeBase64(input.contentBase64, SHARED_LIMITS.maxArtifactBinaryBytes, 'contentBase64');
            if (bytes.length < 5 || bytes.subarray(0, 5).toString('latin1') !== '%PDF-')
                fail('invalid_content', 'application/pdf content must start with the %PDF- signature');
            mediaType = 'application/pdf';
        }
        else {
            mediaType = explicitMedia ?? defaultMediaTypeFor(kind);
            if (!hasContent)
                fail('invalid_request', mediaType + ' artifacts require text content in content', { field: 'content' });
            if (typeof input.content !== 'string')
                fail('invalid_request', 'content must be a string', { field: 'content' });
            if (input.content.length > SHARED_LIMITS.maxArtifactTextBytes)
                fail('storage_limit', 'text artifact exceeds the ' + SHARED_LIMITS.maxArtifactTextBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxArtifactTextBytes, field: 'content' });
            if (MULTILINE_CONTROL_CHARS.test(input.content))
                fail('invalid_content', 'text content must not contain control characters other than tab/newline', { field: 'content' });
            if (input.content.trim() === '')
                fail('invalid_request', 'content must not be empty', { field: 'content' });
            const r = redactWorkspaceText(input.content);
            if (r.redacted) {
                anyRedaction = true;
                redactions += r.redactions;
            }
            bytes = Buffer.from(r.text, 'utf8');
            if (bytes.length > SHARED_LIMITS.maxArtifactTextBytes)
                fail('storage_limit', 'text artifact exceeds the ' + SHARED_LIMITS.maxArtifactTextBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxArtifactTextBytes, field: 'content' });
            if (mediaType === 'application/json') {
                try {
                    JSON.parse(r.text);
                }
                catch {
                    fail('invalid_content', 'content is not valid JSON for mediaType application/json', { field: 'content' });
                }
            }
        }
        if (bytes.length > SHARED_LIMITS.maxArtifactBinaryBytes)
            fail('storage_limit', 'artifact exceeds the ' + SHARED_LIMITS.maxArtifactBinaryBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxArtifactBinaryBytes });
        const sha256 = sha256Hex(bytes);
        const size = bytes.length;
        const title = titleR.text;
        const data = await loadArtifactsData(ctx);
        const existing = data.artifacts.find((item) => item.sha256 === sha256 && item.kind === kind && item.title === title && (item.taskId ?? '') === (taskId ?? '') && (item.member ?? '') === (member ?? ''));
        if (existing !== undefined) {
            return { teamId: ctx.teamId, lifecycleState: 'live', readOnly: false, artifactsRevision: data.revision, duplicate: true, artifact: summaryOf(existing) };
        }
        if (data.artifacts.length >= SHARED_LIMITS.maxArtifactsPerTeam) {
            fail('limit_exceeded', 'team already holds the maximum of ' + SHARED_LIMITS.maxArtifactsPerTeam + ' artifacts', { field: 'artifacts', limit: SHARED_LIMITS.maxArtifactsPerTeam });
        }
        const at = nowOf(options);
        const id = newHexId('a_', new Set(data.artifacts.map((item) => item.id)));
        const hasBlob = kind !== 'commit';
        const record = {
            id,
            kind,
            title,
            mediaType,
            size,
            sha256,
            fileName: fileName ?? defaultFileNameFor(kind, sha256, mediaType),
            author,
            createdAt: at,
            redacted: anyRedaction,
            redactions,
            hasBlob,
        };
        if (description !== undefined)
            record.description = description;
        if (taskId !== undefined)
            record.taskId = taskId;
        if (member !== undefined)
            record.member = member;
        if (commit !== undefined)
            record.commit = commit;
        data.artifacts.push(record);
        data.revision += 1;
        data.updatedAt = at;
        const projectedBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
        if (projectedBytes > SHARED_LIMITS.maxArtifactsJsonBytes) {
            fail('storage_limit', 'artifact registry would exceed the ' + SHARED_LIMITS.maxArtifactsJsonBytes + ' byte limit', { limitBytes: SHARED_LIMITS.maxArtifactsJsonBytes });
        }
        await ensureWorkspaceDir(ctx);
        await assertStorageBudget(ctx, { artifactsJsonBytes: projectedBytes, ...(hasBlob ? { blobDigest: sha256, blobBytes: size } : {}) });
        if (hasBlob)
            await storeBlob(ctx, sha256, bytes);
        await writeArtifactsData(ctx, data);
        return { teamId: ctx.teamId, lifecycleState: 'live', readOnly: false, artifactsRevision: data.revision, duplicate: false, artifact: summaryOf(record) };
    });
}
function tokenizeFilterQuery(value) {
    if (value === undefined)
        return undefined;
    const raw = expectString(value, 'q', SHARED_LIMITS.maxSearchQueryChars, { singleLine: true });
    const tokens = raw.toLowerCase().split(/\s+/u).filter((token) => token.length > 0);
    if (tokens.length > SHARED_LIMITS.maxSearchTokens)
        fail('limit_exceeded', 'q must contain at most ' + SHARED_LIMITS.maxSearchTokens + ' search terms', { field: 'q', maxTokens: SHARED_LIMITS.maxSearchTokens });
    return { raw, tokens };
}
export async function listArtifacts(stateRoot, teamId, query = {}, options = {}) {
    void options;
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        if (!isPlainRecord(query))
            fail('invalid_request', 'artifact query must be an object');
        let kind;
        if (query.kind !== undefined) {
            if (!isArtifactKind(query.kind))
                fail('invalid_request', 'kind must be one of ' + SHARED_ARTIFACT_KINDS.join(', '), { field: 'kind' });
            kind = query.kind;
        }
        let taskId;
        if (query.taskId !== undefined)
            taskId = expectString(query.taskId, 'taskId', 64, { singleLine: true });
        let member;
        if (query.member !== undefined)
            member = expectString(query.member, 'member', 64, { singleLine: true });
        const q = tokenizeFilterQuery(query.q);
        const limit = normalizeSearchLimit(query.limit, 50, 100, 'limit');
        const offset = normalizeSearchOffset(query.offset);
        const data = await loadArtifactsData(ctx);
        const matched = [];
        for (const record of data.artifacts) {
            if (kind !== undefined && record.kind !== kind)
                continue;
            if (taskId !== undefined && record.taskId !== taskId)
                continue;
            if (member !== undefined && record.member !== member)
                continue;
            const summary = summaryOf(record);
            const parts = [summary.title, summary.description ?? '', summary.fileName, summary.kind, summary.mediaType, summary.author, summary.member ?? '', summary.taskId ?? ''];
            if (summary.commit !== undefined)
                parts.push(summary.commit.sha, summary.commit.repo ?? '', summary.commit.message ?? '');
            const haystack = parts.join('\n').toLowerCase();
            if (q !== undefined && q.tokens.length > 0) {
                const missing = q.tokens.some((token) => !haystack.includes(token));
                if (missing)
                    continue;
            }
            matched.push({ summary, haystack });
        }
        matched.sort((a, b) => {
            if (b.summary.createdAt !== a.summary.createdAt)
                return b.summary.createdAt - a.summary.createdAt;
            return a.summary.id < b.summary.id ? -1 : a.summary.id > b.summary.id ? 1 : 0;
        });
        const total = matched.length;
        const items = matched.slice(offset, offset + limit).map((entry) => entry.summary);
        const normalized = {};
        if (kind !== undefined)
            normalized.kind = kind;
        if (taskId !== undefined)
            normalized.taskId = taskId;
        if (member !== undefined)
            normalized.member = member;
        if (q !== undefined)
            normalized.q = q.raw;
        return {
            schema: 'agent-teams-artifact-list',
            version: 1,
            teamId: ctx.teamId,
            lifecycleState: ctx.lifecycleState,
            readOnly: ctx.readOnly,
            query: normalized,
            total,
            limit,
            offset,
            items,
        };
    });
}
async function locateArtifact(ctx, artifactId) {
    const id = expectPatternId(artifactId, SHARED_ARTIFACT_ID_PATTERN, 'artifactId', 'artifact');
    const data = await loadArtifactsData(ctx);
    const record = data.artifacts.find((item) => item.id === id);
    if (record === undefined)
        fail('not_found', 'artifact ' + id + ' does not exist in team ' + ctx.teamId, { artifactId: id });
    return { data, record };
}
export async function getArtifact(stateRoot, teamId, artifactId, options = {}) {
    void options;
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const { record } = await locateArtifact(ctx, artifactId);
        const preview = await buildArtifactPreview(ctx, record);
        return { ...summaryOf(record), preview };
    });
}
export async function getArtifactPreview(stateRoot, teamId, artifactId, options = {}) {
    void options;
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const { record } = await locateArtifact(ctx, artifactId);
        const preview = await buildArtifactPreview(ctx, record);
        return { teamId: ctx.teamId, lifecycleState: ctx.lifecycleState, readOnly: ctx.readOnly, artifact: summaryOf(record), preview };
    });
}
export async function readArtifactContent(stateRoot, teamId, artifactId, options = {}) {
    void options;
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const { record } = await locateArtifact(ctx, artifactId);
        let bytes;
        if (record.kind === 'commit') {
            if (record.commit === undefined)
                fail('corrupt_store', 'commit artifact ' + record.id + ' is missing commit metadata');
            bytes = commitDescriptor(record.commit);
            if (bytes.length !== record.size || sha256Hex(bytes) !== record.sha256)
                fail('corrupt_store', 'stored commit artifact metadata does not match its recorded digest');
        }
        else {
            bytes = await readBlob(ctx, record.sha256, record.size);
        }
        return {
            artifact: summaryOf(record),
            bytes,
            fileName: record.fileName,
            mediaType: record.mediaType,
            download: downloadMetaOf(record),
        };
    });
}
function handoffExcerpt(value) {
    if (typeof value !== 'string')
        return undefined;
    const cleaned = value.replace(/\s+/gu, ' ').trim();
    if (cleaned === '')
        return undefined;
    return truncateChars(redactWorkspaceText(cleaned).text, SHARED_LIMITS.maxHandoffExcerptChars).text;
}
function recordStringField(record, key) {
    const value = record[key];
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
export async function buildHandoffSummary(stateRoot, teamId, options = {}) {
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const generatedAt = nowOf(options);
        const team = ctx.team;
        const workspace = await loadWorkspaceData(ctx);
        const artifacts = await loadArtifactsData(ctx);
        const done = [];
        const open = [];
        const risks = [];
        const next = [];
        const counts = {
            tasksTotal: team.tasks.length,
            pending: 0,
            claimed: 0,
            inProgress: 0,
            completed: 0,
            failed: 0,
            cancelled: 0,
            blocked: 0,
            ready: 0,
            members: 0,
            activeMembers: 0,
            notes: workspace.notes.length,
            decisions: workspace.decisions.length,
            artifacts: artifacts.artifacts.length,
        };
        const completedIds = new Set(team.tasks.filter((task) => task.status === 'completed').map((task) => task.id));
        for (const member of team.members) {
            counts.members += 1;
            if (member.status !== 'removed')
                counts.activeMembers += 1;
            if (member.status === 'removed')
                continue;
            const spawnError = recordStringField(member, 'spawnError');
            const lastError = recordStringField(member, 'lastError');
            // TeamState validates `stopping` as a boolean flag, so a stopping member has no message excerpt of its own.
            const stopping = member.stopping === true;
            if (spawnError !== undefined) {
                risks.push({ kind: 'member_error', memberId: member.id, summary: 'Member ' + member.name + ' failed to spawn: ' + truncateChars(redactWorkspaceText(spawnError).text, SHARED_LIMITS.maxHandoffExcerptChars).text });
            }
            else if (lastError !== undefined) {
                risks.push({ kind: 'member_error', memberId: member.id, summary: 'Member ' + member.name + ' reported an error: ' + truncateChars(redactWorkspaceText(lastError).text, SHARED_LIMITS.maxHandoffExcerptChars).text });
            }
            else if (stopping) {
                risks.push({ kind: 'member_error', memberId: member.id, summary: 'Member ' + member.name + ' is stopping.' });
            }
        }
        for (const task of team.tasks) {
            const raw = task;
            const excerpt = handoffExcerpt(task.output);
            switch (task.status) {
                case 'pending': {
                    counts.pending += 1;
                    const blockers = task.dependencies.filter((dep) => !completedIds.has(dep));
                    const entry = { id: task.id, subject: task.subject, status: task.status, updatedAt: task.updatedAt, blockers, ready: blockers.length === 0 };
                    if (task.assignee !== undefined)
                        entry.assignee = task.assignee;
                    if (task.verdict !== undefined)
                        entry.verdict = task.verdict;
                    if (excerpt !== undefined)
                        entry.excerpt = excerpt;
                    open.push(entry);
                    if (blockers.length > 0) {
                        counts.blocked += 1;
                        next.push({ action: 'wait', target: task.id, reason: 'Pending task is blocked by unmet dependencies: ' + blockers.join(', '), blockers });
                    }
                    else {
                        counts.ready += 1;
                        next.push({ action: 'claim', target: task.id, reason: 'Pending task has no unmet dependencies and is ready to claim' });
                    }
                    break;
                }
                case 'claimed':
                case 'in_progress': {
                    if (task.status === 'claimed')
                        counts.claimed += 1;
                    else
                        counts.inProgress += 1;
                    const entry = { id: task.id, subject: task.subject, status: task.status, updatedAt: task.updatedAt };
                    if (task.assignee !== undefined)
                        entry.assignee = task.assignee;
                    if (task.attempt !== undefined)
                        entry.attempt = task.attempt;
                    if (excerpt !== undefined)
                        entry.excerpt = excerpt;
                    open.push(entry);
                    next.push({
                        action: 'await_completion',
                        target: task.id,
                        reason: 'Task is ' + task.status.replace('_', ' ') + (task.assignee !== undefined ? ' by ' + task.assignee : '') + '; wait for its completion report',
                    });
                    break;
                }
                case 'completed': {
                    counts.completed += 1;
                    const entry = { id: task.id, subject: task.subject, status: task.status, updatedAt: task.updatedAt };
                    if (task.assignee !== undefined)
                        entry.assignee = task.assignee;
                    if (task.verdict !== undefined)
                        entry.verdict = task.verdict;
                    if (task.attempt !== undefined)
                        entry.attempt = task.attempt;
                    if (excerpt !== undefined)
                        entry.excerpt = excerpt;
                    done.push(entry);
                    if (task.verdict === 'needs_revision' || task.verdict === 'reject') {
                        const findingCount = Array.isArray(task.findings) ? task.findings.length : 0;
                        risks.push({
                            kind: 'review_changes_requested',
                            taskId: task.id,
                            summary: 'Review of task ' + task.id + ' returned verdict "' + task.verdict + '"' + (findingCount > 0 ? ' with ' + findingCount + ' finding(s) that must be addressed' : '') + '.',
                        });
                        next.push({ action: 'address_review', target: task.id, reason: 'Review verdict "' + task.verdict + '" requires revision before the work can be accepted' });
                    }
                    break;
                }
                case 'failed': {
                    counts.failed += 1;
                    const retryReason = recordStringField(task, 'retryReason');
                    const retryCode = recordStringField(task, 'retryCode');
                    const retryAfter = raw.retryAfter;
                    risks.push({
                        kind: 'failed_task',
                        taskId: task.id,
                        summary: 'Task ' + task.id + ' failed' + (task.assignee !== undefined ? ' (assignee ' + task.assignee + ')' : '') + (retryReason !== undefined ? ': ' + truncateChars(redactWorkspaceText(retryReason).text, SHARED_LIMITS.maxHandoffExcerptChars).text : '') + (excerpt !== undefined ? ' Output: ' + excerpt : ''),
                    });
                    if (retryAfter !== undefined || retryReason !== undefined || retryCode !== undefined) {
                        const attempts = typeof raw.retryCount === 'number' ? raw.retryCount : undefined;
                        risks.push({
                            kind: 'auto_retry_pending',
                            taskId: task.id,
                            summary: 'Task ' + task.id + ' has automatic retry state' + (retryCode !== undefined ? ' (code ' + retryCode + ')' : '') + (attempts !== undefined ? ' after ' + attempts + ' retry(ies)' : '') + (typeof retryAfter === 'number' ? '; next attempt eligible at ' + new Date(retryAfter).toISOString() : '') + '.',
                        });
                    }
                    next.push({ action: 'review_failure', target: task.id, reason: 'Task ' + task.id + ' is failed; inspect the failure and decide whether to retry or reassign' });
                    break;
                }
                case 'cancelled': {
                    counts.cancelled += 1;
                    risks.push({ kind: 'cancelled_task', taskId: task.id, summary: 'Task ' + task.id + ' was cancelled' + (excerpt !== undefined ? ': ' + excerpt : '') + '.' });
                    break;
                }
                default:
                    break;
            }
        }
        done.sort((a, b) => {
            if (b.updatedAt !== a.updatedAt)
                return b.updatedAt - a.updatedAt;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        const leading = [];
        if (team.halted === true) {
            const haltedAt = typeof team.haltedAt === 'number' ? ' since ' + new Date(team.haltedAt).toISOString() : '';
            leading.push({ action: 'resume_team', target: team.id, reason: 'Team is halted' + haltedAt + '; resume or close it before further work' });
            risks.push({ kind: 'team_halted', summary: 'Team ' + team.name + ' is halted' + haltedAt + '.' });
        }
        else if (team.runtimeControl !== undefined && team.runtimeControl.status !== 'running') {
            leading.push({ action: 'resume_team', target: team.id, reason: 'Team runtime control is "' + team.runtimeControl.status + '"; resume the team at a safe checkpoint' });
        }
        // TeamState validates `escalated` as a boolean flag; details stay in the task/member risk entries.
        if (team.escalated === true) {
            leading.push({ action: 'owner_decision', target: team.id, reason: 'Team is escalated; an owner decision is required before work continues' });
            risks.push({ kind: 'team_escalated', summary: 'Team ' + team.name + ' is escalated.' });
        }
        const ordered = [...leading, ...next];
        if (team.tasks.length === 0) {
            ordered.push({ action: 'plan_tasks', reason: 'Team has no tasks yet; plan and create the work breakdown' });
        }
        else {
            const allTerminal = team.tasks.every((task) => task.status === 'completed' || task.status === 'cancelled');
            if (allTerminal)
                ordered.push({ action: 'close_out', target: team.id, reason: 'All tasks are completed or cancelled; review the outcome and close out the team' });
        }
        return {
            schema: 'agent-teams-handoff',
            version: 1,
            teamId: ctx.teamId,
            teamName: team.name,
            generatedAt,
            lifecycleState: ctx.lifecycleState,
            readOnly: ctx.readOnly,
            done,
            open,
            risks,
            next: ordered,
            counts,
            workspace: {
                available: true,
                notes: workspace.notes.length,
                decisions: workspace.decisions.length,
                artifacts: artifacts.artifacts.length,
                workspaceRevision: workspace.revision,
                artifactsRevision: artifacts.revision,
            },
        };
    });
}
const REPLAY_KIND_RANK = Object.freeze({
    task: 0,
    attempt: 1,
    decision: 2,
    lifecycle: 3,
    message: 4,
    trace: 5,
});
function zeroReplayCounts() {
    return { task: 0, attempt: 0, decision: 0, lifecycle: 0, message: 0, trace: 0 };
}
function attemptRefOf(attemptId) {
    return sha256Hex(Buffer.from(attemptId, 'utf8')).slice(0, 12);
}
function emptyReplayDiagnostics() {
    return {
        trace: { available: false, recordsRead: 0, truncated: false },
        messages: { available: false, filesRead: 0, malformed: 0, truncated: false, skippedFiles: 0 },
        workspace: { available: false },
        lifecycleAudit: { available: false, events: 0 },
        warnings: [],
    };
}
function normalizeReplayFilters(options) {
    if (!isPlainRecord(options))
        fail('invalid_request', 'replay options must be an object');
    let kinds = null;
    if (options.kinds !== undefined) {
        if (!Array.isArray(options.kinds))
            fail('invalid_request', 'kinds must be an array of replay event kinds', { field: 'kinds', allowed: [...SHARED_REPLAY_EVENT_KINDS] });
        const seen = new Set();
        for (const kind of options.kinds) {
            if (typeof kind !== 'string' || !SHARED_REPLAY_EVENT_KINDS.includes(kind)) {
                fail('invalid_request', 'kinds contains an unknown replay event kind: ' + String(kind), { field: 'kinds', allowed: [...SHARED_REPLAY_EVENT_KINDS] });
            }
            seen.add(kind);
        }
        kinds = SHARED_REPLAY_EVENT_KINDS.filter((kind) => seen.has(kind));
    }
    let from = null;
    if (options.from !== undefined) {
        if (typeof options.from !== 'number' || !isFiniteNonNegative(options.from))
            fail('invalid_request', 'from must be a finite non-negative epoch millisecond number', { field: 'from' });
        from = options.from;
    }
    let to = null;
    if (options.to !== undefined) {
        if (typeof options.to !== 'number' || !isFiniteNonNegative(options.to))
            fail('invalid_request', 'to must be a finite non-negative epoch millisecond number', { field: 'to' });
        to = options.to;
    }
    if (from !== null && to !== null && from > to)
        fail('invalid_request', 'from must be less than or equal to to', { field: 'from' });
    let taskId = null;
    if (options.taskId !== undefined)
        taskId = expectString(options.taskId, 'taskId', 64, { singleLine: true });
    let member = null;
    if (options.member !== undefined)
        member = expectString(options.member, 'member', 64, { singleLine: true });
    let q = null;
    let qTokens = [];
    if (options.q !== undefined) {
        q = expectString(options.q, 'q', SHARED_LIMITS.maxReplayQueryChars, { singleLine: true });
        qTokens = q.toLowerCase().split(/\s+/u).filter((token) => token.length > 0);
        if (qTokens.length > SHARED_LIMITS.maxSearchTokens) {
            fail('limit_exceeded', 'q must contain at most ' + SHARED_LIMITS.maxSearchTokens + ' search terms', { field: 'q', maxTokens: SHARED_LIMITS.maxSearchTokens });
        }
    }
    const limit = options.limit === undefined
        ? SHARED_LIMITS.defaultReplayPageLimit
        : normalizeSearchLimit(options.limit, SHARED_LIMITS.defaultReplayPageLimit, SHARED_LIMITS.maxReplayPageLimit, 'limit');
    const offset = normalizeSearchOffset(options.offset);
    return { filters: { kinds, from, to, taskId, member, q }, qTokens, limit, offset };
}
function taskDataExcerpt(task) {
    if (typeof task.output !== 'string' || task.output.trim() === '')
        return undefined;
    const collapsed = task.output.replace(/\s+/gu, ' ').trim();
    return truncateChars(redactWorkspaceText(collapsed).text, SHARED_LIMITS.maxReplayOutputExcerptChars).text;
}
function collectTaskEvents(team, raw) {
    for (const task of team.tasks) {
        const rawTask = task;
        const subject = truncateChars(redactTo(task.subject), SHARED_LIMITS.maxReplayQueryChars).text;
        const createdData = { taskId: task.id, subject, dependencies: [...task.dependencies], createdAt: task.createdAt };
        if (task.assignee !== undefined)
            createdData.assignee = redactTo(task.assignee);
        if (task.kind !== undefined)
            createdData.kind = task.kind;
        raw.push({
            id: 'task:' + task.id + ':created',
            at: task.createdAt,
            kind: 'task',
            action: 'task.created',
            summary: 'Task ' + task.id + ' created: ' + subject,
            taskId: task.id,
            data: createdData,
        });
        const statusData = { taskId: task.id, subject, status: task.status, dependencies: [...task.dependencies], updatedAt: task.updatedAt };
        if (task.assignee !== undefined)
            statusData.assignee = redactTo(task.assignee);
        if (typeof task.attempt === 'number')
            statusData.attempt = task.attempt;
        if (task.verdict !== undefined)
            statusData.verdict = task.verdict;
        if (task.findings !== undefined)
            statusData.findingsCount = Array.isArray(task.findings) ? task.findings.length : 0;
        if (task.reviewedTaskId !== undefined)
            statusData.reviewedTaskId = redactTo(task.reviewedTaskId);
        if (task.retryReason !== undefined)
            statusData.retryReason = truncateChars(redactTo(task.retryReason), SHARED_LIMITS.maxReplayOutputExcerptChars).text;
        if (task.retryCode !== undefined)
            statusData.retryCode = redactTo(task.retryCode);
        if (typeof rawTask.retryCount === 'number')
            statusData.retryCount = rawTask.retryCount;
        if (typeof rawTask.retryAfter === 'number')
            statusData.retryAfter = rawTask.retryAfter;
        if (rawTask.reassigning === true)
            statusData.reassigning = true;
        const excerpt = taskDataExcerpt(task);
        if (excerpt !== undefined)
            statusData.outputExcerpt = excerpt;
        const statusEvent = {
            id: 'task:' + task.id + ':status',
            at: task.updatedAt,
            kind: 'task',
            action: 'task.' + task.status,
            summary: 'Task ' + task.id + ' ' + task.status + (task.assignee !== undefined ? ' (assignee ' + redactTo(task.assignee) + ')' : '') + (task.verdict !== undefined ? ' — verdict ' + task.verdict : ''),
            taskId: task.id,
            data: statusData,
        };
        if (task.assignee !== undefined)
            statusEvent.member = task.assignee;
        if (typeof task.attempt === 'number')
            statusEvent.attempt = task.attempt;
        raw.push(statusEvent);
        if (task.attempt !== undefined || task.attemptId !== undefined) {
            const attemptNumber = typeof task.attempt === 'number' ? task.attempt : 0;
            const attemptData = { taskId: task.id, attempt: attemptNumber, status: task.status, updatedAt: task.updatedAt };
            if (typeof task.attemptId === 'string' && task.attemptId !== '')
                attemptData.attemptRef = attemptRefOf(task.attemptId);
            if (task.assignee !== undefined)
                attemptData.assignee = redactTo(task.assignee);
            if (task.verdict !== undefined)
                attemptData.verdict = task.verdict;
            if (typeof rawTask.retryCount === 'number')
                attemptData.retryCount = rawTask.retryCount;
            if (rawTask.reassigning === true)
                attemptData.reassigning = true;
            const attemptEvent = {
                id: 'attempt:' + task.id + ':' + attemptNumber,
                at: task.updatedAt,
                kind: 'attempt',
                action: 'attempt.recorded',
                summary: 'Task ' + task.id + ' attempt ' + (task.attempt !== undefined ? attemptNumber : 'unrecorded') + ' is ' + task.status + (task.verdict !== undefined ? ' — verdict ' + task.verdict : ''),
                taskId: task.id,
                attempt: attemptNumber,
                data: attemptData,
            };
            if (task.assignee !== undefined)
                attemptEvent.member = task.assignee;
            raw.push(attemptEvent);
        }
    }
}
function collectDecisionEvents(workspace, teamId, raw) {
    for (const decision of workspace.decisions) {
        const title = truncateChars(redactTo(decision.title), SHARED_LIMITS.maxReplayQueryChars).text;
        const author = redactTo(decision.author);
        const created = {
            id: 'decision:' + decision.id + ':created',
            at: decision.createdAt,
            kind: 'decision',
            action: 'decision.created',
            summary: 'Decision ' + decision.id + ' created by ' + author + ': ' + title,
            member: decision.author,
            data: { decisionId: decision.id, title, author },
        };
        if (decision.taskId !== undefined)
            created.taskId = decision.taskId;
        raw.push(created);
        if (decision.updatedAt !== decision.createdAt) {
            const updated = {
                id: 'decision:' + decision.id + ':updated',
                at: decision.updatedAt,
                kind: 'decision',
                action: decision.status === 'superseded' ? 'decision.superseded' : 'decision.updated',
                summary: 'Decision ' + decision.id + ' is ' + decision.status + ' (revision ' + decision.revision + '): ' + title,
                member: decision.decidedBy ?? decision.author,
                data: {
                    decisionId: decision.id,
                    title,
                    author,
                    status: decision.status,
                    revision: decision.revision,
                    ...(decision.decidedBy !== undefined ? { decidedBy: redactTo(decision.decidedBy) } : {}),
                    ...(decision.lastEditedBy !== undefined ? { lastEditedBy: redactTo(decision.lastEditedBy) } : {}),
                    ...(decision.supersedes !== undefined ? { supersedes: decision.supersedes } : {}),
                    ...(decision.supersededBy !== undefined ? { supersededBy: decision.supersededBy } : {}),
                },
            };
            if (decision.taskId !== undefined)
                updated.taskId = decision.taskId;
            raw.push(updated);
        }
    }
    void teamId;
}
const SAFE_AUDIT_ACTION = /^[A-Za-z][A-Za-z0-9_.-]{0,60}$/;
function collectLifecycleEvents(events, teamId, raw, diagnostics) {
    let count = 0;
    for (const event of events) {
        if (event.teamId !== teamId)
            continue;
        count += 1;
        const safeAction = typeof event.action === 'string' && SAFE_AUDIT_ACTION.test(event.action) ? event.action : 'event';
        const actor = typeof event.actor === 'string' && event.actor !== '' ? redactTo(event.actor) : undefined;
        const data = { eventId: redactTo(String(event.id)), action: safeAction };
        if (actor !== undefined)
            data.actor = actor;
        if (event.from !== undefined)
            data.from = event.from;
        if (event.to !== undefined)
            data.to = event.to;
        if (typeof event.generation === 'number')
            data.generation = event.generation;
        if (event.details !== undefined && isPlainRecord(event.details)) {
            const details = {};
            for (const key of Object.keys(event.details)) {
                const value = event.details[key];
                details[key] = typeof value === 'string' ? truncateChars(redactTo(value), SHARED_LIMITS.maxReplayOutputExcerptChars).text : value;
            }
            data.details = details;
        }
        const replayEvent = {
            id: 'lifecycle:' + redactTo(String(event.id)),
            at: event.at,
            kind: 'lifecycle',
            action: 'lifecycle.' + safeAction,
            summary: 'Lifecycle ' + safeAction + (event.from !== undefined || event.to !== undefined ? ' (' + (event.from ?? '?') + ' → ' + (event.to ?? '?') + ')' : '') + (actor !== undefined ? ' by ' + actor : ''),
            data,
        };
        if (actor !== undefined)
            replayEvent.member = actor;
        raw.push(replayEvent);
    }
    diagnostics.lifecycleAudit = { available: true, events: count };
}
async function collectMessageEvents(ctx, raw, diagnostics) {
    const inboxDir = join(ctx.teamDir, 'inbox');
    const md = diagnostics.messages;
    let dirInfo;
    try {
        dirInfo = await lstat(inboxDir);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT'))
            return;
        diagnostics.warnings.push('Inbox directory could not be inspected: ' + redactTo(errorMessage(error)));
        return;
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
        diagnostics.warnings.push('Inbox path is not a regular directory; messages were not replayed.');
        return;
    }
    let entries;
    try {
        entries = await readdir(inboxDir, { withFileTypes: true });
    }
    catch (error) {
        diagnostics.warnings.push('Inbox directory could not be read: ' + redactTo(errorMessage(error)));
        return;
    }
    md.available = true;
    const names = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl')).map((entry) => entry.name).sort();
    const maxFiles = SHARED_LIMITS.maxReplayInboxFiles;
    if (names.length > maxFiles) {
        md.skippedFiles += names.length - maxFiles;
        diagnostics.warnings.push('Inbox holds ' + names.length + ' files; only the first ' + maxFiles + ' were replayed.');
    }
    const maxMessages = SHARED_LIMITS.maxReplayMessages;
    let collected = 0;
    let truncated = false;
    outer: for (const name of names.slice(0, maxFiles)) {
        if (collected >= maxMessages) {
            truncated = true;
            break;
        }
        const filePath = join(inboxDir, name);
        let info;
        try {
            info = await lstat(filePath);
        }
        catch {
            md.skippedFiles += 1;
            continue;
        }
        if (!info.isFile() || info.isSymbolicLink()) {
            md.skippedFiles += 1;
            continue;
        }
        if (info.size > SHARED_LIMITS.maxReplayInboxFileBytes) {
            md.skippedFiles += 1;
            diagnostics.warnings.push('Inbox file ' + name + ' exceeds the ' + SHARED_LIMITS.maxReplayInboxFileBytes + ' byte replay limit and was skipped.');
            continue;
        }
        let text;
        try {
            text = await readFile(filePath, 'utf8');
        }
        catch {
            md.skippedFiles += 1;
            continue;
        }
        md.filesRead += 1;
        for (const line of text.split('\n')) {
            if (line.trim() === '')
                continue;
            if (collected >= maxMessages) {
                truncated = true;
                break outer;
            }
            let parsed;
            try {
                parsed = JSON.parse(line);
            }
            catch {
                md.malformed += 1;
                continue;
            }
            if (!isPlainRecord(parsed)) {
                md.malformed += 1;
                continue;
            }
            const id = parsed.id;
            const from = parsed.from;
            const to = parsed.to;
            const ts = parsed.ts;
            const content = parsed.content;
            if (typeof id !== 'string' || id === '' || typeof from !== 'string' || from === '' || typeof to !== 'string' || to === '' || typeof ts !== 'number' || !isFiniteNonNegative(ts) || typeof content !== 'string') {
                md.malformed += 1;
                continue;
            }
            const excerpt = truncateChars(redactTo(content).replace(/\s+/gu, ' ').trim(), SHARED_LIMITS.maxReplayMessageExcerptChars).text;
            const safeFrom = redactTo(from);
            const safeTo = redactTo(to);
            const data = {
                messageId: redactTo(id),
                from: safeFrom,
                to: safeTo,
                delivered: typeof parsed.deliveredAt === 'number',
                read: typeof parsed.readAt === 'number',
                discarded: typeof parsed.discardedAt === 'number',
            };
            let taskId;
            if (typeof parsed.taskId === 'string' && parsed.taskId !== '') {
                taskId = parsed.taskId;
                data.taskId = redactTo(parsed.taskId);
            }
            if (typeof parsed.sourceTaskId === 'string' && parsed.sourceTaskId !== '')
                data.sourceTaskId = redactTo(parsed.sourceTaskId);
            if (typeof parsed.requestId === 'string' && parsed.requestId !== '')
                data.requestId = redactTo(parsed.requestId);
            const event = {
                id: 'message:' + name + ':' + redactTo(id),
                at: ts,
                kind: 'message',
                action: 'message.sent',
                summary: 'Message from ' + safeFrom + ' to ' + safeTo + ': ' + (excerpt !== '' ? excerpt : '(empty)'),
                member: from,
                data,
            };
            if (taskId !== undefined)
                event.taskId = taskId;
            raw.push(event);
            collected += 1;
        }
    }
    md.truncated = truncated;
    if (truncated)
        diagnostics.warnings.push('Message replay stopped at the cap of ' + maxMessages + ' messages.');
    if (md.malformed > 0)
        diagnostics.warnings.push(md.malformed + ' malformed inbox line(s) were skipped.');
    if (md.skippedFiles > 0)
        diagnostics.warnings.push(md.skippedFiles + ' inbox file(s) were skipped.');
}
function traceRecordToReplayEvent(rec) {
    const raw = rec;
    const str = (key) => {
        const value = raw[key];
        return typeof value === 'string' && value !== '' ? redactTo(value) : undefined;
    };
    const data = { traceSeq: rec.seq, traceKind: rec.kind, status: rec.status };
    if (rec.memberId !== undefined)
        data.memberId = redactTo(rec.memberId);
    if (rec.taskId !== undefined)
        data.taskId = redactTo(rec.taskId);
    if (typeof rec.attemptId === 'string' && rec.attemptId !== '')
        data.attemptRef = attemptRefOf(rec.attemptId);
    for (const key of ['requestId', 'spanId', 'parentSpanId', 'model', 'provider', 'toolName', 'approvalId', 'decision', 'errorCode', 'taskAction', 'state']) {
        const value = str(key);
        if (value !== undefined)
            data[key] = value;
    }
    if (typeof rec.durationMs === 'number')
        data.durationMs = rec.durationMs;
    if (typeof raw.retryIndex === 'number')
        data.retryIndex = raw.retryIndex;
    if (rec.metadata !== undefined) {
        const metadata = {};
        for (const key of Object.keys(rec.metadata)) {
            const value = rec.metadata[key];
            metadata[redactTo(key)] = value === undefined ? null : typeof value === 'string' ? redactTo(value) : value;
        }
        data.metadata = metadata;
    }
    const details = [];
    if (rec.kind === 'tool' && typeof rec.toolName === 'string')
        details.push('tool=' + redactTo(rec.toolName));
    if (rec.kind === 'model') {
        if (typeof rec.model === 'string')
            details.push('model=' + redactTo(rec.model));
        if (typeof rec.provider === 'string')
            details.push('provider=' + redactTo(rec.provider));
    }
    if (rec.kind === 'approval') {
        if (typeof rec.approvalId === 'string')
            details.push('approval=' + redactTo(rec.approvalId));
        if (typeof rec.decision === 'string')
            details.push('decision=' + redactTo(rec.decision));
    }
    if (rec.kind === 'retry') {
        if (typeof rec.retryIndex === 'number')
            details.push('retryIndex=' + rec.retryIndex);
        if (typeof rec.errorCode === 'string')
            details.push('errorCode=' + redactTo(rec.errorCode));
    }
    if (rec.kind === 'task' && typeof rec.taskAction === 'string')
        details.push('taskAction=' + redactTo(rec.taskAction));
    if (rec.kind === 'status' && typeof rec.state === 'string')
        details.push('state=' + redactTo(rec.state));
    if (typeof rec.durationMs === 'number')
        details.push('durationMs=' + rec.durationMs);
    const event = {
        id: 'trace:' + String(rec.seq).padStart(12, '0'),
        at: rec.at,
        kind: 'trace',
        action: 'trace.' + rec.kind,
        summary: 'Trace ' + rec.kind + ' event (' + rec.status + ')' + (details.length > 0 ? ': ' + details.join(', ') : ''),
        data,
    };
    if (rec.memberId !== undefined)
        event.member = rec.memberId;
    if (rec.taskId !== undefined)
        event.taskId = rec.taskId;
    return event;
}
async function collectTraceEvents(ctx, options, filters, raw, diagnostics) {
    const td = diagnostics.trace;
    const dir = options.tracesDir !== undefined ? resolve(ctx.canonicalRoot, options.tracesDir) : join(ctx.canonicalRoot, 'traces');
    let info;
    try {
        info = await lstat(dir);
    }
    catch (error) {
        if (isErrno(error, 'ENOENT')) {
            td.reason = 'trace directory does not exist';
            return;
        }
        td.reason = 'trace directory cannot be inspected: ' + redactTo(errorMessage(error));
        diagnostics.warnings.push('Trace source unavailable: ' + td.reason);
        return;
    }
    if (info.isSymbolicLink()) {
        td.reason = 'traces path is a symbolic link; refusing to read it';
        diagnostics.warnings.push('Trace source unavailable: ' + td.reason);
        return;
    }
    if (!info.isDirectory()) {
        td.reason = 'traces path is not a directory';
        diagnostics.warnings.push('Trace source unavailable: ' + td.reason);
        return;
    }
    const store = new TraceStore({ dir });
    const baseFilter = { teamId: ctx.teamId, limit: 1000, ...(filters.from !== null ? { from: filters.from } : {}), ...(filters.to !== null ? { to: filters.to } : {}) };
    const max = SHARED_LIMITS.maxReplayTraceEvents;
    let cursor;
    let collected = 0;
    let truncated = false;
    try {
        while (true) {
            const page = await store.query({ ...baseFilter, ...(cursor !== undefined ? { cursor } : {}) });
            td.diagnostics = page.diagnostics;
            for (const rec of page.records) {
                if (collected >= max) {
                    truncated = true;
                    break;
                }
                raw.push(traceRecordToReplayEvent(rec));
                collected += 1;
            }
            if (truncated)
                break;
            if (!page.hasMore || page.nextCursor === null)
                break;
            if (cursor !== undefined && page.nextCursor === cursor)
                break;
            cursor = page.nextCursor;
        }
        td.available = true;
    }
    catch (error) {
        td.available = collected > 0;
        td.reason = 'trace query failed: ' + truncateChars(redactTo(errorMessage(error)), SHARED_LIMITS.maxReplayOutputExcerptChars).text;
        diagnostics.warnings.push('Trace source could not be read completely: ' + td.reason);
    }
    td.recordsRead = collected;
    td.truncated = truncated;
    if (truncated)
        diagnostics.warnings.push('Trace replay stopped at the cap of ' + max + ' trace events; narrow the from/to window for a complete view.');
}
function replayMemberKeys(event) {
    const keys = [];
    const add = (value) => {
        if (typeof value === 'string' && value !== '')
            keys.push(value);
    };
    add(event.member);
    const data = event.data;
    add(data.from);
    add(data.to);
    add(data.author);
    add(data.decidedBy);
    add(data.lastEditedBy);
    add(data.actor);
    add(data.assignee);
    add(data.memberId);
    return keys;
}
function buildWantedMembers(team, member) {
    const wanted = new Set([member]);
    for (const entry of team.members) {
        if (entry.name === member)
            wanted.add(entry.id);
        if (entry.id === member)
            wanted.add(entry.name);
    }
    return wanted;
}
async function collectReplay(ctx, options) {
    const normalized = normalizeReplayFilters(options);
    const filters = normalized.filters;
    const diagnostics = emptyReplayDiagnostics();
    const raw = [];
    collectTaskEvents(ctx.team, raw);
    const workspace = await loadWorkspaceData(ctx);
    diagnostics.workspace = { available: true };
    collectDecisionEvents(workspace, ctx.teamId, raw);
    try {
        const audit = await readLifecycleAudit(ctx.canonicalRoot);
        collectLifecycleEvents(audit, ctx.teamId, raw, diagnostics);
    }
    catch (error) {
        diagnostics.lifecycleAudit = { available: false, events: 0 };
        diagnostics.warnings.push('Lifecycle audit could not be read: ' + truncateChars(redactTo(errorMessage(error)), SHARED_LIMITS.maxReplayOutputExcerptChars).text);
    }
    await collectMessageEvents(ctx, raw, diagnostics);
    const traceStartIndex = raw.length;
    await collectTraceEvents(ctx, options, filters, raw, diagnostics);
    const traceTruncated = diagnostics.trace.truncated;
    void traceStartIndex;
    const wantedMembers = filters.member !== null ? buildWantedMembers(ctx.team, filters.member) : null;
    const kindSet = filters.kinds !== null ? new Set(filters.kinds) : null;
    const qTokens = normalized.qTokens;
    const filtered = raw.filter((event) => {
        if (kindSet !== null && !kindSet.has(event.kind))
            return false;
        if (filters.from !== null && event.at < filters.from)
            return false;
        if (filters.to !== null && event.at > filters.to)
            return false;
        if (filters.taskId !== null && event.taskId !== filters.taskId)
            return false;
        if (wantedMembers !== null) {
            const keys = replayMemberKeys(event);
            if (!keys.some((key) => wantedMembers.has(key)))
                return false;
        }
        if (qTokens.length > 0) {
            const blob = (event.summary + '\n' + JSON.stringify(event.data)).toLowerCase();
            if (qTokens.some((token) => !blob.includes(token)))
                return false;
        }
        return true;
    });
    filtered.sort((a, b) => {
        if (a.at !== b.at)
            return a.at - b.at;
        const rank = REPLAY_KIND_RANK[a.kind] - REPLAY_KIND_RANK[b.kind];
        if (rank !== 0)
            return rank;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return { filters, limit: normalized.limit, offset: normalized.offset, events: filtered, truncated: traceTruncated, diagnostics };
}
export async function buildReplay(stateRoot, teamId, options = {}) {
    if (!isPlainRecord(options))
        fail('invalid_request', 'replay options must be an object');
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const generatedAt = nowOf(options);
        const collection = await collectReplay(ctx, options);
        const counts = zeroReplayCounts();
        for (const event of collection.events)
            counts[event.kind] += 1;
        const total = collection.events.length;
        const page = collection.events.slice(collection.offset, collection.offset + collection.limit);
        const hasMore = collection.offset + page.length < total;
        return {
            schema: 'agent-teams-replay',
            version: 1,
            teamId: ctx.teamId,
            teamName: ctx.team.name,
            lifecycleState: ctx.lifecycleState,
            readOnly: ctx.readOnly,
            generatedAt,
            filters: collection.filters,
            total,
            offset: collection.offset,
            limit: collection.limit,
            hasMore,
            events: page,
            counts,
            diagnostics: collection.diagnostics,
        };
    });
}
function renderReplayMarkdown(input) {
    const lines = [];
    lines.push('# AgentTeams replay — ' + input.teamName + ' (' + input.teamId + ')');
    lines.push('');
    lines.push('- Generated: ' + new Date(input.generatedAt).toISOString());
    lines.push('- Lifecycle: ' + input.lifecycleState + (input.readOnly ? ' (read-only)' : ''));
    lines.push('- Events: ' + input.events.length + ' of ' + input.totalMatched + ' matched' + (input.truncated ? ' (truncated at replay/export limits)' : ''));
    lines.push('- Kinds: ' + (input.filters.kinds !== null ? input.filters.kinds.join(', ') : 'all'));
    lines.push('- From: ' + (input.filters.from !== null ? new Date(input.filters.from).toISOString() : 'any') + '; To: ' + (input.filters.to !== null ? new Date(input.filters.to).toISOString() : 'any'));
    lines.push('- Task: ' + (input.filters.taskId ?? 'any') + '; Member: ' + (input.filters.member ?? 'any') + '; Query: ' + (input.filters.q ?? 'none'));
    lines.push('');
    lines.push('## Timeline');
    lines.push('');
    if (input.events.length === 0)
        lines.push('_No events matched the filters._');
    for (const event of input.events) {
        let line = '- ' + new Date(event.at).toISOString() + ' — **' + event.kind + '** \`' + event.action + '\` — ' + event.summary.replace(/\r?\n/gu, ' ');
        const meta = [];
        if (event.member !== undefined)
            meta.push('member ' + redactTo(event.member));
        if (event.taskId !== undefined)
            meta.push('task ' + redactTo(event.taskId));
        if (event.attempt !== undefined)
            meta.push('attempt ' + event.attempt);
        if (meta.length > 0)
            line += ' _(' + meta.join('; ') + ')_';
        lines.push(line);
    }
    return lines.join('\n') + '\n';
}
export async function exportReplay(stateRoot, teamId, format = 'json', options = {}) {
    if (!isPlainRecord(options))
        fail('invalid_request', 'replay options must be an object');
    if (typeof format !== 'string' || !SHARED_REPLAY_EXPORT_FORMATS.includes(format)) {
        fail('invalid_request', 'format must be one of ' + SHARED_REPLAY_EXPORT_FORMATS.join(', '), { field: 'format', allowed: [...SHARED_REPLAY_EXPORT_FORMATS] });
    }
    return withWorkspaceLock(stateRoot, teamId, 'read', async (ctx) => {
        const generatedAt = nowOf(options);
        const collection = await collectReplay(ctx, options);
        const cap = SHARED_LIMITS.maxReplayExportEvents;
        const truncated = collection.truncated || collection.events.length > cap;
        const events = collection.events.slice(0, cap);
        const ext = format === 'json' ? '.json' : format === 'jsonl' ? '.jsonl' : '.md';
        const mediaType = format === 'json' ? 'application/json; charset=utf-8' : format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/markdown; charset=utf-8';
        let content;
        if (format === 'json') {
            content = JSON.stringify({
                schema: 'agent-teams-replay-export',
                version: 1,
                teamId: ctx.teamId,
                teamName: ctx.team.name,
                lifecycleState: ctx.lifecycleState,
                readOnly: ctx.readOnly,
                generatedAt,
                filters: collection.filters,
                totalMatched: collection.events.length,
                eventCount: events.length,
                truncated,
                events,
                diagnostics: collection.diagnostics,
            }, null, 2) + '\n';
        }
        else if (format === 'jsonl') {
            content = events.map((event) => JSON.stringify(event)).join('\n') + (events.length > 0 ? '\n' : '');
        }
        else {
            content = renderReplayMarkdown({
                teamId: ctx.teamId,
                teamName: ctx.team.name,
                lifecycleState: ctx.lifecycleState,
                readOnly: ctx.readOnly,
                generatedAt,
                filters: collection.filters,
                events,
                totalMatched: collection.events.length,
                truncated,
            });
        }
        return {
            format,
            fileName: 'agent-teams-replay-' + ctx.teamId + ext,
            mediaType,
            content,
            eventCount: events.length,
            totalMatched: collection.events.length,
            truncated,
            generatedAt,
            teamId: ctx.teamId,
            lifecycleState: ctx.lifecycleState,
            filters: collection.filters,
        };
    });
}
