/**
 * Crash-safe, integrity-checked recovery metadata for a durable team.
 *
 * `team.json` and mailboxes remain the source of truth. This sidecar contains
 * a metadata-only projection (never prompt/output/message/secret content),
 * sealed with a SHA-256 checksum. It is written after the atomic team write.
 * A crash between the two produces a stale sidecar, which is rebuilt from the
 * newer authoritative record. Corrupt/unsupported sidecars are quarantined;
 * they never cause team.json or mailboxes to be deleted or rewritten.
 * @module dsh-agent-teams/recovery-checkpoints
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
export const RECOVERY_CHECKPOINT_SCHEMA = 'agent-teams-recovery-checkpoint';
export const RECOVERY_CHECKPOINT_VERSION = 1;
export const RECOVERY_CHECKPOINT_FILE = 'recovery-checkpoint.json';
export const RECOVERY_MAILBOX_LEASE_MS = 60_000;
export const RECOVERY_CHECKPOINTS_KEPT = 2;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Deterministic JSON with recursively sorted object keys. */
export function canonicalCheckpointJson(value) {
    if (value === null || typeof value !== 'object')
        return JSON.stringify(value);
    if (Array.isArray(value))
        return `[${value.map(item => canonicalCheckpointJson(item)).join(',')}]`;
    const object = value;
    return `{${Object.keys(object).sort().filter(key => object[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonicalCheckpointJson(object[key])}`).join(',')}}`;
}
export function checkpointSha256(value) {
    return createHash('sha256').update(canonicalCheckpointJson(value), 'utf8').digest('hex');
}
function sanitizeMailboxKey(value) {
    return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}
function isMessageMeta(value) {
    if (!isRecord(value))
        return false;
    return typeof value['id'] === 'string' && typeof value['to'] === 'string'
        && typeof value['content'] === 'string' && typeof value['ts'] === 'number' && Number.isFinite(value['ts']);
}
/** Only delivery metadata is read; content is deliberately discarded here. */
export async function readRecoveryMailboxLedger(stateRoot, teamId) {
    const entries = [];
    const inbox = join(stateRoot, teamId, 'inbox');
    let files;
    try {
        files = (await readdir(inbox)).filter(name => name.endsWith('.jsonl')).sort();
    }
    catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return entries;
        throw error;
    }
    for (const file of files) {
        const mailbox = file.slice(0, -'.jsonl'.length);
        let raw;
        try {
            raw = await readFile(join(inbox, file), 'utf8');
        }
        catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
                continue;
            throw error;
        }
        for (const line of raw.replace(/^\uFEFF/, '').split('\n')) {
            if (line.trim() === '')
                continue;
            let parsed;
            try {
                parsed = JSON.parse(line);
            }
            catch {
                continue;
            }
            if (!isMessageMeta(parsed))
                continue;
            const message = parsed;
            const claimed = typeof message.deliveryClaimedAt === 'number' && Number.isFinite(message.deliveryClaimedAt);
            const state = message.discardedAt !== undefined ? 'discarded'
                : message.readAt !== undefined ? 'read'
                    : message.deliveredAt !== undefined ? 'delivered'
                        : claimed ? 'claimed' : 'queued';
            const entry = { messageId: message.id, mailbox, to: message.to, state };
            if (message.taskId !== undefined)
                entry.taskId = message.taskId;
            if (message.attemptId !== undefined)
                entry.attemptId = message.attemptId;
            if (message.sourceTaskId !== undefined)
                entry.sourceTaskId = message.sourceTaskId;
            if (message.sourceAttemptId !== undefined)
                entry.sourceAttemptId = message.sourceAttemptId;
            if (message.sourceTaskStatus !== undefined)
                entry.sourceTaskStatus = message.sourceTaskStatus;
            if (state === 'claimed' && claimed)
                entry.leaseUntil = message.deliveryClaimedAt + RECOVERY_MAILBOX_LEASE_MS;
            entries.push(entry);
        }
    }
    return entries;
}
function taskProjection(task) {
    const out = { taskId: task.id, status: task.status, dependencies: [...task.dependencies].sort(), attempt: task.attempt ?? 0, retrying: task.retryAfter !== undefined, reassigning: task.reassigning === true };
    if (task.assignee !== undefined)
        out.assignee = task.assignee;
    if (task.attemptId !== undefined)
        out.attemptId = task.attemptId;
    if (task.handoffId !== undefined)
        out.handoffId = task.handoffId;
    if (task.retryCount !== undefined)
        out.retryCount = task.retryCount;
    if (task.retryAfter !== undefined)
        out.retryAfter = task.retryAfter;
    if (task.reviewedTaskId !== undefined)
        out.reviewedTaskId = task.reviewedTaskId;
    if (task.sourceTaskId !== undefined)
        out.sourceTaskId = task.sourceTaskId;
    return out;
}
export function projectRecoveryTeam(team, mailboxLedger) {
    const tasks = team.tasks.map(taskProjection);
    const byId = new Map(team.tasks.map(task => [task.id, task]));
    const readyTaskIds = tasks.filter(task => task.status === 'pending' && !task.reassigning && task.dependencies.every(id => byId.get(id)?.status === 'completed')).map(task => task.taskId);
    const frontier = {
        tasks,
        readyTaskIds,
        openAttemptTaskIds: tasks.filter(task => (task.status === 'claimed' || task.status === 'in_progress') && task.attemptId !== undefined).map(task => task.taskId),
        completedTaskIds: tasks.filter(task => task.status === 'completed').map(task => task.taskId),
        cancelledTaskIds: tasks.filter(task => task.status === 'cancelled').map(task => task.taskId),
    };
    return {
        frontier,
        members: team.members.map(member => ({ name: member.name, status: member.status, sessionId: member.id, continuationHandle: member.id === '' ? null : `session:${member.id}`, hasRuntimeSetup: member.runtimeSetup !== undefined, stopping: member.stopping === true })),
        mailboxLedger: [...mailboxLedger].sort((a, b) => a.mailbox.localeCompare(b.mailbox) || a.messageId.localeCompare(b.messageId)),
        lastConsumedHostEventCursor: team.lastHostEventCursor === undefined ? null : { ...team.lastHostEventCursor },
    };
}
export function checkpointPath(stateRoot, teamId) { return join(stateRoot, teamId, RECOVERY_CHECKPOINT_FILE); }
function validateProjection(value) {
    if (!isRecord(value) || !isRecord(value['frontier']) || !Array.isArray(value['members']) || !Array.isArray(value['mailboxLedger']))
        return false;
    const frontier = value['frontier'];
    if (!Array.isArray(frontier['tasks']) || !Array.isArray(frontier['readyTaskIds']) || !Array.isArray(frontier['openAttemptTaskIds']) || !Array.isArray(frontier['completedTaskIds']) || !Array.isArray(frontier['cancelledTaskIds']))
        return false;
    if (!(value['lastConsumedHostEventCursor'] === null || isRecord(value['lastConsumedHostEventCursor'])))
        return false;
    return true;
}
function validateCheckpoint(value) {
    if (!isRecord(value))
        return false;
    return value['schema'] === RECOVERY_CHECKPOINT_SCHEMA && value['version'] === RECOVERY_CHECKPOINT_VERSION
        && typeof value['teamId'] === 'string' && value['teamId'] !== ''
        && Number.isSafeInteger(value['generation']) && value['generation'] >= 1
        && typeof value['createdAt'] === 'number' && Number.isFinite(value['createdAt'])
        && typeof value['projectionDigest'] === 'string' && /^[a-f0-9]{64}$/.test(value['projectionDigest'])
        && validateProjection(value);
}
/** Parse and verify checksum without touching a single byte on disk. */
export function parseRecoveryEnvelope(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    }
    catch {
        return { ok: false, reason: 'invalid JSON' };
    }
    if (!isRecord(parsed))
        return { ok: false, reason: 'checkpoint envelope is not an object' };
    if (parsed['version'] !== RECOVERY_CHECKPOINT_VERSION)
        return { ok: false, reason: `unsupported checkpoint envelope version ${String(parsed['version'])}` };
    if (parsed['algorithm'] !== 'sha256')
        return { ok: false, reason: 'unsupported checkpoint checksum algorithm' };
    if (typeof parsed['checksum'] !== 'string' || !/^[a-f0-9]{64}$/.test(parsed['checksum']))
        return { ok: false, reason: 'invalid checkpoint checksum' };
    if (!validateCheckpoint(parsed['checkpoint']))
        return { ok: false, reason: 'invalid checkpoint schema or unsupported version' };
    const checkpoint = parsed['checkpoint'];
    const checksum = checkpointSha256(checkpoint);
    if (checksum !== parsed['checksum'])
        return { ok: false, reason: 'checkpoint checksum mismatch' };
    if (checkpointSha256(checkpointProjection(checkpoint)) !== checkpoint.projectionDigest)
        return { ok: false, reason: 'checkpoint projection digest mismatch' };
    return { ok: true, envelope: parsed, checkpoint };
}
function checkpointProjection(checkpoint) {
    return { frontier: checkpoint.frontier, members: checkpoint.members, mailboxLedger: checkpoint.mailboxLedger, lastConsumedHostEventCursor: checkpoint.lastConsumedHostEventCursor };
}
async function atomicCheckpointWrite(file, text) {
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'w');
    try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
    }
    finally {
        await handle.close();
    }
    try {
        await rename(temporary, file);
    }
    catch (error) {
        await rm(temporary, { force: true });
        throw error;
    }
}
async function quarantineFile(stateRoot, teamId, path, kind) {
    const quarantined = `${path}.${kind}-${Date.now()}-${randomUUID()}`;
    await mkdir(join(stateRoot, teamId), { recursive: true });
    await rename(path, quarantined);
    // Keep the quarantine bounded; only quarantine artifacts are ever pruned.
    try {
        const names = (await readdir(join(stateRoot, teamId))).filter(name => name.startsWith(`${RECOVERY_CHECKPOINT_FILE}.`) && !name.endsWith('.tmp')).sort();
        for (const old of names.slice(0, Math.max(0, names.length - RECOVERY_CHECKPOINTS_KEPT)))
            await rm(join(stateRoot, teamId, old), { force: true });
    }
    catch { /* retention is best effort; the quarantined bytes already survived rename */ }
    return quarantined;
}
async function inspectEnvelopeFile(stateRoot, teamId, path) {
    let raw;
    try {
        raw = await readFile(path, 'utf8');
    }
    catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return { status: 'missing', path };
        throw error;
    }
    const parsed = parseRecoveryEnvelope(raw);
    if (!parsed.ok) {
        const reason = parsed.reason;
        const kind = reason.includes('unsupported') || reason.includes('schema') ? 'unsupported' : 'corrupt';
        try {
            return { status: 'quarantined', path, reason, quarantinePath: await quarantineFile(stateRoot, teamId, path, kind) };
        }
        catch (error) {
            return { status: 'quarantined', path, reason: `${reason}; quarantine failed: ${String(error)}` };
        }
    }
    return { status: 'valid', path, checkpoint: parsed.checkpoint };
}
/** Read-only shape check (no quarantine). Used by tests and diagnostics. */
export async function readRecoveryCheckpoint(stateRoot, teamId) { return inspectEnvelopeFile(stateRoot, teamId, checkpointPath(stateRoot, teamId)); }
/**
 * Seal and atomically persist a fresh checkpoint after team.json has committed.
 * Mailbox content and all prompts/results/secrets are projected away.
 */
export async function persistRecoveryCheckpoint(stateRoot, team) {
    const path = checkpointPath(stateRoot, team.id);
    let generation = 1;
    let previousRaw;
    try {
        previousRaw = await readFile(path, 'utf8');
    }
    catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
            previousRaw = undefined;
    }
    if (previousRaw !== undefined) {
        const previous = parseRecoveryEnvelope(previousRaw);
        if (previous.ok)
            generation = previous.checkpoint.generation + 1;
        else {
            // Preserve damaged/old sidecar bytes before replacing them with a fresh
            // projection. Quarantine affects only the sidecar, never team state.
            try {
                await quarantineFile(stateRoot, team.id, path, previous.reason.includes('unsupported') || previous.reason.includes('schema') ? 'unsupported' : 'corrupt');
            }
            catch { /* rebuild still proceeds */ }
        }
    }
    const projection = projectRecoveryTeam(team, await readRecoveryMailboxLedger(stateRoot, team.id));
    const checkpoint = { schema: RECOVERY_CHECKPOINT_SCHEMA, version: RECOVERY_CHECKPOINT_VERSION, teamId: team.id, generation, createdAt: Date.now(), projectionDigest: checkpointSha256(projection), ...projection };
    const envelope = { version: RECOVERY_CHECKPOINT_VERSION, algorithm: 'sha256', checksum: checkpointSha256(checkpoint), checkpoint };
    await mkdir(join(stateRoot, team.id), { recursive: true });
    await atomicCheckpointWrite(path, `${canonicalCheckpointJson(envelope)}\n`);
    return { status: 'valid', path, checkpoint };
}
/**
 * Validate, quarantine if needed, and return a checkpoint consistent with the
 * authoritative current team. Legacy/missing/stale metadata is synthesized from
 * team.json; only the sidecar is ever written or quarantined here.
 */
export async function reconcileRecoveryCheckpoint(stateRoot, team) {
    const observed = await inspectEnvelopeFile(stateRoot, team.id, checkpointPath(stateRoot, team.id));
    if (observed.status === 'valid' && observed.checkpoint !== undefined) {
        if (observed.checkpoint.teamId !== team.id) {
            const reason = 'checkpoint teamId does not match authoritative team';
            const quarantinePath = await quarantineFile(stateRoot, team.id, observed.path, 'mismatch');
            const rebuilt = await persistRecoveryCheckpoint(stateRoot, team);
            return { ...rebuilt, reason, quarantinePath };
        }
        const expectedProjection = projectRecoveryTeam(team, await readRecoveryMailboxLedger(stateRoot, team.id));
        const expectedDigest = checkpointSha256(expectedProjection);
        if (observed.checkpoint.projectionDigest === expectedDigest)
            return observed;
        // A crash after team.json replacement but before this sidecar's rename.
        const rebuilt = await persistRecoveryCheckpoint(stateRoot, team);
        return { ...rebuilt, status: 'stale', reason: 'checkpoint is older than authoritative team state; rebuilt from team.json' };
    }
    const rebuilt = await persistRecoveryCheckpoint(stateRoot, team);
    return { ...rebuilt, ...(observed.status === 'quarantined' ? { reason: observed.reason, ...(observed.quarantinePath === undefined ? {} : { quarantinePath: observed.quarantinePath }) } : observed.status === 'missing' ? { reason: 'legacy team has no checkpoint; synthesized from authoritative state' } : {}) };
}
export async function recoveryFileExists(path) { try {
    await stat(path);
    return true;
}
catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        return false;
    throw error;
} }
